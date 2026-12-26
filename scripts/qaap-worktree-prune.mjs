#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Audits git worktrees for regenerable disk bloat (`node_modules`, `coverage`, `.nyc_output`,
 * build outputs) and optionally strips regenerable artifacts from stale, clean, inactive worktrees
 * to prevent ENOSPC / SQLITE_FULL crashes during parallel agent sessions.
 *
 * Safety invariants:
 *   - Dry-run by default (never deletes anything unless `--clean-deps` is explicitly passed).
 *   - Never touches the main checkout or the current working directory.
 *   - Never touches locked worktrees, dirty worktrees (unless `--include-dirty` is passed, which
 *     still only deletes gitignored `node_modules`/`.nyc_output`/`coverage`, never tracked files),
 *     or worktrees younger than `--min-age-days` (default 3).
 *   - Skips any worktree referenced by a live process's command line or used as its working directory.
 *     `--clean-deps` refuses to run when the live processes cannot be inspected.
 *
 * Usage:
 *   node scripts/qaap-worktree-prune.mjs [--clean-deps] [--min-age-days <N>] [--only-under <dir>] [--json]
 */
'use strict';

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REGENERABLE_SUBPATHS = [
    'node_modules',
    '.nyc_output',
    'coverage',
    path.join('examples', 'browser', 'lib'),
    path.join('examples', 'electron', 'lib'),
];

export function parsePorcelainWorktrees(output) {
    const entries = [];
    let current;
    for (const rawLine of output.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
            if (current?.path) {
                entries.push(current);
            }
            current = undefined;
            continue;
        }
        if (line.startsWith('worktree ')) {
            if (current?.path) {
                entries.push(current);
            }
            current = { path: path.resolve(line.slice('worktree '.length).trim()), locked: false, prunable: false, branch: undefined };
        } else if (current) {
            if (line.startsWith('branch ')) {
                current.branch = line.slice('branch '.length).trim();
            } else if (line === 'locked' || line.startsWith('locked ')) {
                current.locked = true;
            } else if (line === 'prunable' || line.startsWith('prunable ')) {
                current.prunable = true;
            }
        }
    }
    if (current?.path) {
        entries.push(current);
    }
    return entries;
}

