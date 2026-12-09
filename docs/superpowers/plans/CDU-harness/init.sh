#!/bin/bash
set -e
DIR="$(cd "$(dirname "$0")/../../../.." && pwd)"
cd "$DIR"
export BASH_MAX_OUTPUT_LENGTH=15000
if [ ! -f package.json ]; then
  echo "✓ Greenfield: no package.json yet (CDU001 scaffolds it)"
  exit 0
fi
[ -d node_modules ] || npm ci
echo "✓ Dependencies installed"
npm test -- --run --passWithNoTests >/tmp/CDU-init-test.log 2>&1 && echo "✓ Tests pass" || { echo "✗ Tests failing — see /tmp/CDU-init-test.log"; exit 1; }
