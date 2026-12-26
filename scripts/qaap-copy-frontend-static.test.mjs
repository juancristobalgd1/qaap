// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'examples', 'browser', 'scripts', 'copy-frontend-static.mjs');

test('copy-frontend-static skips pre-compression in dev by default, bounds gzip pool, and preserves chunk graph guard', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    assert.ok(src.includes('verifyFrontendChunkGraph();'), 'must preserve chunk graph verification');
    assert.ok(!src.includes('Promise.allSettled(gzipTargets.map(gzipFile))'), 'gzip must not use unbounded Promise.allSettled');
    assert.ok(src.includes('runPool(gzipTargets, gzipFile, COMPRESS_CONCURRENCY)'), 'gzip must use bounded runPool');
    assert.ok(src.includes('const SHOULD_COMPRESS = PRODUCTION || FORCE_DEV_COMPRESS;'), 'dev mode must skip compression unless opted in');
    assert.ok(src.includes("file.endsWith('.gz') || file.endsWith('.br')"), 'dev mode must clean stale compressed companions');
});
