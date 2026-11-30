#!/bin/bash
# Rebuilds ~/Applications/PDF Stitcher.app from the site files + server (run again after any change)
cd "$(dirname "$0")" || exit 1
A="$HOME/Applications/PDF Stitcher.app"
S="$A/Contents/Resources/site"
for f in index.html app.css app.js lib server.py ai app/run; do
  [ -e "$f" ] || { echo "Build failed: $f is missing"; exit 1; }
done
rm -rf "$S"; mkdir -p "$S" "$A/Contents/MacOS"
cp -R index.html app.css app.js lib server.py ai "$S/"
cp app/run "$A/Contents/MacOS/run" && chmod +x "$A/Contents/MacOS/run"
codesign --force --deep --sign - "$A" >/dev/null 2>&1
touch "$A"; echo "Updated $A"
