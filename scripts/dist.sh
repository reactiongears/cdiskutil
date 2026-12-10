#!/bin/bash
# Builds the macOS dmg into release/.
# electron-builder packs into a temp folder first: inside an iCloud-synced folder such as
# ~/Documents, macOS adds file-provider extended attributes to the .app bundle that cannot be
# removed, and codesign then refuses it ("resource fork, Finder information, or similar detritus").
set -euo pipefail
cd "$(dirname "$0")/.."
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/cdiskutil-dist.XXXXXX")"
electron-vite build
electron-builder --mac dmg --publish never --config.directories.output="$STAGE"
mkdir -p release
cp "$STAGE"/*.dmg release/
# Give the .dmg file itself the app icon in Finder. This is a local Finder attribute: it shows on
# this Mac, but a copy downloaded from the web shows the generic disk-image icon.
for dmg in release/*.dmg; do
  osascript -l JavaScript -e 'ObjC.import("AppKit");
    function run(a){ const img=$.NSImage.alloc.initWithContentsOfFile(a[0]);
      return $.NSWorkspace.sharedWorkspace.setIconForFileOptions(img, a[1], 0); }' \
    "$PWD/build/icon.icns" "$PWD/$dmg" >/dev/null || echo "note: could not set Finder icon on $dmg"
done
echo "dmg: $(ls release/*.dmg)"
