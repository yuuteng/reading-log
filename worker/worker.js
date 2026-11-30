// Cloudflare Worker: stores the reading log in KV so the page works on any device.
//
// Bindings (set by deploy.mjs):
//   DB               KV namespace
//   ALLOWED_ORIGINS  comma-separated page origins, default https://yuuteng.github.io
//
// GET  /sync   -> { books: { id: book }, deleted: { id: ms } }
// POST /sync   { books, deleted } -> merges with what is stored, returns the merged state
//
// GET  /cover/status -> { upload: bool }
// POST /cover/upload { key, dir, title, file, name, data } -> commits cover/<dir>/<file> to the repo, records name in cover/novels.json
// POST /cover/rename { key, dir, file, name } -> changes the caption in cover/novels.json
//   Needs the secret GITHUB_TOKEN (fine-grained, Contents read/write on the repo). When the secret UPLOAD_KEY is also set,
//   the page must send it as key; without it these two answer any request from an allowed Origin, like /sync.
//
// There is no passphrase on /sync: /sync answers any request whose Origin is an allowed page. That keeps other
// websites out, but a script that fakes the Origin header can read and change the list. The daily
// snapshots are the safety net.
//
// Merge is per book, last write wins by updatedAt. A tombstone in `deleted` beats any version
// that is not newer than it. Merging is idempotent, so a lost race is repaired by the next sync.
// One snapshot per day is kept for 30 days under backup:<date>.

const MAX_BODY = 6 * 1024 * 1024, MAX_BOOKS = 20000, TOMBSTONE_TTL = 400 * 86400000;

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "https://yuuteng.github.io").split(",").map(s => s.trim());
    const okOrigin = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const cors = {
      "Access-Control-Allow-Origin": okOrigin ? origin : allowed[0],
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    if (url.pathname.startsWith("/cover/")) return cover(req, env, url.pathname.slice(7), okOrigin, cors);
    if (url.pathname !== "/sync") return json({ ok: true, service: "reading-log" }, 200, cors);
    if (!okOrigin) return json({ error: "origin not allowed" }, 403, cors);

    const stored = normalize(await env.DB.get("library", "json"));
    if (req.method === "GET") return json(stored, 200, cors);
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405, cors);

    const raw = await req.text();
    if (raw.length > MAX_BODY) return json({ error: "too large" }, 413, cors);
    let body; try { body = JSON.parse(raw); } catch (e) { return json({ error: "bad json" }, 400, cors); }
    const incoming = normalize(body);
    if (Object.keys(incoming.books).length > MAX_BOOKS) return json({ error: "too many books" }, 413, cors);

    const changed = mergeInto(stored, incoming);
    const now = Date.now();
    for (const id in stored.deleted) if (now - stored.deleted[id] > TOMBSTONE_TTL) delete stored.deleted[id];
    if (changed) {
      const text = JSON.stringify(stored);
      await env.DB.put("library", text);
      const day = "backup:" + new Date().toISOString().slice(0, 10);
      if (!(await env.DB.get(day))) await env.DB.put(day, text, { expirationTtl: 30 * 86400 });
    }
    return json(stored, 200, cors);
  },
};

