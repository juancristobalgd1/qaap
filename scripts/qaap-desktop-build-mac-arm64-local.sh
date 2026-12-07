#!/usr/bin/env bash
# Builds the macOS arm64 desktop installer on this Apple Silicon Mac and uploads it to an existing release, then
# publishes the release once every installer is there. Use it when GitHub's macOS arm64 runners keep cancelling the
# job for lack of capacity (the release workflow already retries once on another arm64 image).
#
#   scripts/qaap-desktop-build-mac-arm64-local.sh desktop-v0.1.23
#
# It builds in a throwaway git worktree at the tag (your checkout and node_modules are not touched) and removes it
# afterwards. Needs: macOS on arm64, Node 24 (npm 11), gh logged in with write access, and ~8 GB of free disk.
# Nothing is signed (same as CI). It never starts the app, so it cannot open a window in a running Qaap.
set -euo pipefail

TAG="${1:-}"
if [[ ! "${TAG}" =~ ^desktop-v([0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
    echo "usage: $0 desktop-vX.Y.Z" >&2
    exit 2
fi
VERSION="${BASH_REMATCH[1]}"

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
    echo "This must run on an Apple Silicon Mac (uname: $(uname -s) $(uname -m))." >&2
    exit 1
fi
command -v gh >/dev/null || { echo "gh (GitHub CLI) is required." >&2; exit 1; }
node_major="$(node -p 'process.versions.node.split(".")[0]')"
if (( node_major < 24 )); then
    echo "Node 24+ is required (found $(node -v)); the lockfile needs npm 11." >&2
    exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
WORKDIR="${TMPDIR:-/tmp}/qaap-desktop-arm64-${VERSION}"

# Several parallel npm ci runs once filled this disk; check before starting.
free_gb="$(df -g "${TMPDIR:-/tmp}" | awk 'NR==2 {print $4}')"
if (( free_gb < 8 )); then
    echo "Only ${free_gb} GB free under ${TMPDIR:-/tmp}; need ~8 GB. Free some space first." >&2
    exit 1
fi

if ! gh release view "${TAG}" >/dev/null 2>&1; then
    echo "Release ${TAG} does not exist yet: push the tag first so the workflow creates the draft." >&2
    exit 1
fi
if gh release view "${TAG}" --json assets --jq '.assets[].name' | grep -qx 'Qaap-mac-arm64.dmg'; then
    echo "Release ${TAG} already has Qaap-mac-arm64.dmg; nothing to do."
    exit 0
fi

cleanup() {
    git -C "${REPO_ROOT}" worktree remove --force "${WORKDIR}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

git -C "${REPO_ROOT}" fetch --quiet origin "refs/tags/${TAG}:refs/tags/${TAG}"
rm -rf "${WORKDIR}"
git -C "${REPO_ROOT}" worktree add --quiet --detach "${WORKDIR}" "${TAG}"
cd "${WORKDIR}"

echo "==> Installing dependencies"
bash scripts/qaap-npm-ci-retry.sh
node node_modules/electron/install.js
echo "==> Compiling"
NODE_OPTIONS=--max_old_space_size=4096 npm run compile
echo "==> Downloading plugins"
npm run download:plugins -- --rate-limit 3
echo "==> Production bundle"
(cd examples/electron && NODE_OPTIONS=--max_old_space_size=4096 npm run build:production)
echo "==> Packaging the arm64 dmg"
(cd examples/electron && CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --config electron-builder.yml \
    --publish never -c.extraMetadata.version="${VERSION}" --mac dmg --arm64)

cd examples/electron/build/installers
test -s Qaap-mac-arm64.dmg || { echo "Qaap-mac-arm64.dmg was not produced." >&2; exit 1; }
shopt -s nullglob
# The x64 job already uploaded latest-mac.yml; only the arm64 installer and its blockmap are added here.
files=(Qaap-mac-arm64.dmg Qaap-mac-arm64.dmg.blockmap)
echo "==> Uploading ${files[*]}"
gh release upload "${TAG}" "${files[@]}" --clobber

assets="$(gh release view "${TAG}" --json assets --jq '.assets[].name')"
for file in Qaap-mac-arm64.dmg Qaap-mac-x64.dmg Qaap-win-x64.exe Qaap-linux-x86_64.AppImage Qaap-linux-x86_64.deb; do
    if ! grep -qx "${file}" <<<"${assets}"; then
        echo "Uploaded the arm64 installer, but ${file} is still missing: the release stays a draft." >&2
        exit 1
    fi
done
gh release edit "${TAG}" --draft=false --prerelease
echo "==> ${TAG} published with every installer."
