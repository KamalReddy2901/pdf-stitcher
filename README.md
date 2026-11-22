# PDF Stitcher

A single-page browser tool for combining, reordering and cleaning up PDF pages. Everything runs locally in the browser, so your files are never uploaded.

## What it does

- **Pages:** click to select, Shift-click to select a range, Ctrl/Cmd-click to toggle. Drag cards to reorder; dragging a selected page moves the whole selection. Rotate or insert per card.
- **Photographed notes (optional):** finds the actual paper on each page, straightens it and removes the background (table, clothes and so on). Check Before → After and fix any page by hand with ✎ Edit.
- **Group crop (optional):** select a group of pages (sizes can differ), trim them together in a blended view and apply. Each page keeps its own crop.

## Run it

```bash
./start.command
```

This serves the folder on http://localhost:8765 and opens it. Any static server works too (for example `python3 -m http.server`), then open `index.html`.

`build-app.sh` copies the site into a local `~/Applications/PDF Stitcher.app` wrapper, if you have one.

## Built with

- [pdf-lib](https://pdf-lib.js.org/) (MIT): writing PDFs
- [PDF.js](https://mozilla.github.io/pdf.js/) (Apache-2.0): rendering pages
- [OpenCV.js](https://docs.opencv.org/) (Apache-2.0): paper detection and straightening

The libraries are bundled in `lib/` under their own licences.
