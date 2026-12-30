# Multi-stage image for the browser example (frontend + Node backend).
# Works on Railway, Fly.io, Hetzner, or any host with Docker.

# Base images are pinned by version and digest (enforced by scripts/qaap-dockerfile-base-pin-check.sh):
# a moving tag such as node:22-bookworm makes a rebuild of the same commit differ from the image
# CI built and verified. Bump a pin deliberately: resolve the new index digest, let the publish and
# verify jobs prove it, then deploy. These are the bases of the verified GHCR image for 3452a58d3.

# --- Layout for layer reuse ---------------------------------------------------
# The image is rebuilt and re-pulled on every deploy, so what does not change with the Qaap sources
# gets its own cached stage and runtime layer:
#   manifests -> deps:                 package manifests only -> `npm ci` + theia-patch + target-arch codex prune
#   manifests -> upstream-build:       dev-packages + 75 upstream packages + qaap-archive -> compiled once
#   upstream-build -> plugins:         theiaPlugins manifest -> `download:plugins` (~310 MB)
#   upstream-build -> build:           Qaap packages + ai-terminal/ai-ide + examples/browser production bundle
# The runtime copies node_modules (deps), /app/plugins (plugins) and /app-out (build) as three
# layers. A commit that only touches Qaap sources hits cache on deps, upstream-build and plugins
# (each cached on its own scope in qaap-vps-deploy.yml), compiles only the Qaap packages + browser
# bundle, and the VPS (host and rootless tenant daemons) downloads only the slimmed build layer.

# --- Dependency manifests & source split ---------------------------------------
# Node 22.23.3 (bookworm), multi-arch index digest.
FROM node:22.23.3-bookworm@sha256:363e1587494626837fa7f9a23bdb453d13b0ff3c67c705c2805cfc69c2d2fad7 AS manifests

WORKDIR /src
COPY package.json package-lock.json lerna.json ./
COPY configs ./configs
COPY scripts ./scripts
COPY dev-packages ./dev-packages
COPY packages ./packages
COPY examples ./examples
COPY sample-plugins ./sample-plugins

