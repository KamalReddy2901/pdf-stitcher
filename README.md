# PDF Stitcher

Combine, reorder and clean up PDF pages and phone photos of notebook pages, then stitch them into spreads or a plain merged PDF. Your files never leave your device: everything runs in the browser, and the optional AI sharpening runs on your own Mac.

**Live site:** https://pdf-stitcher-6ua.pages.dev/

## Three ways to use it

| | How | AI sharpen | Good for |
|---|---|---|---|
| **Hosted site** | Open the link above | Yes, if the Mac app is running (see [AI on the hosted site](#ai-sharpen-on-the-hosted-site)) | Quick use anywhere, nothing to install |
| **Local server** | `./start.command` | Yes | Working from a checkout of this repo |
| **Mac app** | `./build-app.sh`, then open *PDF Stitcher* | Yes | A double-clickable app that opens in its own window |

Everything except AI sharpen needs only a browser. Use a current Chrome, Edge or Firefox.

## What it does

Three steps, and every step after the first can be skipped.

1. **Arrange.** Drop PDFs and photos (any mix; phone photos keep their orientation). Click to select, Shift-click for a range, or drag to reorder; a selected group moves together. Rotate, delete, insert blank pages, move to start or end, reverse, sort by file name, rotate everything. The **Files** menu shows what each file contributed and lets you select, reorder or remove a whole file. ⌘Z undoes arrangement edits. Keyboard: Space toggles a page, Alt+Arrows moves it.
2. **Enhance.** For photographed notes, pick one level:
   - **Straighten**: finds the paper, straightens it and cuts away the table.
   - **Straighten and tidy the light**: also evens out shadows and whitens the paper (a few seconds a page).
   - **Crisp, with AI**: also rebuilds handwriting about 4× sharper (needs the AI helper, see below).

   Check Before → After, fix a page by hand with **Adjust** (drag the four corners), undo a page, or **Revert enhanced pages**. **Trim edges together** trims a group of pages in one blended view; each page keeps its own trim. **Remove watermark** finds repeated text or image watermarks in PDFs and removes them, with a restore. Typed PDF pages are left sharp and are never brightened or sent to the AI.
3. **Export.** Either **two pages side by side** (facing pages stitched into one sheet, like an open notebook) or **one page per sheet** (a plain merge). Options: cover page alone, right-to-left, only selected pages, page sizes, sheet width, extension colour, gap. A live preview shows every sheet.

Known limits: trimming clips a page rather than deleting the cropped content, so cut text can still be extracted; enhancing a page again clears its trim; "one page per sheet" does not keep PDF links or annotations; drag-to-reorder needs a mouse (the Earlier/Later buttons work on touch); on some photos the tidy step can leave faint colour patches; HEIC photos cannot be read by the browser, so convert them to JPEG first.

## Quick start

```bash
git clone https://github.com/KamalReddy2901/pdf-stitcher.git
cd pdf-stitcher
./start.command
```

This runs `server.py` (Python 3, standard library only, nothing to install), serves the folder at http://localhost:8765 and opens it. Open the page through the server rather than as a plain file, because the AI feature talks to it. The server only listens on your own machine.

Use `python3 server.py --port 9000` (or the `PORT` environment variable) for another port. If you change the port, the hosted site can no longer find the helper (see below), so keep 8765 for that.

## AI sharpen (optional)

Upscales soft or low-resolution pages 4× with the Real-ESRGAN model, then fits them back to a sensible size. It runs entirely on your Mac's GPU, so nothing is uploaded. Expect roughly 15 to 40 seconds per page on an Apple M4; pages are processed one at a time and **Stop** cancels the page in progress.

### Install the toolkit

The server looks for a Python environment in `~/Tools/ai-upscaler` (set `PDFSTITCHER_AI_DIR` to use another folder):

```bash
mkdir -p ~/Tools/ai-upscaler && cd ~/Tools/ai-upscaler
python3.11 -m venv venv
venv/bin/pip install realesrgan-ncnn-py pillow numpy
```

Use Python **3.9 to 3.12** for this environment (tested with 3.11): `realesrgan-ncnn-py` has no prebuilt package for 3.13 or newer, so a plain `python3` that points at a very new Python will fail to install it. `brew install python@3.11` gives you one. The server itself runs on any Python 3.9+, including the macOS system one.

Then check it from the project folder:

```bash
python3 server.py --check
```

It prints `{"ai": true, ...}` when ready, or the reason it is not. Without the toolkit everything else in the app works as normal and the Crisp level is greyed out with an explanation.

Details: input pages are shrunk to at most 1280 px on the long side, upscaled 4×, then fitted to at most 2800 px. An image over 12 megapixels or 40 MB is refused. The model is `realesrgan-x4plus`, chosen after testing newer transformer models on handwriting (slower, with no visible gain here, and generative upscalers can invent strokes).

## The Mac app

```bash
./build-app.sh
```

builds `~/Applications/PDF Stitcher.app` from the site files and `server.py`. Run it again after any change. Opening it starts the server on port 8765 (replacing an older instance if one is still running) and opens the page in a Chrome app window with its own profile (`~/.pdfstitcher-profile`). Server errors go to `/tmp/pdfstitcher.log`. The app is ad-hoc signed for this Mac only.

## Host it on Cloudflare Pages

The site is plain static files, so it works on any static host. On Cloudflare: **Workers & Pages → Create → Pages → Connect to Git**, pick this repo, then set:

- Framework preset: none
- Build command: `bash build-web.sh`
- Build output directory: `dist`

`build-web.sh` copies only the browser files into `dist/` (no server, no AI toolkit, no Mac app) and adds `web/404.html` (so missing paths return a real 404) and `web/_headers` (security headers and long caching for `lib/`). Every push to `main` redeploys. Files are processed in the visitor's browser and never uploaded.

### AI sharpen on the hosted site

The hosted page can use the AI on **your own Mac**: it talks to the PDF Stitcher app at `127.0.0.1:8765`. Nothing goes through Cloudflare or any other server, and visitors without the app simply cannot use Crisp.

1. Start the PDF Stitcher app (or `python3 server.py`) on the Mac.
2. Tell it which site to trust, once. Use the exact address, with no path and no trailing slash. It takes effect at once, with no restart:

   ```bash
   echo "https://your-site.pages.dev" >> ~/.pdfstitcher-origins
   ```

   One address per line, `#` starts a comment. Custom domains work the same way. Only `https://` sites are accepted, plus `localhost`-style hosts for development. The `PDFSTITCHER_ORIGINS` environment variable (comma or space separated) does the same.
3. Open the site in **Chrome, Edge or Firefox** and click **AI sharpen** at the top. Chrome asks once whether the site may connect to apps on this device (the "Local network" permission). Allow it. After that the chip reads "AI sharpen ready".

The page never contacts your Mac until you click, so first-time Chrome visitors see "AI sharpen: connect". **Safari cannot do this**, because it blocks web pages from reaching `127.0.0.1`. Sites that are not on your list are refused by the app, so other web pages cannot use your GPU.

## How the pieces fit

```
Browser page (index.html, app.js, lib/*)         everything except AI runs here
   │  PDF.js renders pages · OpenCV.js finds the paper · pdf-lib writes the PDF
   │
   └─ AI sharpen only ──►  http://127.0.0.1:8765   server.py (this Mac only)
                              GET  /api/status          is the toolkit usable?
                              POST /api/enhance?max&q   JPEG/PNG in, sharpened JPEG out
                              POST /api/cancel          stop the running job
                                 └─ one ai/worker.py process per image (Real-ESRGAN)
```

The server also serves the page itself, from an allowlist of files (`index.html`, `app.css`, `app.js` and `lib/`). Safeguards:

- It listens on `127.0.0.1` only, and requests must carry a matching `Host` header, which blocks DNS-rebinding attacks.
- `/api/*` accepts requests only from the server's own page and from sites you listed. Everything else gets a 403, including `null` origins and look-alike addresses. Wildcards are not accepted.
- One enhancement runs at a time, request bodies are capped at 40 MB, and a failed worker is retried up to three times.

### Settings

| Setting | Default | Meaning |
|---|---|---|
| `--port`, `PORT` | `8765` | Port the server listens on |
| `PDFSTITCHER_AI_DIR` | `~/Tools/ai-upscaler` | Folder with the AI Python environment (`venv/`) |
| `PDFSTITCHER_ORIGINS` | none | Extra trusted sites (comma or space separated) |
| `PDFSTITCHER_ORIGINS_FILE` | `~/.pdfstitcher-origins` | File listing trusted sites, one per line |
| `--check` | | Print the AI status as JSON and exit |

## Troubleshooting

| You see | Meaning and fix |
|---|---|
| **AI sharpen: connect** | Normal on the hosted site. Make sure the app is running, then click it and allow the browser's one-time prompt. |
| "…app is running but does not trust this website yet" | Add the site's address to `~/.pdfstitcher-origins` (step 2 above), then click the chip again. |
| "Start the PDF Stitcher app on your Mac…" | Nothing is listening on `127.0.0.1:8765`. Start the app or `./start.command`. In Safari this is expected. |
| "Your browser is blocking this site…" | In the browser's site settings for the page, allow **Local network** (also called **Loopback network**), then reload. |
| "AI toolkit not found at …" | Install the toolkit as described above, or point `PDFSTITCHER_AI_DIR` at it. |
| The page opens but looks old | Another program is holding port 8765. The launchers replace an older PDF Stitcher automatically; otherwise run `lsof -i :8765` and stop the other process. |
| An enhance run fails after three tries | The error shown is the worker's last message. Try again, or use a lower level; the rest of the app is unaffected. |

## Project layout

| Path | Purpose |
|---|---|
| `index.html`, `app.css`, `app.js` | The whole interface and logic |
| `lib/` | Bundled browser libraries, `enhance.js` (flatten + AI client), `watermark.js`, and the fonts |
| `server.py` | Local server and AI helper API |
| `ai/worker.py` | Runs one Real-ESRGAN upscale in the AI toolkit's own Python |
| `app/run`, `build-app.sh` | Mac app launcher and builder |
| `build-web.sh`, `web/` | Static build for Cloudflare Pages (`dist/`, git-ignored) |
| `start.command` | Start the local server and open it |
| `DESIGN.md` | The design system: tokens, type, layout and the reasoning behind them |

## Built with

- [pdf-lib](https://pdf-lib.js.org/) (MIT): writing PDFs
- [PDF.js](https://mozilla.github.io/pdf.js/) (Apache-2.0): rendering pages
- [OpenCV.js](https://docs.opencv.org/) (Apache-2.0): paper detection and straightening
- [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) (BSD-3-Clause) via [realesrgan-ncnn-py](https://github.com/Tohrusky/realesrgan-ncnn-py): optional AI sharpen
- [Fraunces](https://github.com/undercasetype/Fraunces) and [Instrument Sans](https://github.com/Instrument/instrument-sans) (SIL OFL): typefaces, licences in `lib/fonts/`

The browser libraries are bundled in `lib/` under their own licences. The AI toolkit is installed separately.
