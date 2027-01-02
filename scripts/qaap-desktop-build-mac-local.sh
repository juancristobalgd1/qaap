#!/usr/bin/env bash
# Builds the macOS desktop installers on this Apple Silicon Mac, checks them and uploads them to an existing release, then
# publishes the release once every installer is there. Use it when GitHub has no macOS runners left and cancels those jobs.
#
#   scripts/qaap-desktop-build-mac-local.sh desktop-v0.1.23            # arm64 and x64
#   scripts/qaap-desktop-build-mac-local.sh desktop-v0.1.23 arm64      # only one
#
# It builds in a throwaway git worktree at the tag (your checkout and node_modules are not touched) and removes it
# afterwards. Needs: macOS on arm64 (with Rosetta for x64), Node 24 (npm 11), gh logged in with write access and ~10 GB of
# free disk (~5 GB when your checkout has the lockfile and dependency patches of the tag); it stops by itself when less than 1 GB is left. Nothing is signed (same as CI). It opens no window by default: the
# checks run the app as plain Node. With QAAP_DESKTOP_START_SMOKE=1 the verify step also starts the packaged app
# (scripts/qaap-desktop-start-smoke.mjs), which opens its window on this Mac, for the start-up check that CI runs too.
set -euo pipefail

TAG="${1:-}"
if [[ ! "${TAG}" =~ ^desktop-v([0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
    echo "usage: $0 desktop-vX.Y.Z [arm64|x64]" >&2
    exit 2
fi
VERSION="${BASH_REMATCH[1]}"
case "${2:-both}" in
    both) ARCHS=(arm64 x64) ;;
    arm64 | x64) ARCHS=("$2") ;;
    *) echo "Unknown architecture: $2" >&2; exit 2 ;;
esac

if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
    echo "This must run on an Apple Silicon Mac (uname: $(uname -s) $(uname -m))." >&2
    exit 1
fi
command -v gh >/dev/null || { echo "gh (GitHub CLI) is required." >&2; exit 1; }
node_major="$(node -p 'process.versions.node.split(".")[0]')"
if (( node_major < 24 )) || [[ "$(node -p process.arch)" != arm64 ]]; then
    echo "Node 24+ for arm64 is required (found $(node -v) $(node -p process.arch)); the lockfile needs npm 11." >&2
    exit 1
fi
if [[ " ${ARCHS[*]} " == *" x64 "* ]] && ! arch -x86_64 /usr/bin/true 2>/dev/null; then
    echo "The x64 installer needs Rosetta: softwareupdate --install-rosetta" >&2
    exit 1
fi

# Git's file watcher can hang on a Mac with many worktrees, and a new worktree does not need it.
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=false NODE_OPTIONS=--max_old_space_size=4096

REPO_ROOT="$(git rev-parse --show-toplevel)"
TEMP="$(cd "${TMPDIR:-/tmp}" && pwd -P)"
WORKDIR="${TEMP}/qaap-desktop-${VERSION}"
TOOLS="${TEMP}/qaap-desktop-x64-tools-${VERSION}"
BASE_PATH="${PATH}"

fail() { echo "$*" >&2; exit 1; }
free_mb() { df -m "${TEMP}" | awk 'END {print $4}'; }
step() { echo "==> $* ($(date +%T), $(free_mb) MB free)"; }

need_free_mb() {
    local needed="${QAAP_DESKTOP_MIN_FREE_MB:-$1}"
    if (( $(free_mb) < needed )); then
        fail "Only $(free_mb) MB free under ${TEMP}; need ~${needed} MB. Free some space first (a restart also empties the swap files)."
    fi
}

need_free_mb 5000
if ! git ls-remote --exit-code --tags origin "${TAG}" >/dev/null; then
    echo "Tag ${TAG} is not on GitHub: push it first, so the workflow creates the draft release." >&2
    exit 1
fi

MOUNT=""
GUARD=""
cleanup() {
    [[ -n "${GUARD}" ]] && kill "${GUARD}" 2>/dev/null || true
    [[ -n "${MOUNT}" ]] && hdiutil detach "${MOUNT}" >/dev/null 2>&1 || true
    git -C "${REPO_ROOT}" worktree remove --force "${WORKDIR}" >/dev/null 2>&1 || true
    [[ -d "${TOOLS}" ]] && rm -r "${TOOLS}" || true
}
trap cleanup EXIT
trap 'exit 1' TERM INT

# Compiling many packages at once can fill the memory, and macOS then fills the disk with swap: never leave the Mac without any.
( while sleep 5; do if (( $(free_mb) < 1000 )); then echo "Stopped: less than 1 GB of disk left." >&2; kill -TERM $$; pkill -TERM -P $$ || true; exit; fi; done ) &
GUARD=$!

git -C "${REPO_ROOT}" fetch --quiet origin "refs/tags/${TAG}:refs/tags/${TAG}"
git -C "${REPO_ROOT}" worktree add --quiet --detach "${WORKDIR}" "${TAG}"
cd "${WORKDIR}"

export NX_WORKSPACE_ROOT_PATH="${WORKDIR}" NX_DAEMON=false

step "Installing dependencies"
COW_CLONED=0
if [[ -d "${REPO_ROOT}/node_modules" && ! -L "${REPO_ROOT}/node_modules" ]] && cmp -s "${REPO_ROOT}/package-lock.json" "${WORKDIR}/package-lock.json" \
    && ( [[ ! -d "${REPO_ROOT}/dev-packages/cli/patches" && ! -d "${WORKDIR}/dev-packages/cli/patches" ]] || diff -rq "${REPO_ROOT}/dev-packages/cli/patches" "${WORKDIR}/dev-packages/cli/patches" >/dev/null ); then # postinstall patches node_modules
    step "Cloning node_modules via APFS CoW from ${REPO_ROOT} (zero extra disk blocks)"
    if cp -cR "${REPO_ROOT}/node_modules" "${WORKDIR}/node_modules"; then
        COW_CLONED=1
        # Also CoW-clone nested non-hoisted workspace node_modules directories.
        for ws_root in dev-packages packages examples; do
            for nested in "${REPO_ROOT}/${ws_root}"/*/node_modules; do
                [[ -d "${nested}" && ! -L "${nested}" ]] || continue
                rel="${nested#"${REPO_ROOT}/"}"
                dst_dir="${WORKDIR}/${rel}"
                [[ -d "$(dirname "${dst_dir}")" && ! -e "${dst_dir}" ]] || continue
                cp -cR "${nested}" "${dst_dir}" || { COW_CLONED=0; break 2; }
            done
        done
        # npm ci also builds the ffmpeg addon inside its workspace.
        addon=dev-packages/ffmpeg/build
        [[ -f "${REPO_ROOT}/${addon}/Release/ffmpeg.node" ]] && cp -cR "${REPO_ROOT}/${addon}" "${WORKDIR}/${addon}" || COW_CLONED=0
    fi
    if [[ "${COW_CLONED}" == 1 ]]; then
        # Ensure afterInstall artifacts (e.g. core catalog.json) exist in the fresh worktree.
        npm run -s compute-references
        npx lerna run afterInstall
    else
        # An incomplete clone would package missing or wrong versions: start again from the lockfile.
        rm -rf "${WORKDIR}/node_modules" "${WORKDIR}"/{dev-packages,packages,examples}/*/node_modules
    fi
fi
if [[ "${COW_CLONED}" == 0 ]]; then
    need_free_mb 10000
    bash scripts/qaap-npm-ci-retry.sh
fi
node node_modules/electron/install.js
bash scripts/qaap-electron-headers.sh

step "Compiling"
if [[ -f scripts/qaap-ts-cache-sync.mjs ]]; then
    # Single-process incremental `tsc -b` avoids spawning 113 separate TS heaps into macOS swap.
    node scripts/qaap-ts-cache-sync.mjs compile
else
    npx lerna run compile --concurrency 2
fi

step "Downloading plugins"
# Never copy them from the checkout: the downloader keeps any existing folder, whatever its version.
npm run download:plugins -- --rate-limit 3

package() {
    step "Packaging the $1 dmg"
    (cd examples/electron && CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --config electron-builder.yml \
        --publish never -c.extraMetadata.version="${VERSION}" --mac dmg "--$1")
}

# The tools and native modules of an Intel Mac, on top of the arm64 tree. Everything runs under Rosetta from here on.
prepare_x64() {
    step "Preparing the x64 toolchain"
    mkdir -p "${TOOLS}/node" "${TOOLS}/tmp"
    local node_version archive name entry url integrity
    node_version="$(node -v)"
    archive="node-${node_version}-darwin-x64.tar.xz"
    (cd "${TOOLS}" && curl -fsSLO "https://nodejs.org/dist/${node_version}/${archive}" \
        && curl -fsSL "https://nodejs.org/dist/${node_version}/SHASUMS256.txt" | grep " ${archive}\$" | shasum -a 256 -c -)
    tar -xJf "${TOOLS}/${archive}" -C "${TOOLS}/node" --strip-components 1
    export PATH="${TOOLS}/node/bin:${BASE_PATH}" npm_config_arch=x64
    [[ "$(node -p process.arch)" == x64 ]] || fail "Node for x64 does not run."
    # npm ci installs these only for the machine it runs on.
    for name in @esbuild/darwin-x64 @parcel/watcher-darwin-x64 @vscode/ripgrep-darwin-x64; do
        entry="$(node -p "const p=require('./package-lock.json').packages['node_modules/${name}']; p.resolved+' '+p.integrity")"
        read -r url integrity <<<"${entry}"
        curl -fsSL "${url}" -o "${TOOLS}/package.tgz"
        [[ "sha512-$(openssl dgst -sha512 -binary "${TOOLS}/package.tgz" | openssl base64 -A)" == "${integrity}" ]] || fail "Bad integrity: ${name}"
        mkdir -p "node_modules/${name}"
        tar -xzf "${TOOLS}/package.tgz" -C "node_modules/${name}" --strip-components 1
    done
    local modules=node-pty,native-keymap,find-git-repositories,drivelist,keytar,ssh2,cpu-features
    (cd examples/electron && npx --no-install electron-rebuild -f --arch x64 "-w=${modules}" "-o=${modules}")
    (cd dev-packages/ffmpeg && node ../../node_modules/node-gyp/bin/node-gyp.js rebuild --arch=x64)
    # Optional module that only builds for plain Node (the app falls back to JavaScript, as on every platform); the bundle needs the file.
    (cd node_modules/ssh2/lib/protocol/crypto && node "${WORKDIR}/node_modules/node-gyp/bin/node-gyp.js" \
        "--target=${node_version}" --real_openssl_major=3 --arch=x64 rebuild)
    mv node_modules/electron/dist node_modules/electron/dist-arm64
    node node_modules/electron/install.js
}

# Signature, version, architecture, and that the native modules load in the packaged app.
verify() {
    local arch="$1" cpu=arm64 dmg="examples/electron/build/installers/Qaap-mac-$1.dmg" app resources
    [[ "${arch}" == x64 ]] && cpu=x86_64
    step "Checking ${dmg##*/}"
    hdiutil verify -quiet "${dmg}"
    MOUNT="${TEMP}/qaap-desktop-mount-${VERSION}-${arch}"
    mkdir -p "${MOUNT}"
    hdiutil attach -nobrowse -readonly -mountpoint "${MOUNT}" "${dmg}" >/dev/null
    app="${MOUNT}/Qaap.app"
    resources="${app}/Contents/Resources/app"
    codesign --verify --deep --strict "${app}"
    [[ "$(plutil -extract CFBundleShortVersionString raw "${app}/Contents/Info.plist")" == "${VERSION}" ]] || fail "The app is not version ${VERSION}."
    [[ "$(lipo -archs "${app}/Contents/MacOS/Qaap")" == "${cpu}" ]] || fail "The app is not for ${cpu}."
    [[ "$(lipo -archs "${resources}/lib/backend/native/rg")" == "${cpu}" ]] || fail "The tools of the app are not for ${cpu}."
    # The Electron the app runs must be the one the native modules were rebuilt for (examples/electron/package.json).
    local expected_electron loaded
    expected_electron="$(node -p "require('./examples/electron/package.json').devDependencies.electron")"
    loaded="$( (cd / && ELECTRON_RUN_AS_NODE=1 NODE_OPTIONS='' "${app}/Contents/MacOS/Qaap" -e "
        for (const name of ['keytar', 'watcher', 'keymapping', 'cpufeatures', 'drivelist']) { require('${resources}/lib/backend/native/' + name + '.node'); }
        require('${resources}/lib/prebuilds/darwin-${arch}/pty.node');
        console.log('native modules load:', process.versions.electron, process.arch);") )"
    [[ "${loaded}" == "native modules load: ${expected_electron} ${arch}" ]] \
        || fail "The packaged app does not run Electron ${expected_electron} for ${arch}: got '${loaded}'."
    # The start-up check opens the app's window, so it runs only when asked for. It runs before the volume is detached.
    local smoke=0
    if [[ "${QAAP_DESKTOP_START_SMOKE:-0}" == 1 ]]; then
        step "Starting the packaged app (start-up check, opens its window)"
        node scripts/qaap-desktop-start-smoke.mjs --executable "${app}/Contents/MacOS/Qaap" || smoke=$?
    fi
    for _ in 1 2 3 4 5; do hdiutil detach "${MOUNT}" >/dev/null 2>&1 && break; sleep 2; done
    MOUNT=""
    (( smoke == 0 )) || fail "The packaged app did not start its backend and load its window (exit ${smoke})."
}

for arch in "${ARCHS[@]}"; do
    if [[ "${arch}" == arm64 ]]; then
        step "Production bundle (arm64)"
        (cd examples/electron && npm run build:production)
    else
        prepare_x64
        step "Production bundle (x64)"
        # The cache of ffmpeg in the temporary folder does not tell one architecture from the other.
        (cd examples/electron && TMPDIR="${TOOLS}/tmp" npx --no-install theia build --mode production)
    fi
    package "${arch}"
    verify "${arch}"
    files=("Qaap-mac-${arch}.dmg" "Qaap-mac-${arch}.dmg.blockmap")
    # As in CI, the update feed of macOS is the one of the x64 build.
    [[ "${arch}" == x64 ]] && files+=(latest-mac.yml)
    # The workflow creates the draft, and it can wait for a runner longer than this build takes.
    for _ in $(seq 120); do
        gh release view "${TAG}" >/dev/null 2>&1 && break
        sleep 30
    done
    step "Uploading ${files[*]}"
    (cd examples/electron/build/installers && gh release upload "${TAG}" "${files[@]}" --clobber)
done

assets="$(gh release view "${TAG}" --json assets --jq '.assets[].name')"
for file in Qaap-mac-arm64.dmg Qaap-mac-x64.dmg Qaap-win-x64.exe Qaap-linux-x86_64.AppImage Qaap-linux-x86_64.deb; do
    if ! grep -qx "${file}" <<<"${assets}"; then
        echo "Uploaded, but ${file} is still missing: the release stays a draft. Publish it once it is there:" >&2
        echo "  gh release edit ${TAG} --draft=false --prerelease" >&2
        exit 0
    fi
done
gh release edit "${TAG}" --draft=false --prerelease
step "${TAG} published with every installer"
