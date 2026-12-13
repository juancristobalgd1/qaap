#!/usr/bin/env bash
# Keep the pinned Git source download resilient to a transient kernel.org edge failure.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DOCKERFILE="$ROOT/Dockerfile"

python3 - "$DOCKERFILE" <<'PY'
from pathlib import Path
import sys

dockerfile = Path(sys.argv[1]).read_text()
start = dockerfile.index('FROM node:22.23.3-bookworm-slim', dockerfile.index('# --- git >= 2.40'))
end = dockerfile.index('# --- Runtime', start)
stage = dockerfile[start:end]
assert stage.count('--retry 5 --retry-all-errors') == 2, 'both source mirrors must retry transient failures'
assert 'https://mirrors.edge.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz' in stage
assert 'https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz' in stage
assert 'echo "${GIT_SHA256}  /tmp/git.tar.xz" | sha256sum -c -' in stage, 'fallback download must retain digest verification'
print('ok - pinned Git source has retrying mirrors and mandatory checksum verification')
PY
