#!/usr/bin/env bash
# Downloads the Electron headers of examples/electron once, before `theia rebuild:electron` builds the native modules.
# electron-rebuild builds them at the same time and each one would download and extract the same headers into the same
# folder: one extraction then fails with "invalid PAX record" (seen in desktop-v0.1.116). With the headers in place,
# electron-rebuild finds them and downloads nothing.
#
#   bash scripts/qaap-electron-headers.sh [devdir]     (from the repository root, after npm ci)
#
# devdir defaults to ~/.electron-gyp, where electron-rebuild looks for them.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(node -p "require(process.argv[1]).devDependencies.electron" "${ROOT}/examples/electron/package.json")"
if [[ ! "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "examples/electron/package.json must pin the electron devDependency to an exact version (found: ${VERSION})." >&2
    exit 1
fi
# Resolved by Node, not by the shell: ~ and $HOME are not native paths on Windows runners.
DEVDIR="${1:-$(node -p "require('path').join(require('os').homedir(), '.electron-gyp')")}"

node "${ROOT}/node_modules/node-gyp/bin/node-gyp.js" install \
    --target="${VERSION}" \
    --dist-url=https://www.electronjs.org/headers \
    --devdir="${DEVDIR}"
echo "Electron ${VERSION} headers are in ${DEVDIR}"
