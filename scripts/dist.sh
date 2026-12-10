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
echo "dmg: $(ls release/*.dmg)"
