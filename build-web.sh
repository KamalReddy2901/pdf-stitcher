#!/bin/bash
# Builds the static website into ./dist (only the browser files; no server, no AI, no Mac app).
# Cloudflare Pages: build command `bash build-web.sh`, output directory `dist`.
cd "$(dirname "$0")" || exit 1
for f in index.html app.css app.js lib web/404.html web/_headers; do
  [ -e "$f" ] || { echo "Build failed: $f is missing"; exit 1; }
done
rm -rf dist && mkdir dist
cp -R index.html app.css app.js lib dist/
cp web/404.html web/_headers dist/
echo "Built dist/ ($(du -sh dist | cut -f1))"