# Workspace package.json files (workspaces: dev-packages/*, packages/*, examples/*,
# sample-plugins/*/*), the dev-package bins npm links into node_modules/.bin, and the theia-patch
# patches. Root postinstall and theiaPlugins* are stripped here so source/plugin-only edits do not
# invalidate `deps`. BuildKit keys every COPY --from below on content, not timestamps, so unchanged
# slices are cache hits even though this stage reruns on every commit.
RUN mkdir -p /manifests /plugin-manifest \
        /upstream-src/packages /upstream-src/scripts /qaap-src/packages \
    && { printf '%s\n' package.json package-lock.json lerna.json dev-packages/cli/patches; \
         find dev-packages packages examples -mindepth 2 -maxdepth 2 -name package.json; \
         find sample-plugins -mindepth 3 -maxdepth 3 -name package.json; \
         find dev-packages -mindepth 2 -maxdepth 2 -name bin -type d; } \
        | sort | xargs cp -r --parents -t /manifests \
    && (cd /manifests && npm pkg delete scripts.postinstall theiaPlugins theiaPluginsDir theiaPluginsExcludeIds) \
    && node -e "const fs=require('fs'), p=JSON.parse(fs.readFileSync('package.json','utf8')); fs.writeFileSync('/plugin-manifest/package.json', JSON.stringify({ name: p.name, private: true, theiaPluginsDir: p.theiaPluginsDir, theiaPlugins: p.theiaPlugins, theiaPluginsExcludeIds: p.theiaPluginsExcludeIds }, null, 2) + '\n');" \
    && cp -a configs dev-packages /upstream-src/ \
    && cp -a scripts/compile-references.js scripts/qaap-archive-security-check.js /upstream-src/scripts/ \
    && cp -a package.json scripts examples sample-plugins /qaap-src/ \
    && for dir in packages/*; do \
         name="$(basename "$dir")"; \
         case "$name" in \
           qaap-archive) cp -a "$dir" /upstream-src/packages/ ;; \
           qaap-*|ai-terminal|ai-ide) cp -a "$dir" /qaap-src/packages/ ;; \
           *) cp -a "$dir" /upstream-src/packages/ ;; \
         esac; \
       done \
    && find /manifests /plugin-manifest /upstream-src -exec touch -h -d @0 {} +

# --- Dependencies --------------------------------------------------------------
# Node 22.23.3 (bookworm), multi-arch index digest.
FROM node:22.23.3-bookworm@sha256:363e1587494626837fa7f9a23bdb453d13b0ff3c67c705c2805cfc69c2d2fad7 AS deps

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    make \
    g++ \
    git \
    ca-certificates \
    pkg-config \
    libx11-dev \
    libxkbfile-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV NODE_OPTIONS=--max_old_space_size=4096 \
    PUPPETEER_SKIP_DOWNLOAD=true

COPY scripts/qaap-npm-ci-retry.sh ./scripts/qaap-npm-ci-retry.sh
COPY --from=manifests /manifests ./

# Whole-install retries on registry resets (scripts/qaap-npm-ci-retry.sh, also used by CI) and a
# BuildKit cache mount for the npm cache (never part of a layer). RUN --mount needs BuildKit, the
# default builder of `docker buildx`/Compose v2; its built-in Dockerfile frontend supports cache
# mounts, so no `# syntax=` line (that would pull an unpinned frontend image at build time).
# theia-patch is the only part of the root postinstall that edits node_modules, so it runs here and
# node_modules is final after this layer. Non-target-arch vendor binaries in @openai/codex-sdk
# (macOS/Windows/other Linux arches, ~185 MB) are pruned in the same layer so they never ship.
ARG TARGETARCH
RUN --mount=type=cache,target=/root/.npm \
    bash scripts/qaap-npm-ci-retry.sh --include=optional \
    && node dev-packages/cli/bin/theia-patch.js \
    && arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "$arch" in \
         amd64) keep_vendor="x86_64-unknown-linux-musl" ;; \
         arm64) keep_vendor="aarch64-unknown-linux-musl" ;; \
         *) keep_vendor="" ;; \
       esac \
    && if [ -n "$keep_vendor" ] && [ -d node_modules/@openai/codex-sdk/vendor ]; then \
         find node_modules/@openai/codex-sdk/vendor -mindepth 1 -maxdepth 1 -type d ! -name "$keep_vendor" -exec rm -rf {} +; \
       fi

# --- Runtime node_modules (pruned of verified dev/test-only packages) ----------
# `deps` keeps build/lint/test tooling for `upstream-build` and `build`. Before copying
# `/app/node_modules` into the final `runtime` image, drop only packages verified against
# `package-lock.json` to have zero direct or transitive runtime references from `packages/*` or
# `examples/browser` (keeps `playwright-core` and `puppeteer-core`, which are runtime deps).
# `COPY --from=runtime-deps` below flattens only the remaining files into `runtime`, saving ~200 MB.
FROM deps AS runtime-deps

RUN rm -rf \
    node_modules/allure-commandline \
    node_modules/allure-playwright \
    node_modules/@typescript-eslint \
    node_modules/nx \
    node_modules/@nx \
    node_modules/typescript \
    node_modules/@eclipse-dash \
    node_modules/@vscode/vsce \
    node_modules/@vscode/vsce-sign \
    node_modules/@vscode/vsce-sign-* \
    node_modules/puppeteer \
    node_modules/puppeteer-to-istanbul \
    node_modules/typedoc \
    node_modules/playwright \
    node_modules/@playwright \
    node_modules/eslint \
    node_modules/jsdom \
    node_modules/sinon \
    node_modules/mocha \
    node_modules/lerna \
    node_modules/nyc \
    node_modules/chai \
    node_modules/electron \
    node_modules/electron-builder \
    node_modules/app-builder-lib \
    node_modules/electron-mocha \
    node_modules/tslint

# --- Upstream compile (cached independently of Qaap sources) -------------------
FROM deps AS upstream-build

COPY --from=manifests /upstream-src ./

# Precompile all dev-packages, @theia/qaap-archive and the 75 upstream packages that do not depend
# on Qaap product packages (ai-terminal and ai-ide depend on qaap-adapters, so they compile in
# `build`). Keeping upstream sources disjoint from `/qaap-src` preserves tsconfig.tsbuildinfo so
# `build` never recompiles upstream packages on Qaap-only commits. Single-process `tsc -b` avoids
# spawning 80+ separate TypeScript processes.
RUN node scripts/qaap-archive-security-check.js \
    && node scripts/compile-references.js \
    && npx lerna run afterInstall \
    && node -e ' \
      const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process"); \
      const roots = []; \
      for (const d of ["dev-packages", "packages"]) { \
        if (!fs.existsSync(d)) continue; \
        for (const n of fs.readdirSync(d).sort()) { \
          const p = path.join(d, n); \
          if (!fs.existsSync(path.join(p, "tsconfig.json")) || !fs.existsSync(path.join(p, "package.json"))) continue; \
          const pkg = JSON.parse(fs.readFileSync(path.join(p, "package.json"), "utf8")); \
          if (pkg.scripts && pkg.scripts.compile) roots.push(p); \
        } \
      } \
      execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-b", ...roots], { stdio: "inherit" }); \
    '

# --- Plugins (cached independently of Qaap sources) ----------------------------
# Inherits the already-compiled @theia/cli (and @theia/electron types it references) from
# `upstream-build`, so plugins only re-download when upstream/CLI or theiaPlugins* change.
FROM upstream-build AS plugins

COPY --from=manifests /plugin-manifest/package.json /plugin-manifest/package.json
RUN cd /plugin-manifest \
    && node /app/dev-packages/cli/bin/theia.js download:plugins --rate-limit 5 --ignore-errors

# --- Build ---------------------------------------------------------------------
FROM upstream-build AS build

COPY --from=manifests /qaap-src ./

RUN node scripts/qaap-archive-security-check.js \
    && node scripts/compile-references.js \
    && node -e ' \
      const fs = require("fs"), path = require("path"), { execFileSync } = require("child_process"); \
      const roots = []; \
      for (const n of fs.readdirSync("packages").sort()) { \
        if (!(n.startsWith("qaap-") || n === "ai-terminal" || n === "ai-ide")) continue; \
        const p = path.join("packages", n); \
        if (!fs.existsSync(path.join(p, "tsconfig.json")) || !fs.existsSync(path.join(p, "package.json"))) continue; \
        const pkg = JSON.parse(fs.readFileSync(path.join(p, "package.json"), "utf8")); \
        if (pkg.scripts && pkg.scripts.compile) roots.push(p); \
      } \
      execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-b", ...roots], { stdio: "inherit" }); \
    ' \
    && (cd packages/qaap-plugins && node scripts/build-office-apps.mjs)

WORKDIR /app/examples/browser
# Off by default: the production backend stays unbundled (see doc/qaap-bundled-backend.md). With 1, the build also writes the
# bundle's entry stub and a V8 compile cache (lib/compile-cache) generated with this image's Node binary, root-owned and read-only.
ARG QAAP_BACKEND_COMPILE_CACHE=0
RUN npm run build:production
# Only when the cache is on. Hard total timeout, no network, and tmpfs for the folders the backend writes to, so nothing it
# creates (HOME, /tmp, /workspace) reaches the layer. A failure only prints a warning: the image build still succeeds.
RUN --network=none \
    --mount=type=tmpfs,target=/tmp \
    --mount=type=tmpfs,target=/workspace \
    --mount=type=tmpfs,target=/root \
    if [ "$QAAP_BACKEND_COMPILE_CACHE" = 1 ]; then node /app/scripts/qaap-generate-backend-compile-cache.mjs; fi

# Pre-warmed handoff compatibility (scripts/qaap-vps-update.sh): the SQLite schema version this build writes, baked as a file
# (a LABEL cannot be computed from build output). The updater reads it from the serving and the candidate image and only
# overlaps two backends when both agree. The file ends up at /app/qaap-sqlite-schema-version through /app-out.
RUN node --no-warnings -e "process.stdout.write(String(require('/app/packages/qaap-persistence/lib/node/qaap-sqlite-store').QAAP_SQLITE_SCHEMA_VERSION))" > /app/qaap-sqlite-schema-version \
    && grep -Eq '^[0-9]+$' /app/qaap-sqlite-schema-version

# Everything the runtime needs from this stage except the npm dependency trees (from `deps`),
# the plugins (from `plugins`), and build/test-only files. Non-TS assets inside packages/*/src
# (keyboard layouts, shell integrations, webview/pre) and everything under packages/*/resources
# (including canvas SDK .d.ts files and system skills) are preserved intact.
RUN mkdir /app-out \
    && tar -C /app --anchored --no-wildcards-match-slash \
        --exclude=./node_modules \
        --exclude=./plugins \
        --exclude='./dev-packages/*/node_modules' \
        --exclude='./packages/*/node_modules' \
        --exclude='./examples/*/node_modules' \
        --exclude='./sample-plugins/*/*/node_modules' \
        --exclude=./sample-plugins \
        --exclude=./configs \
        --exclude=./examples/electron \
        --exclude=./examples/browser-only \
        --exclude=./examples/playwright \
        --exclude=./examples/api-samples \
        --exclude=./examples/api-provider-sample \
        --exclude=./examples/api-tests \
        --exclude='./dev-packages/*/test-resources' \
        --exclude='./dev-packages/*/coverage' \
        --exclude='./dev-packages/*/.nyc_output' \
        --exclude='./dev-packages/*/tsconfig.tsbuildinfo' \
        --exclude='./packages/*/test-resources' \
        --exclude='./packages/*/coverage' \
        --exclude='./packages/*/.nyc_output' \
        --exclude='./packages/*/tsconfig.tsbuildinfo' \
        --exclude='./examples/browser/tsconfig.tsbuildinfo' \
        -cf - . \
    | tar -C /app-out -xf - \
    && find /app-out/dev-packages/*/src /app-out/packages/*/src -type f \( -name '*.ts' -o -name '*.tsx' \) -delete \
    && find /app-out/dev-packages/*/lib /app-out/packages/*/lib -type f \( \
        -name '*.d.ts' -o -name '*.d.ts.map' \
        -o -name '*.spec.js' -o -name '*.spec.js.map' \
        -o -name '*.slow-spec.js' -o -name '*.slow-spec.js.map' \
        -o -name '*.ui-spec.js' -o -name '*.ui-spec.js.map' \
    \) -delete