export function getDirectorySizeBytes(dirPath) {
    if (!fs.existsSync(dirPath)) {
        return 0;
    }
    try {
        const st = fs.lstatSync(dirPath);
        if (st.isSymbolicLink()) {
            return 0;
        }
        if (!st.isDirectory()) {
            return st.size;
        }
        if (process.platform === 'darwin' || process.platform === 'linux') {
            const out = execFileSync('du', ['-sk', dirPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
            const kb = Number.parseInt(out.trim().split(/\s+/)[0], 10);
            if (Number.isFinite(kb)) {
                return kb * 1024;
            }
        }
    } catch {
        // Fall through to JS walk.
    }
    let total = 0;
    const stack = [dirPath];
    while (stack.length > 0) {
        const cur = stack.pop();
        let items;
        try {
            items = fs.readdirSync(cur, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const item of items) {
            const full = path.join(cur, item.name);
            try {
                if (item.isSymbolicLink()) {
                    continue;
                }
                if (item.isDirectory()) {
                    stack.push(full);
                } else {
                    total += fs.statSync(full).size;
                }
            } catch {
                // Skip unreadable entries.
            }
        }
    }
    return total;
}

export function getWorktreeAgeDays(wtPath, nowMs = Date.now()) {
    try {
        const st = fs.statSync(wtPath);
        let latestMs = st.mtimeMs;
        const gitFile = path.join(wtPath, '.git');
        if (fs.existsSync(gitFile)) {
            latestMs = Math.max(latestMs, fs.statSync(gitFile).mtimeMs);
        }
        return Math.max(0, (nowMs - latestMs) / (1000 * 60 * 60 * 24));
    } catch {
        return 0;
    }
}

export function isWorktreeDirty(wtPath) {
    try {
        const out = execFileSync('git', ['-c', 'core.fsmonitor=false', 'status', '--porcelain'], {
            cwd: wtPath,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 10_000,
        });
        return out.trim().length > 0;
    } catch {
        return true;
    }
}

/** Command lines of live processes, or undefined when they cannot be read. */
export function listActiveProcessText() {
    try {
        return execFileSync('ps', ['-ax', '-o', 'args='], {
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 5_000,
        });
    } catch {
        return undefined;
    }
}

/** Working directories of live processes, or undefined when they cannot be read. */
export function listActiveProcessCwds() {
    if (process.platform === 'linux') {
        try {
            return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(pid => {
                try {
                    return [fs.readlinkSync(`/proc/${pid}/cwd`)];
                } catch {
                    return []; // Exited, or owned by another user.
                }
            });
        } catch {
            return undefined;
        }
    }
    // lsof exits 1 when it cannot inspect some process, and still prints the others.
    const result = spawnSync('lsof', ['-w', '-n', '-P', '-d', 'cwd', '-Fn'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 });
    const cwds = (result.stdout ?? '').split('\n').filter(line => line.startsWith('n/')).map(line => line.slice(1));
    // This process has a working directory, so an empty or cut listing means that lsof failed.
    return result.error || cwds.length === 0 ? undefined : cwds;
}

function realPath(target) {
    try {
        return fs.realpathSync(target);
    } catch {
        return target;
    }
}

export function evaluateWorktreeEligibility(entry, context) {
    const reasons = [];
    const resolved = path.resolve(entry.path);
    if (resolved === context.mainRoot) {
        reasons.push('main-checkout');
    }
    if (resolved === context.currentRoot) {
        reasons.push('current-checkout');
    }
    if (context.onlyUnder && !resolved.startsWith(context.onlyUnder + path.sep) && resolved !== context.onlyUnder) {
        reasons.push('outside-filter');
    }
    if (entry.locked) {
        reasons.push('locked');
    }
    if (!fs.existsSync(resolved)) {
        reasons.push('missing-on-disk');
    }
    const real = realPath(resolved);
    const isInside = dir => [resolved, real].some(root => dir === root || dir.startsWith(root + path.sep));
    if (context.activeProcessText?.includes(resolved) || context.activeProcessText?.includes(real) || context.activeCwds?.some(isInside)) {
        reasons.push('active-process');
    }
    if (entry.ageDays < context.minAgeDays) {
        reasons.push(`recent(${entry.ageDays.toFixed(1)}d<${context.minAgeDays}d)`);
    }
    if (entry.dirty && !context.includeDirty) {
        reasons.push('dirty');
    }
    if (entry.regenerableBytes === 0) {
        reasons.push('no-regenerable-artifacts');
    }
    return {
        eligible: reasons.length === 0,
        reasons,
    };
}

export function parseArgs(argv) {
    const opts = {
        cleanDeps: false,
        includeDirty: false,
        minAgeDays: 3,
        onlyUnder: undefined,
        json: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--clean-deps') {
            opts.cleanDeps = true;
        } else if (arg === '--include-dirty') {
            opts.includeDirty = true;
        } else if (arg === '--min-age-days' && argv[i + 1]) {
            opts.minAgeDays = Number.parseFloat(argv[++i]);
        } else if (arg === '--only-under' && argv[i + 1]) {
            opts.onlyUnder = path.resolve(argv[++i]);
        } else if (arg === '--json') {
            opts.json = true;
        } else if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }
    if (!Number.isFinite(opts.minAgeDays) || opts.minAgeDays < 0) {
        throw new Error(`Invalid --min-age-days: ${opts.minAgeDays}`);
    }
    return opts;
}

function formatBytes(bytes) {
    if (bytes >= 1024 ** 3) {
        return `${(bytes / (1024 ** 3)).toFixed(2)} GiB`;
    }
    if (bytes >= 1024 ** 2) {
        return `${(bytes / (1024 ** 2)).toFixed(0)} MiB`;
    }
    return `${(bytes / 1024).toFixed(0)} KiB`;
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        console.log([
            'Usage: node scripts/qaap-worktree-prune.mjs [options]',
            '',
            'Audits git worktrees for regenerable disk usage (dry-run by default).',
            'Options:',
            '  --clean-deps        Remove regenerable node_modules/coverage/example libs from eligible stale worktrees',
            '  --include-dirty     Allow stripping gitignored node_modules even when tracked files are modified',
            '  --min-age-days <N>  Minimum worktree age in days to be eligible (default: 3)',
            '  --only-under <dir>  Restrict cleanup to worktrees inside <dir> (e.g. .claude/worktrees)',
            '  --json              Emit machine-readable JSON report',
        ].join('\n'));
        return;
    }

    const cwd = process.cwd();
    const commonDir = execFileSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
        cwd,
        encoding: 'utf8',
    }).trim();
    const mainRoot = path.resolve(path.dirname(commonDir));
    const currentRoot = path.resolve(execFileSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], {
        cwd,
        encoding: 'utf8',
    }).trim());
    const porcelain = execFileSync('git', ['-c', 'core.fsmonitor=false', 'worktree', 'list', '--porcelain'], {
        cwd: mainRoot,
        encoding: 'utf8',
    });
    const activeProcessText = listActiveProcessText();
    const activeCwds = listActiveProcessCwds();
    if (opts.cleanDeps && (activeProcessText === undefined || activeCwds === undefined)) {
        console.error('[qaap-worktree-prune] Cannot list the live processes, so nothing is deleted.');
        process.exit(1);
    }
    const entries = parsePorcelainWorktrees(porcelain);

    const report = [];
    let totalRegenerable = 0;
    let eligibleBytes = 0;
    let reclaimedBytes = 0;

    for (const entry of entries) {
        const targets = [];
        let regenerableBytes = 0;
        if (fs.existsSync(entry.path)) {
            for (const sub of REGENERABLE_SUBPATHS) {
                const full = path.join(entry.path, sub);
                if (fs.existsSync(full) && !fs.lstatSync(full).isSymbolicLink()) {
                    const size = getDirectorySizeBytes(full);
                    if (size > 0) {
                        targets.push({ sub, full, size });
                        regenerableBytes += size;
                    }
                }
            }
        }
        const enriched = {
            ...entry,
            ageDays: getWorktreeAgeDays(entry.path),
            dirty: fs.existsSync(entry.path) ? isWorktreeDirty(entry.path) : false,
            regenerableBytes,
            targets,
        };
        const decision = evaluateWorktreeEligibility(enriched, {
            mainRoot,
            currentRoot,
            onlyUnder: opts.onlyUnder,
            minAgeDays: opts.minAgeDays,
            includeDirty: opts.includeDirty,
            activeProcessText,
            activeCwds,
        });
        totalRegenerable += regenerableBytes;
        if (decision.eligible) {
            eligibleBytes += regenerableBytes;
            if (opts.cleanDeps) {
                for (const target of targets) {
                    fs.rmSync(target.full, { recursive: true, force: true });
                    reclaimedBytes += target.size;
                }
            }
        }
        report.push({
            path: entry.path,
            branch: entry.branch,
            ageDays: Number(enriched.ageDays.toFixed(1)),
            dirty: enriched.dirty,
            locked: entry.locked,
            regenerableBytes,
            eligible: decision.eligible,
            reasons: decision.reasons,
            cleaned: Boolean(opts.cleanDeps && decision.eligible),
        });
    }

    if (opts.json) {
        console.log(JSON.stringify({
            dryRun: !opts.cleanDeps,
            worktreeCount: report.length,
            totalRegenerableBytes: totalRegenerable,
            eligibleBytes,
            reclaimedBytes,
            worktrees: report,
        }, undefined, 2));
        return;
    }

    console.log(`[qaap-worktree-prune] Found ${report.length} worktree(s). Total regenerable artifacts: ${formatBytes(totalRegenerable)}.`);
    for (const item of report.filter(r => r.regenerableBytes > 0).sort((a, b) => b.regenerableBytes - a.regenerableBytes)) {
        const tag = item.cleaned ? 'CLEANED' : item.eligible ? 'ELIGIBLE' : `KEEP(${item.reasons.join(',')})`;
        console.log(`  ${formatBytes(item.regenerableBytes).padStart(10)}  ${tag.padEnd(28)}  ${item.path}`);
    }
    if (opts.cleanDeps) {
        console.log(`[qaap-worktree-prune] Reclaimed ~${formatBytes(reclaimedBytes)} from stale worktrees.`);
    } else {
        console.log(`[qaap-worktree-prune] Dry run: ~${formatBytes(eligibleBytes)} eligible to reclaim. Re-run with --clean-deps to strip.`);
    }
}

const isEntrypoint = Boolean(
    process.argv[1]
    && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