const REPO = "yuuteng/reading-log", RAW = "https://raw.githubusercontent.com/" + REPO + "/main/";
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/, IMG = /^[a-z0-9][a-z0-9-]{0,63}\.(jpg|png|webp|gif)$/, MAX_IMG = 12 * 1024 * 1024;
const fromB64 = (b) => new TextDecoder().decode(Uint8Array.from(atob(String(b).replace(/\s/g, "")), c => c.charCodeAt(0)));
const toB64 = (t) => { let bin = ""; for (const x of new TextEncoder().encode(t)) bin += String.fromCharCode(x); return btoa(bin); };
function gh(env, path, method, body) {
  return fetch("https://api.github.com/repos/" + REPO + "/contents/" + path, {
    method: method || "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: "Bearer " + env.GITHUB_TOKEN, "User-Agent": "reading-log-worker", Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
  });
}
// Reads cover/novels.json, applies edit(meta), writes it back; one retry when another commit got in between.
async function editMeta(env, message, edit) {
  for (let i = 0; i < 2; i++) {
    const cur = await gh(env, "cover/novels.json?ref=main");
    if (!cur.ok && cur.status !== 404) throw new Error("novels.json " + cur.status);
    const j = cur.ok ? await cur.json() : null;
    let meta = {}; try { if (j) meta = JSON.parse(fromB64(j.content)); } catch (e) {}
    edit(meta);
    const put = await gh(env, "cover/novels.json", "PUT", { message, branch: "main", content: toB64(JSON.stringify(meta, null, 2) + "\n"), ...(j ? { sha: j.sha } : {}) });
    if (put.ok) return meta;
    if (put.status !== 409) throw new Error("novels.json " + put.status);
  }
  throw new Error("novels.json conflict");
}
async function cover(req, env, action, okOrigin, cors) {
  const ready = !!env.GITHUB_TOKEN;
  if (action === "status") return json({ upload: ready }, 200, cors);
  if (!okOrigin) return json({ error: "origin not allowed" }, 403, cors);
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405, cors);
  if (!ready) return json({ error: "upload not configured" }, 503, cors);
  const raw = await req.text();
  if (raw.length > MAX_IMG) return json({ error: "too large" }, 413, cors);
  let b; try { b = JSON.parse(raw); } catch (e) { return json({ error: "bad json" }, 400, cors); }
  if (!b || (env.UPLOAD_KEY && b.key !== env.UPLOAD_KEY)) return json({ error: "bad key" }, 401, cors);
  const dir = String(b.dir || ""), name = str(b.name, 60).trim();
  if (!SLUG.test(dir) || !name) return json({ error: "bad request" }, 400, cors);
  try {
    if (action === "rename") {
      const file = String(b.file || "");
      if (!IMG.test(file)) return json({ error: "bad request" }, 400, cors);
      await editMeta(env, "Cover caption: " + dir + "/" + file, (m) => { const n = m[dir] = m[dir] || { title: dir }; (n.images = n.images || {})[file] = name; });
      return json({ ok: true, dir, file, name }, 200, cors);
    }
    if (action === "upload") {
      const want = String(b.file || ""), data = String(b.data || "");
      if (!IMG.test(want) || !/^[A-Za-z0-9+/]+=*$/.test(data)) return json({ error: "bad request" }, 400, cors);
      const head = atob(data.slice(0, 16));
      const kind = head.startsWith("\xff\xd8\xff") ? "jpg" : head.startsWith("\x89PNG") ? "png" : head.startsWith("GIF8") ? "gif" : head.startsWith("RIFF") && head.slice(8, 12) === "WEBP" ? "webp" : "";
      if (!kind || !want.endsWith("." + kind)) return json({ error: "not an image" }, 415, cors);
      const base = want.slice(0, -kind.length - 1); let file = "";
      for (let i = 1; i <= 30 && !file; i++) {
        const tryName = (i === 1 ? base : base.slice(0, 60) + "-" + i) + "." + kind;
        const put = await gh(env, "cover/" + dir + "/" + tryName, "PUT", { message: "Cover: " + dir + "/" + tryName, branch: "main", content: data });
        if (put.ok) file = tryName; else if (put.status !== 422) throw new Error("upload " + put.status);
      }
      if (!file) throw new Error("no free file name");
      const title = str(b.title, 200).trim();
      const meta = await editMeta(env, "Cover caption: " + dir + "/" + file, (m) => { const n = m[dir] = m[dir] || { title: title || dir }; (n.images = n.images || {})[file] = name; });
      return json({ ok: true, dir, file, name, title: meta[dir].title, url: RAW + "cover/" + dir + "/" + file }, 200, cors);
    }
  } catch (e) { return json({ error: String(e.message || e) }, 502, cors); }
  return json({ error: "not found" }, 404, cors);
}

function mergeInto(dst, src) {
  let ch = false; const sb = src.books, sd = src.deleted;
  for (const id in sd) if (!(dst.deleted[id] >= sd[id])) { dst.deleted[id] = sd[id]; ch = true; }
  for (const id in sb) { const l = dst.books[id], r = sb[id]; if (!l || (r.updatedAt || 0) > (l.updatedAt || 0)) { dst.books[id] = r; ch = true; } }
  for (const id in dst.deleted) { const b = dst.books[id]; if (!b) continue; if (dst.deleted[id] >= (b.updatedAt || 0)) { delete dst.books[id]; ch = true; } else { delete dst.deleted[id]; ch = true; } }
  return ch;
}

const str = (v, n) => String(v == null ? "" : v).slice(0, n);
const list = (v, n) => (Array.isArray(v) ? v : []).slice(0, n).map(x => str(x, 60));
function normalize(d) {
  const out = { books: {}, deleted: {} };
  if (!d || typeof d !== "object") return out;
  for (const id in d.books || {}) {
    const b = d.books[id];
    if (!/^[\w.~:@+-]{1,64}$/.test(id) || !b || typeof b !== "object" || !str(b.title, 200).trim()) continue;
    out.books[id] = {
      title: str(b.title, 200), author: str(b.author, 120), cast: list(b.cast, 8), finished: /^\d{4}-\d{2}-\d{2}$/.test(b.finished) ? b.finished : "",
      rating: Math.max(0, Math.min(5, Math.round(Number(b.rating) || 0))), tags: list(b.tags, 12), thoughts: str(b.thoughts, 50000),
      createdAt: Number(b.createdAt) || 0, updatedAt: Number(b.updatedAt) || 0,
    };
  }
  for (const id in d.deleted || {}) { const t = Number(d.deleted[id]); if (/^[\w.~:@+-]{1,64}$/.test(id) && t > 0) out.deleted[id] = t; }
  return out;
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors } });
}
