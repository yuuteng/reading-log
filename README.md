# 读书札记 · Reading Log

A single-page ledger of finished books: title, author, main characters, rating, tags and a note for each one.

Live: https://yuuteng.github.io/reading-log/

## Features

- One row per book. Tap a row to unfold the full note, tags, and the edit and delete actions.
- Sort by finish date, date added, rating, title or author, ascending or descending. Empty values always sort last.
- Filter by tag, search across title, author, characters and notes.
- Import from pasted iPhone Notes text, or from a JSON backup. Export to JSON or Markdown.
- Cover wall: a bookshelf with one book per novel under `cover/`; a book opens to its cover and character art, each with its direct link.
- Upload from the page: pick an image, choose the novel (or name a new one) and a caption. The Worker commits it to `cover/` and the direct link is copied. Captions can be changed afterwards. Folder and file names are the pinyin of the Chinese names.
- Works offline: every change is saved in the browser first, then synced.
- Cloud sync through a small Cloudflare Worker, so the same list shows up on every device.
- Phone layout with bottom sheets you can drag down to dismiss; table layout from 820px up. Follows the system light or dark theme and the reduced-motion setting.

## Layout

| Path | Purpose |
|------|---------|
| `index.html` | The whole app: styles, data layer, UI |
| `cover/<novel>/` | Cover and character art per novel, ASCII file names; `cover/novels.json` holds the novel titles and image captions |
| `worker/worker.js` | Cloudflare Worker that stores the list in KV |
| `worker/deploy.mjs` | Deploys the Worker through the Cloudflare REST API |

## Where the data lives

Books are stored in `localStorage` on each device. After every change the page posts its list to the Worker, which merges it with the stored copy (per book, newest edit wins; deletes are kept as tombstones) and returns the result. The Worker keeps one snapshot per day for 30 days under `backup:<date>`.

The repository holds no book data. There is no login: the Worker answers any request whose `Origin` is the page, which keeps other websites out but not a script that fakes the header. The daily snapshots are the safety net.

## Deploying the Worker

Needs Node 18+ and a Cloudflare API token with **Workers Scripts: Edit** and **Workers KV Storage: Edit**.

```sh
export CLOUDFLARE_API_TOKEN=...
export CLOUDFLARE_ACCOUNT_ID=...
node worker/deploy.mjs
```

The script creates the `reading-log` KV namespace if it is missing, uploads the Worker and enables its `workers.dev` route. If the printed URL differs from the `API` constant at the top of the script in `index.html`, update that constant.

Cover upload needs one more Worker secret, set once by passing it to the same script:

```sh
export GITHUB_TOKEN=...   # fine-grained token, Contents: Read and write on this repository only
node worker/deploy.mjs
```

Later deploys keep the secret when the variable is unset. Setting `UPLOAD_KEY` the same way makes upload ask for that passphrase once per device; without it upload is as open as sync.

## Running locally

```sh
python3 -m http.server 8000
```

Open http://localhost:8000/. The Worker accepts `localhost` origins.