# --- git >= 2.40 --------------------------------------------------------------
# The task pull request and plan fan-out services merge trees with `git merge-tree --write-tree --merge-base`,
# which needs git 2.40. Debian bookworm ships 2.39.5 and bookworm-backports does not carry git, so the runtime
# gets a pinned upstream release built here, on the runtime's own base (same glibc and libcurl), and installed
# in /usr/local, ahead of the distro git on PATH. The source tarball is checked against the sha256 that
# kernel.org publishes in https://www.kernel.org/pub/software/scm/git/sha256sums.asc; bump both together.
# (The code also has a fallback for an older git: qaap-git-tree-merger.ts.)
# NO_RUST: the Rust parts are still optional before git 3.0 and the stage has no cargo. NO_OPENSSL: git then uses
# its own SHA-1 (sha1dc) and SHA-256; OpenSSL would only serve imap-send, and the
# slim base has no libssl headers. HTTPS still goes through libcurl (gnutls).
FROM node:22.23.3-bookworm-slim@sha256:1b3abbc0bf2421c8733f58c6fd7bbb961a960f37e05ed7369eccd1fbb0edcc84 AS git-build
ARG GIT_VERSION=2.56.1
ARG GIT_SHA256=f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential ca-certificates curl xz-utils perl \
        libcurl4-gnutls-dev libexpat1-dev zlib1g-dev \
    && rm -rf /var/lib/apt/lists/* \
    && curl -fsSL -o /tmp/git.tar.xz "https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" \
    && echo "${GIT_SHA256}  /tmp/git.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/git.tar.xz -C /tmp \
    && make -C "/tmp/git-${GIT_VERSION}" -j"$(nproc)" prefix=/usr/local NO_GETTEXT=1 NO_TCLTK=1 NO_PYTHON=1 NO_OPENSSL=1 NO_RUST=1 \
    && make -C "/tmp/git-${GIT_VERSION}" prefix=/usr/local NO_GETTEXT=1 NO_TCLTK=1 NO_PYTHON=1 NO_OPENSSL=1 NO_RUST=1 DESTDIR=/opt/git-install install \
    && echo "${GIT_VERSION}" > /opt/git-install/usr/local/share/qaap-git-version \
    && /opt/git-install/usr/local/bin/git --version

# --- Runtime -----------------------------------------------------------------
# Python 3.12.15 (slim bookworm), multi-arch index digest.
FROM python:3.12.15-slim-bookworm@sha256:54c85f3c47607a77f32adec749d3c81d1348bf25833671f512b26a9b6d778cb3 AS python-runtime

# Node 22.23.3 (slim bookworm), multi-arch index digest of the Debian rebuild published on
# 2026-10-06 under node:22-bookworm-slim (the 22.23.3-bookworm-slim tag still names the older build).
FROM node:22.23.3-bookworm-slim@sha256:1b3abbc0bf2421c8733f58c6fd7bbb961a960f37e05ed7369eccd1fbb0edcc84 AS runtime

# Debian Bookworm's system Python is 3.11, but Qaap's backup restore guard uses
# tarfile.data_filter, which was introduced in Python 3.12. Copy the official
# Python runtime into the Node image so `python3` has the same safety contract
# in the deployed image and in the CI smoke verifier.
COPY --from=python-runtime /usr/local /usr/local

# Connect the GHCR package to this repository and make the image provenance discoverable.
LABEL org.opencontainers.image.source="https://github.com/juancristobalgd1/qaap"
# The backend of this image takes the writer lock (QAAP_WRITER_LOCK_FILE) before opening any store, so it can be started
# next to the serving one and wait: the updater's pre-warmed handoff requires this label on both images.
LABEL org.qaap.writer-lock="1"

# Agent upgrades are explicit release changes. QAIQ_COMMIT below is also read by CI.
ARG QAIQ_REPO=https://github.com/juancristobalgd1/qaiq.git
ARG CODEX_CLI_VERSION=0.177.4
ARG CLAUDE_CODE_VERSION=2.1.358
ARG COPILOT_CLI_VERSION=1.0.91
ARG ANTIGRAVITY_CLI_VERSION=0.1.1
ARG GEMINI_CLI_VERSION=0.62.0
ARG OPENCODE_CLI_VERSION=1.18.28
ARG PI_CLI_VERSION=1.4.0
# Google's Antigravity CLI (`agy`) is the supported Antigravity client: Google retired Gemini CLI's "Login with
# Google" for personal accounts on 18 Jun 2026. It is a pinned release binary, not an npm package. Version, url and
# sha512 are copied from Google's update manifests (antigravity-cli-auto-updater .../manifests/linux_amd64.json and
# linux_arm64.json); bump all five together.
ARG AGY_CLI_VERSION=1.5.9
ARG AGY_CLI_URL_AMD64=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.9-4515810895593472/linux-x64/cli_linux_x64.tar.gz
ARG AGY_CLI_SHA512_AMD64=d01eb13ba7750eed18907f1ae8860864371e0ad9064415e8d033d22b4bd7b9b4e4c7f962058520b452d67db1c33163d9a889d55a7dffa159596ec6cd91a87b79
ARG AGY_CLI_URL_ARM64=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.9-4515810895593472/linux-arm/cli_linux_arm64.tar.gz
ARG AGY_CLI_SHA512_ARM64=16c632a09b81f598f7652bc11180861f9d2ee4408ffa161dadc83b2010de7a9cd055e97b4b46cd01903e35c0e8bf21d8262462ba7c5f168cc6dada9ac3d522c0

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    curl \
    docker.io \
    python3 \
    build-essential \
    # Native npm modules in tenant projects run node-gyp, whose binding.gyp files shell out to
    # pkg-config; libx11/libxkbfile headers are what Qaap's own monorepo (native-keymap) needs, so a
    # user can install and build Qaap inside Qaap. Headers only: the compiler is already here.
    pkg-config \
    libx11-dev \
    libxkbfile-dev \
    acl \
    util-linux \
    ripgrep \
    # Git pages log/diff/show through `less`; without it the terminal prints "cannot run less" (QA 13 Dec).
    less \
    # Pi (pi-coding-agent) finds `fd` only as `fd` or `fdfind` on PATH; otherwise it downloads fd from GitHub on first start.
    fd-find \
    # Headless Chromium for server-side visual evidence (QaapHeadlessVisualCaptureService).
    chromium \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable \
    && corepack prepare pnpm@10 --activate \
    && corepack prepare yarn@stable --activate \
    && npm install -g \
        @openai/codex@"${CODEX_CLI_VERSION}" \
        @anthropic-ai/claude-code@"${CLAUDE_CODE_VERSION}" \
        @github/copilot@"${COPILOT_CLI_VERSION}" \
        @sanchaymittal/antigravity-cli@"${ANTIGRAVITY_CLI_VERSION}" \
        @google/gemini-cli@"${GEMINI_CLI_VERSION}" \
        opencode-ai@"${OPENCODE_CLI_VERSION}" \
        @earendil-works/pi-coding-agent@"${PI_CLI_VERSION}" \
    && npm install -g bun \
    && codex --version \
    && claude --version \
    && copilot --version \
    && opencode --version \
    && pi --version \
    && ln -sf "$(command -v ag)" /usr/local/bin/antigravity \
    && antigravity --version \
    && gemini --version \
    && python3 -c "import tarfile; assert hasattr(tarfile, 'data_filter')"
RUN setpriv --version >/dev/null && setfacl --version >/dev/null

# git from the git-build stage shadows the distro's 2.39 (/usr/bin/git stays for its package dependencies). Fail the
# build if it is not the one on PATH or lacks `merge-tree --merge-base`: a worker that cannot build the task branch
# must never reach a VPS (the task pull request would silently never open).
COPY --from=git-build /opt/git-install/ /
RUN test "$(command -v git)" = /usr/local/bin/git \
    && test "$(git --version)" = "git version $(cat /usr/local/share/qaap-git-version)" \
    && { git merge-tree -h 2>&1 || true; } | grep -q 'merge-base'

# Fetch and verify the reviewed commit itself, rather than using its SHA only as a cache key.
ARG CACHE_BUST=unpinned
ARG QAIQ_COMMIT=2d62dc34938495010c87b34ce03f47931ab147ab
RUN test -n "${QAIQ_COMMIT}" \
    && echo "${QAIQ_COMMIT}" | grep -Eq '^[0-9a-f]{40}$' \
    && git init /opt/qaiq \
    && cd /opt/qaiq \
    && git remote add origin "${QAIQ_REPO}" \
    && git fetch --depth 1 origin "${QAIQ_COMMIT}" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "${QAIQ_COMMIT}" \
    && bun install --frozen-lockfile && bun run build \
    && ln -sf /opt/qaiq/bin/qaiq /usr/local/bin/qaiq \
    && ln -sf /opt/qaiq/bin/openclaude /usr/local/bin/openclaude \
    && qaiq --version \
    && openclaude --version

ENV PATH="/root/.local/bin:${PATH}"

# Antigravity CLI `agy`. The tarball holds one binary named `antigravity`; it is installed under /opt so it does
# not collide with the community `antigravity` alias above, and exposed on PATH as `agy`. Checksum before extract.
ARG TARGETARCH
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "$arch" in amd64) url="${AGY_CLI_URL_AMD64}"; sha="${AGY_CLI_SHA512_AMD64}" ;; arm64) url="${AGY_CLI_URL_ARM64}"; sha="${AGY_CLI_SHA512_ARM64}" ;; *) echo "Unsupported agy arch: $arch" >&2; exit 1 ;; esac \
    && curl -fsSL -o /tmp/agy.tar.gz "${url}" \
    && echo "${sha}  /tmp/agy.tar.gz" | sha512sum -c - \
    && mkdir -p /opt/antigravity-cli \
    && tar -xzf /tmp/agy.tar.gz -C /opt/antigravity-cli antigravity \
    && ln -sf /opt/antigravity-cli/antigravity /usr/local/bin/agy \
    && rm /tmp/agy.tar.gz \
    && agy --version
# The backend's CLI update check compares the installed agy with this (qaap-agent-cli-update-service.ts).
ENV AGY_CLI_VERSION=${AGY_CLI_VERSION}

# These executables are runtime dependencies of Jobs / Background tasks. Keep the image build
# fail-fast: a worker based on a partially built image must never reach a VPS and silently accept
# tasks without a coding harness.
RUN for harness in qaiq openclaude codex claude opencode antigravity agy; do \
        command -v "$harness" >/dev/null 2>&1 \
            || { echo "Required Qaap harness is missing: $harness" >&2; exit 1; }; \
    done

# `gh` for projects. It carries no credential: agents never receive the user's GitHub token (see
# doc/qaap-github-token-boundary.md); a user who wants `gh` in a terminal signs it in themselves.
ARG GH_CLI_VERSION=2.102.0
ARG GH_CLI_SHA256_AMD64=bb766f710eef8ede859c18578c72c327597cd4c8a85b06001b1f3843c6019386
ARG GH_CLI_SHA256_ARM64=7862c86c72f43df3a2d93ddde6f473285b4e2af61b494849846827e513ef6484
ARG TARGETARCH
RUN arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "$arch" in amd64) sha="${GH_CLI_SHA256_AMD64}" ;; arm64) sha="${GH_CLI_SHA256_ARM64}" ;; *) echo "Unsupported gh arch: $arch" >&2; exit 1 ;; esac \
    && curl -fsSL -o /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_CLI_VERSION}/gh_${GH_CLI_VERSION}_linux_${arch}.tar.gz" \
    && echo "${sha}  /tmp/gh.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/gh.tar.gz -C /usr/local --strip-components=1 "gh_${GH_CLI_VERSION}_linux_${arch}/bin/gh" \
    && rm /tmp/gh.tar.gz \
    && gh --version

WORKDIR /app/examples/browser

# Three layers, most stable first: npm dependencies (dev tooling pruned), plugins, then this commit's build.
COPY --from=runtime-deps /app /app
COPY --from=plugins /plugin-manifest/plugins /app/plugins
COPY --from=build /app-out /app

# Bundled slash skills (global for every tenant, read-only at runtime). User-specific skills live
# under /home/theia/.qaap/users/{login}/skills on the qaap-auth-data volume.
COPY packages/qaap-product/resources/qaap-system-skills /opt/qaap/system-skills

# `git` of the plugin host in a per-tenant backend (QaapTenantPluginHostEnvironment puts this directory first on its
# PATH): runs the real git as the agent uid, so repository config the agent wrote never runs as the backend. Root-owned
# and read-only for everyone else; the backend refuses a wrapper that is not.
COPY packages/qaap-product/resources/qaap-plugin-host-git.sh /opt/qaap/plugin-host-bin/git
RUN chown -R root:root /opt/qaap/plugin-host-bin \
    && chmod 0755 /opt/qaap/plugin-host-bin /opt/qaap/plugin-host-bin/git \
    && test "$(stat -c '%u %a' /opt/qaap/plugin-host-bin/git)" = '0 755' \
    && { QAAP_AGENT_UID= /opt/qaap/plugin-host-bin/git --version 2>&1 || true; } | grep -q 'refusing to run git as the tenant backend'

# Stable PATH entries for the sealed agent CLIs. The backend also prepends a per-task wrapper dir to
# the agent's PATH, but login shells (Debian /etc/profile hard-sets PATH) drop it, and agents then
# report "qaaq-git: command not found". The credentials still arrive through QAAP_GIT_* /
# QAAP_PREVIEW_* / QAAP_BG_* env vars, which login shells keep.
RUN printf '#!/bin/sh\nexec node /app/packages/qaap-cloud-workspace/resources/qaaq-git.mjs "$@"\n' > /usr/local/bin/qaaq-git \
    && printf '#!/bin/sh\nexec node /app/packages/qaap-cloud-workspace/resources/qaaq-preview.mjs "$@"\n' > /usr/local/bin/qaaq-preview \
    && printf '#!/bin/sh\nexec node /app/packages/qaap-cloud-workspace/resources/qaaq-bg.mjs "$@"\n' > /usr/local/bin/qaaq-bg \
    && chmod 0755 /usr/local/bin/qaaq-git /usr/local/bin/qaaq-preview /usr/local/bin/qaaq-bg \
    && test -f /app/packages/qaap-cloud-workspace/resources/qaaq-git.mjs \
    && test -f /app/packages/qaap-cloud-workspace/resources/qaaq-preview.mjs \
    && test -f /app/packages/qaap-cloud-workspace/resources/qaaq-bg.mjs

# --- Agent privilege-drop (on by default via QAAP_AGENT_UID below) -------------
# The backend intentionally runs as non-root. In hosted Docker mode, tenant worker containers are
# the execution boundary and start the agent as their configured non-root uid. The image still
# provisions qaap-agent (uid 1001) for local compatibility; hosted startup refuses the host
# fallback and refuses a root agent — see evaluateAgentIsolationPolicy.
RUN groupadd --gid 1001 qaap-agent \
    && useradd --uid 1001 --gid 1001 --create-home --home-dir /home/qaap-agent --shell /usr/sbin/nologin qaap-agent \
    && chmod 700 /root \
    && chmod a+rX /opt/qaiq \
    && mkdir -p /workspace \
    && chown -R 1001:1001 /workspace /home/qaap-agent \
    # uid-per-user mode (QAAP_AGENT_UID_PER_USER=1): each tenant gets a private agent HOME under here.
    # 0711 root-owned lets a tenant uid enter its own 0700 subdir by name but not list sibling logins;
    # the privileged host-fallback backend creates the per-tenant subdirs at spawn. No-op in worker
    # container mode, where the container boundary provides the primary isolation.
    && mkdir -p /home/qaap-tenants \
    && chmod 0711 /home/qaap-tenants \
    && mkdir -p /tmp/qaap-worktrees /tmp/qaap-parallel \
    && chmod 0711 /tmp/qaap-worktrees /tmp/qaap-parallel \
    # The legacy host-fallback backend may run git (status/stage/discard/commit/diff) on per-user
    # repos that the agent owns after chown-on-spawn. Without this, git aborts with "detected dubious
    # ownership", breaking the composer Accept/Discard/Commit and the diff review. Worker mode routes
    # tenant git through docker exec instead.
    && git config --system --add safe.directory '*' \
    # Belt-and-suspenders identity so a tenant uid (even before its /etc/passwd record is written) can
    # `git commit` without "unable to look up current user in the passwd file". The backend writes a
    # real passwd record per tenant at spawn; this is the fallback.
    && git config --system user.name 'Qaap Agent' \
    && git config --system user.email 'agent@qaap.local' \
    # No GitHub credential in a terminal or an agent, by design: this helper returns none and only explains where to push.
    && git config --system credential.helper '!f() { [ "$1" = get ] && echo "qaap: this terminal has no GitHub credentials, by design (your token never leaves the Qaaq backend). To push, use \"Push & create PR\" in the Work Hub; agents use qaaq-git push." >&2; return 0; }; f' \
    && (id -u node >/dev/null 2>&1 && usermod -l theia -d /home/theia -m node || useradd -u 1000 -m -s /bin/bash theia) \
    && (getent group node >/dev/null 2>&1 && groupmod -n theia node || true) \
    && mkdir -p /home/theia/.theia /home/theia/.qaap \
    && chown -R 1000:1000 /home/theia /workspace 2>/dev/null || true \
    # Files copied into the runtime image already have the standard 0644/0755
    # permissions needed by the non-root Theia user. Avoid recursively touching
    # the dependency trees here: on large deployments that turns image export
    # into a multi-minute metadata-only operation.
    && chmod a+rX /opt/qaiq /app

ARG QAAP_IDE_PORT=4873
# Deployed-build identity: the short git SHA the image was built from. Surfaced via
# /qaap/api/auth/config and the Work Hub footer so "which build is serving?" is answerable
# at a glance; the deploy pipeline asserts it matches the pushed commit post-deploy.
ARG QAAP_BUILD_SHA=dev
ENV NODE_ENV=production \
    HOME=/home/theia \
    USER=theia \
    LOGNAME=theia \
    HOST=0.0.0.0 \
    PORT=${QAAP_IDE_PORT} \
    SHELL=/bin/bash \
    THEIA_SHELL=/bin/bash \
    QAAP_SYSTEM_SKILLS_DIR=/opt/qaap/system-skills \
    THEIA_PLUGINS_DIR=/app/plugins \
    QAAP_AGENT_HOME=/home/qaap-agent \
    QAAP_AGENT_UID=1001 \
    QAAP_AGENT_GID=1001 \
    QAAP_HEADLESS_CHROMIUM=/usr/bin/chromium \
    QAAP_BUILD_SHA=${QAAP_BUILD_SHA}

EXPOSE ${QAAP_IDE_PORT}

# The probe exits on its own after 4 s: Docker's --timeout does not always kill a hung exec (rootless
# daemon, paused upstream), and every leftover node process held threads against the PidsLimit.
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD node -e "const p=process.env.PORT||4873;require('http').get('http://127.0.0.1:'+p+'/qaap/api/health',r=>{r.resume();process.exit(r.statusCode===200?0:1)}).on('error',()=>process.exit(1)).setTimeout(4000,()=>process.exit(1))"

USER theia

# the bundled lib/backend/main.js breaks node-pty terminals and SCM in tenant backends (staging, Dec 13); see doc/qaap-bundled-backend.md
CMD ["sh", "-c", "exec node src-gen/backend/main.js \
    --hostname=${HOST} \
    --port=${PORT} \
    --no-cluster \
    --plugins=local-dir:${THEIA_PLUGINS_DIR} \
    --ovsx-router-config=/app/examples/ovsx-router-config.json"]
