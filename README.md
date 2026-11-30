# PDF Stitcher

A single-page browser tool for combining, reordering and cleaning up PDF pages. Everything runs locally in the browser, so your files are never uploaded.

## What it does

Three steps, and every step after the first can be skipped.

1. **Arrange.** Drop PDFs and photos (any mix; phone photos keep their orientation). Click to select, Shift-click for a range, drag to reorder; a selected group moves together. Rotate, delete, insert blank pages, move to start or end, reverse, sort by file name, rotate everything. The **Files** menu shows what each file contributed and lets you select, reorder or remove a whole file. ⌘Z undoes arrangement edits.
2. **Enhance.** For photographed notes: finds the paper, straightens it and cuts away the table (optionally evens out shadows, and with **Crisp** sharpens handwriting with AI). Check Before → After, fix a page by hand with **Adjust**, undo any page or **Revert enhanced pages**. **Trim edges together** trims a group of pages in one blended view; each page keeps its own trim. **Remove watermark** finds repeated text or image watermarks in PDFs and removes them (with a restore). Typed PDF pages are left sharp.
3. **Export.** Either **two pages side by side** (facing pages stitched into one sheet, like an open notebook) or **one page per sheet** (a plain merge). Options: cover page alone, right-to-left, only selected pages, page sizes, sheet width, extension colour, gap. A live preview shows every sheet.

## Run it

```bash
./start.command
```

This runs `server.py` (Python 3, nothing to install), serves the folder on http://localhost:8765 and opens it. Use `python3 server.py --port 9000` (or the `PORT` environment variable) for another port. Open the page through the server rather than as a plain file, because the optional AI feature talks to it. The server only listens on your own machine.

`build-app.sh` copies the site and server into a local `~/Applications/PDF Stitcher.app` wrapper, if you have one.

## AI sharpen (optional)

Upscales soft or low-resolution pages 4x with the Real-ESRGAN model, then fits them back to a sensible size. It runs entirely on this Mac's GPU, so nothing is uploaded.

- It needs the upscaler toolkit in `~/Tools/ai-upscaler` (a Python venv with `realesrgan-ncnn-py`, Pillow and NumPy). Set `PDFSTITCHER_AI_DIR` to use another folder.
- Without the toolkit the rest of the app works as normal and the feature reports why it is unavailable. `python3 server.py --check` prints the current status.
- Expect roughly 15 to 40 seconds per page on an Apple M4. Pages are processed one at a time.

## Host it on Cloudflare Pages

The website works without the server. AI sharpen needs the Mac app running (see below). In Cloudflare, **Workers & Pages → Create → Pages → Connect to Git**, pick this repo, then set:

- Build command: `bash build-web.sh`
- Build output directory: `dist`

Everything runs in the visitor's browser, and no file is uploaded.

### AI sharpen on the hosted site

The hosted page can use the AI on **your own Mac**: it talks to the PDF Stitcher app at `127.0.0.1:8765`. Nothing goes through Cloudflare or any other server. Visitors without the app see "AI sharpen: connect" (Chrome and Edge) or "AI sharpen off", and everything else works as normal.

1. Start the PDF Stitcher app (or `python3 server.py`) on the Mac.
2. Tell it which site to trust, once. Use your real address, with no path and no trailing slash. It takes effect at once, with no restart:

   ```bash
   echo "https://your-site.pages.dev" >> ~/.pdfstitcher-origins
   ```

   One address per line. Custom domains work the same way. Only `https://` sites are accepted, plus `localhost`-style hosts for development. You can also use the `PDFSTITCHER_ORIGINS` environment variable.
3. Open the site in **Chrome, Edge or Firefox** and click **AI sharpen** at the top. Chrome asks once whether the site may connect to apps on this device (the "Local network" permission). Allow it.

Safari cannot do this: it blocks web pages from reaching `127.0.0.1`. Any site not on your list is refused by the app, so other web pages cannot use your GPU.

## Built with

- [pdf-lib](https://pdf-lib.js.org/) (MIT): writing PDFs
- [PDF.js](https://mozilla.github.io/pdf.js/) (Apache-2.0): rendering pages
- [OpenCV.js](https://docs.opencv.org/) (Apache-2.0): paper detection and straightening
- [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) (BSD-3-Clause) via [realesrgan-ncnn-py](https://github.com/Tohrusky/realesrgan-ncnn-py): optional AI sharpen

The browser libraries are bundled in `lib/` under their own licences. The AI toolkit is installed separately.
