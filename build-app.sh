#!/bin/bash
# Rebuilds ~/Applications/PDF Stitcher.app from index.html + lib/ (run again after any change)
cd "$(dirname "$0")"
A="$HOME/Applications/PDF Stitcher.app"
rm -rf "$A/Contents/Resources/site"; mkdir -p "$A/Contents/Resources/site"
cp -R index.html lib "$A/Contents/Resources/site/"
touch "$A"; echo "Updated $A"
