// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    evaluateWorktreeEligibility,
    listActiveProcessCwds,
    parseArgs,
    parsePorcelainWorktrees,
} from './qaap-worktree-prune.mjs';

test('parsePorcelainWorktrees parses branches, locked, and prunable entries', () => {
    const sample = [
        'worktree /repo',
        'HEAD 1111111',
        'branch refs/heads/master',
        '',
        'worktree /repo/.claude/worktrees/a',
        'HEAD 2222222',
        'detached',
        'locked reason here',
        '',
        'worktree /repo/.claude/worktrees/b',
        'HEAD 3333333',
        'branch refs/heads/feat/x',
        'prunable gitdir file points to non-existent location',
    ].join('\n');
    const parsed = parsePorcelainWorktrees(sample);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].branch, 'refs/heads/master');
    assert.equal(parsed[0].locked, false);
    assert.equal(parsed[1].locked, true);
    assert.equal(parsed[2].prunable, true);
});

test('evaluateWorktreeEligibility protects main, current, locked, active, dirty, and recent worktrees', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-prune-test-'));
    try {
        const baseCtx = {
            mainRoot: '/main',
            currentRoot: '/current',
            onlyUnder: undefined,
            minAgeDays: 3,
            includeDirty: false,
            activeProcessText: '',
        };

        // Clean stale worktree is eligible.
        const ok = evaluateWorktreeEligibility({
            path: tmpDir,
            locked: false,
            ageDays: 5,
            dirty: false,
            regenerableBytes: 1024 * 1024,
        }, baseCtx);
        assert.equal(ok.eligible, true);
        assert.deepEqual(ok.reasons, []);

        // Locked worktree is protected.
        const locked = evaluateWorktreeEligibility({
            path: tmpDir,
            locked: true,
            ageDays: 10,
            dirty: false,
            regenerableBytes: 1024,
        }, baseCtx);
        assert.equal(locked.eligible, false);
        assert.ok(locked.reasons.includes('locked'));

        // Active process reference protects worktree.
        const active = evaluateWorktreeEligibility({
            path: tmpDir,
            locked: false,
            ageDays: 10,
            dirty: false,
            regenerableBytes: 1024,
        }, { ...baseCtx, activeProcessText: `node ${tmpDir}/scripts/test.js` });
        assert.equal(active.eligible, false);
        assert.ok(active.reasons.includes('active-process'));

        // Dirty worktree is protected unless --include-dirty is set.
        const dirty = evaluateWorktreeEligibility({
            path: tmpDir,
            locked: false,
            ageDays: 10,
            dirty: true,
            regenerableBytes: 1024,
        }, baseCtx);
        assert.equal(dirty.eligible, false);
        assert.ok(dirty.reasons.includes('dirty'));

        const dirtyAllowed = evaluateWorktreeEligibility({
            path: tmpDir,
            locked: false,
            ageDays: 10,
            dirty: true,
            regenerableBytes: 1024,
        }, { ...baseCtx, includeDirty: true });
        assert.equal(dirtyAllowed.eligible, true);

        // Recent worktree is protected.
        const recent = evaluateWorktreeEligibility({
            path: tmpDir,
            locked: false,
            ageDays: 0.5,
            dirty: false,
            regenerableBytes: 1024,
        }, baseCtx);
        assert.equal(recent.eligible, false);
        assert.ok(recent.reasons.some(r => r.startsWith('recent(')));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('a live process started with a relative command protects its working directory', { skip: process.platform === 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wt-prune-cwd-'));
    fs.writeFileSync(path.join(dir, 'server.js'), 'console.log("ready"); setInterval(() => {}, 1000);');
    const child = spawn(process.execPath, ['server.js'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    try {
        await once(child.stdout, 'data');
        const result = evaluateWorktreeEligibility({ path: dir, locked: false, ageDays: 10, dirty: false, regenerableBytes: 1 }, {
            mainRoot: '/main', currentRoot: '/current', minAgeDays: 3, includeDirty: false, activeProcessText: '', activeCwds: listActiveProcessCwds(),
        });
        assert.deepEqual(result.reasons, ['active-process']);
    } finally {
        child.kill();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('parseArgs validates flags', () => {
    const opts = parseArgs(['--clean-deps', '--min-age-days', '7', '--json']);
    assert.equal(opts.cleanDeps, true);
    assert.equal(opts.minAgeDays, 7);
    assert.equal(opts.json, true);
    assert.throws(() => parseArgs(['--min-age-days', '-1']), /Invalid --min-age-days/);
});
