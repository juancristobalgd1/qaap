#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Fast, near-zero-disk worktree bootstrapper for parallel local agents.
 *
 * Problem:
 *   Each fresh git worktree needs `node_modules` (~1.4-2.0 GiB) plus compiled `lib/` and
 *   `tsconfig.tsbuildinfo` for ~75+ untouched upstream Theia packages. Running `npm ci` in
 *   parallel across agent worktrees exhausts disk (ENOSPC / SQLITE_FULL) and burns minutes of CPU
 *   and RAM; compiling untouched upstream packages from scratch burns 2-15 minutes per worktree.
 *
 * Solution:
 *   1. Locate a donor checkout (the main repository or another worktree via `--from`) whose
 *      `package-lock.json` SHA-256 matches this worktree's `package-lock.json`.
 *   2. Clone `node_modules` with Copy-on-Write (`cp -cR` on macOS APFS, `cp --reflink=always -a`
 *      on Linux btrfs/xfs) — ~0 extra disk blocks, ~10-20s, full write isolation, and relative
 *      `node_modules/@theia/*` workspace symlinks automatically resolve to THIS worktree's
 *      `packages/*`.
 *   3. Seed precompiled `lib/`, `tsconfig.tsbuildinfo`, and `packages/core/lib/browser/catalog.json`
 *      via CoW for every workspace package whose Git tree SHA and transitive `tsconfig.json`
 *      references match the donor, and bump clean `.tsbuildinfo` mtimes so the first `tsc -b`
 *      takes seconds instead of minutes.
 *   4. Fall back to `scripts/qaap-npm-ci-retry.sh` only when `--fallback-npm-ci` is set and free
 *      disk space exceeds `--min-free-mb` (default 6144 MB).
 *
 * Usage:
 *   node scripts/qaap-worktree-setup.mjs [--from <donor-dir>] [--skip-ts-seed] [--fallback-npm-ci] [--min-free-mb <N>] [--dry-run]
 */
'use strict';

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverTsPackages, readTsReferences } from './qaap-ts-cache-sync.mjs';

const DEFAULT_MIN_FREE_MB = 6144;
const GLOBAL_TS_INPUTS = [
    'package-lock.json',
    'lerna.json',
    'configs',
    'scripts/compile-references.js',
];

export function sha256File(filePath) {
    if (!fs.existsSync(filePath)) {
        return undefined;
    }
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

export function gitRevParse(cwd, spec) {
    try {
        return execFileSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--verify', spec], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
    } catch {
        return undefined;
    }
}

export function resolveMainRepoRoot(worktreeRoot) {
    try {
        const commonDir = execFileSync('git', ['-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
            cwd: worktreeRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (commonDir) {
            return path.dirname(commonDir);
        }
    } catch {
        // Fall through.
    }
    return undefined;
}

export function listWorktreeRoots(repoRoot) {
    try {
        const out = execFileSync('git', ['-c', 'core.fsmonitor=false', 'worktree', 'list', '--porcelain'], {
            cwd: repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        const roots = [];
        for (const line of out.split(/\r?\n/)) {
            if (line.startsWith('worktree ')) {
                roots.push(path.resolve(line.slice('worktree '.length).trim()));
            }
        }
        return roots;
    } catch {
        return [];
    }
}

/** Hash of the patches that `postinstall` applies to `node_modules`. */
function hashDependencyPatches(repoRoot) {
    const dir = path.join(repoRoot, 'dev-packages', 'cli', 'patches');
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith('.patch')).sort() : [];
    return names.map(name => `${name}:${sha256File(path.join(dir, name))}`).join('\n');
}

/** Find a donor checkout whose `node_modules` is a real directory and whose lockfile and dependency patches match. */
export function findMatchingDonor(targetRoot, explicitDonor) {
    const resolvedTarget = path.resolve(targetRoot);
    const targetLockHash = sha256File(path.join(resolvedTarget, 'package-lock.json'));
    if (!targetLockHash) {
        return { donor: undefined, reason: 'missing-target-lockfile' };
    }

    const targetPatches = hashDependencyPatches(resolvedTarget);
    const candidates = [];
    if (explicitDonor) {
        candidates.push(path.resolve(explicitDonor));
    } else {
        const mainRoot = resolveMainRepoRoot(resolvedTarget);
        if (mainRoot) {
            candidates.push(path.resolve(mainRoot));
        }
        for (const wt of listWorktreeRoots(resolvedTarget)) {
            if (!candidates.includes(wt)) {
                candidates.push(wt);
            }
        }
    }

    for (const candidate of candidates) {
        if (candidate === resolvedTarget) {
            continue;
        }
        const nm = path.join(candidate, 'node_modules');
        try {
            const st = fs.lstatSync(nm);
            if (!st.isDirectory() || st.isSymbolicLink()) {
                continue;
            }
        } catch {
            continue;
        }
        const candidateHash = sha256File(path.join(candidate, 'package-lock.json'));
        if (candidateHash && candidateHash === targetLockHash && hashDependencyPatches(candidate) === targetPatches) {
            return { donor: candidate, reason: 'lockfile-match', lockHash: targetLockHash };
        }
    }
    return { donor: undefined, reason: 'no-matching-lockfile-donor', lockHash: targetLockHash };
}

/** Repo-relative paths with uncommitted changes, untracked files included. */
function listDirtyPaths(repoRoot) {
    const fields = execFileSync('git', ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\0');
    return fields.filter(Boolean).map(field => field.slice(3));
}

/** The file version that `tsc` records: the decoded text without byte order mark or final source map comment. */
export function hashLikeTypeScript(content) {
    const text = content.replace(/^\uFEFF/, '').replace(/^\/\/[@#] source[M]appingURL=[^\r\n]+\r?\n?(?![^])/m, '');
    return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Whether the build info was produced from the inputs and compiler options now in the donor: its own
 * sources and the declarations of its dependencies. A donor that switched branches, or rebuilt only a
 * dependency, has a clean tree but an old `lib/`. `hashes` caches the inputs shared between packages.
 */
export function isBuildInfoCurrent(buildInfoPath, pkgDir, baseConfigPath, hashes = new Map()) {
    try {
        const builtAt = fs.statSync(buildInfoPath).mtimeMs;
        if ([path.join(pkgDir, 'tsconfig.json'), baseConfigPath].some(config => fs.statSync(config).mtimeMs > builtAt)) {
            return false;
        }
        const { fileNames, fileInfos } = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
        const inputs = fileNames.map(name => path.resolve(path.dirname(buildInfoPath), name));
        // A source added since the build is not among its inputs. Declarations emit nothing, and tsc omits unused ones.
        const known = new Set(inputs);
        const sources = fs.readdirSync(path.join(pkgDir, 'src'), { recursive: true }).filter(name => /(?<!\.d)\.tsx?$/.test(name));
        if (sources.some(name => !known.has(path.resolve(pkgDir, 'src', name)))) {
            return false;
        }
        return inputs.every((file, index) => {
            if (!hashes.has(file)) {
                hashes.set(file, hashLikeTypeScript(fs.readFileSync(file, 'utf8')));
            }
            const info = fileInfos[index];
            return hashes.get(file) === (typeof info === 'string' ? info : info.version);
        });
    } catch {
        return false;
    }
}

/**
 * Determine which workspace packages can be safely seeded (lib/ + tsconfig.tsbuildinfo) from
 * `donorRoot` into `targetRoot`: global build inputs must match, and each package's Git tree SHA
 * plus all of its transitive tsconfig references must match identically between donor and target,
 * with no uncommitted changes on either side and a donor build made from those sources.
 */
export function computeSeedableTsPackages(donorRoot, targetRoot) {
    for (const globalPath of GLOBAL_TS_INPUTS) {
        const d = gitRevParse(donorRoot, `HEAD:${globalPath}`);
        const t = gitRevParse(targetRoot, `HEAD:${globalPath}`);
        if (!d || !t || d !== t) {
            return { seedable: [], total: 0, reason: `global-mismatch:${globalPath}` };
        }
    }

    // HEAD trees only describe committed files: exclude anything edited or added in either checkout.
    let dirtyPaths;
    try {
        dirtyPaths = [...listDirtyPaths(donorRoot), ...listDirtyPaths(targetRoot)];
    } catch {
        return { seedable: [], total: 0, reason: 'git-status-failed' };
    }
    const dirtyGlobal = dirtyPaths.find(rel => GLOBAL_TS_INPUTS.some(input => rel === input || rel.startsWith(`${input}/`)));
    if (dirtyGlobal) {
        return { seedable: [], total: 0, reason: `global-dirty:${dirtyGlobal}` };
    }
    const dirtyPkgs = new Set(dirtyPaths.map(rel => rel.split('/').slice(0, 2).join('/')));

    const allPkgs = discoverTsPackages(targetRoot);
    const refsMap = new Map();
    const donorTree = new Map();
    const targetTree = new Map();
    for (const pkgRel of allPkgs) {
        refsMap.set(pkgRel, readTsReferences(targetRoot, pkgRel));
        donorTree.set(pkgRel, gitRevParse(donorRoot, `HEAD:${pkgRel}`) ?? '');
        targetTree.set(pkgRel, gitRevParse(targetRoot, `HEAD:${pkgRel}`) ?? '');
    }

    const memo = new Map();
    const hashes = new Map();
    const visiting = new Set();
    const isSeedable = pkgRel => {
        if (memo.has(pkgRel)) {
            return memo.get(pkgRel);
        }
        if (visiting.has(pkgRel)) {
            return false;
        }
        visiting.add(pkgRel);
        const dSha = donorTree.get(pkgRel);
        const tSha = targetTree.get(pkgRel);
        const donorLib = path.join(donorRoot, pkgRel, 'lib');
        const donorBuildInfo = path.join(donorRoot, pkgRel, 'tsconfig.tsbuildinfo');
        let ok = Boolean(
            dSha
            && tSha
            && dSha === tSha
            && !dirtyPkgs.has(pkgRel)
            && fs.existsSync(donorLib)
            && fs.existsSync(donorBuildInfo)
            && isBuildInfoCurrent(donorBuildInfo, path.join(donorRoot, pkgRel), path.join(donorRoot, 'configs', 'base.tsconfig.json'), hashes),
        );
        if (ok) {
            for (const dep of refsMap.get(pkgRel) ?? []) {
                if (!isSeedable(dep)) {
                    ok = false;
                    break;
                }
            }
        }
        visiting.delete(pkgRel);
        memo.set(pkgRel, ok);
        return ok;
    };

    const seedable = allPkgs.filter(isSeedable);
    return { seedable, total: allPkgs.length, reason: 'ok' };
}

/** Gitignored files that `npm ci` generates inside the workspaces: re-exports, the JSON schema catalog and the ffmpeg addon. */
const INSTALL_OUTPUTS = ['packages/core/shared', 'packages/electron/shared', 'packages/core/lib/browser/catalog.json', 'dev-packages/ffmpeg/build'];

/** Copy the install outputs that `targetRoot` lacks; files that already exist there are kept. */
export function seedInstallOutputs(donorRoot, targetRoot) {
    for (const rel of INSTALL_OUTPUTS) {
        const source = path.join(donorRoot, rel);
        if (fs.existsSync(source)) {
            fs.cpSync(source, path.join(targetRoot, rel), { recursive: true, force: false });
        }
    }
}

/** Platform CoW directory clone argv, or undefined on platforms without native CoW cp. */
export function buildCowCopyCommand(platform, src, dest) {
    if (platform === 'darwin') {
        return { cmd: 'cp', args: ['-cR', src, dest] };
    }
    if (platform === 'linux') {
        return { cmd: 'cp', args: ['--reflink=always', '-a', src, dest] };
    }
    return undefined;
}

export function getFreeDiskMb(targetPath) {
    try {
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(targetPath);
            return Math.floor((Number(st.bavail) * Number(st.bsize)) / (1024 * 1024));
        }
    } catch {
        // Fall through to df.
    }
    try {
        const out = execFileSync('df', ['-m', targetPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const lines = out.trim().split(/\r?\n/);
        const parts = lines[lines.length - 1].trim().split(/\s+/);
        const avail = Number.parseInt(parts[3], 10);
        return Number.isFinite(avail) ? avail : undefined;
    } catch {
        return undefined;
    }
}

export function parseArgs(argv) {
    const opts = {
        from: undefined,
        target: process.cwd(),
        skipTsSeed: false,
        fallbackNpmCi: false,
        minFreeMb: DEFAULT_MIN_FREE_MB,
        dryRun: false,
        help: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--from' && argv[i + 1]) {
            opts.from = argv[++i];
        } else if (arg === '--target' && argv[i + 1]) {
            opts.target = argv[++i];
        } else if (arg === '--skip-ts-seed') {
            opts.skipTsSeed = true;
        } else if (arg === '--fallback-npm-ci') {
            opts.fallbackNpmCi = true;
        } else if (arg === '--min-free-mb' && argv[i + 1]) {
            opts.minFreeMb = Number.parseInt(argv[++i], 10);
        } else if (arg === '--dry-run') {
            opts.dryRun = true;
        } else if (arg === '-h' || arg === '--help') {
            opts.help = true;
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }
    if (!Number.isInteger(opts.minFreeMb) || opts.minFreeMb < 256) {
        throw new Error(`Invalid --min-free-mb value: ${opts.minFreeMb}`);
    }
    return opts;
}

function cowCloneDir(src, dest, dryRun) {
    const spec = buildCowCopyCommand(process.platform, src, dest);
    if (!spec) {
        return false;
    }
    if (dryRun) {
        return true;
    }
    try {
        execFileSync(spec.cmd, spec.args, { stdio: 'inherit' });
        return true;
    } catch {
        fs.rmSync(dest, { recursive: true, force: true });
        return false;
    }
}

function printHelp() {
    console.log([
        'Usage: node scripts/qaap-worktree-setup.mjs [options]',
        '',
        'Options:',
        '  --from <dir>       Explicit donor checkout (default: main repo or matching worktree)',
        '  --target <dir>     Target worktree root (default: current working directory)',
        '  --skip-ts-seed     Only bootstrap node_modules; skip seeding precompiled lib/ + .tsbuildinfo',
        '  --fallback-npm-ci  Fall back to scripts/qaap-npm-ci-retry.sh if CoW clone is unavailable',
        `  --min-free-mb <N>  Minimum free disk MB required for npm ci fallback (default: ${DEFAULT_MIN_FREE_MB})`,
        '  --dry-run          Print planned operations without modifying disk',
        '  -h, --help         Show this help',
    ].join('\n'));
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        printHelp();
        return;
    }
    const targetRoot = path.resolve(opts.target);
    const targetNodeModules = path.join(targetRoot, 'node_modules');
    const freeMbBefore = getFreeDiskMb(targetRoot);
    const t0 = Date.now();

    console.log(`[qaap-worktree-setup] target=${targetRoot} free=${freeMbBefore ?? '?'} MB dryRun=${opts.dryRun}`);

    const { donor, reason } = findMatchingDonor(targetRoot, opts.from);
    if (fs.existsSync(targetNodeModules)) {
        const st = fs.lstatSync(targetNodeModules);
        if (st.isSymbolicLink()) {
            console.error('[qaap-worktree-setup] Refusing to operate on symlinked node_modules (cross-worktree corruption risk). Remove the symlink first.');
            process.exit(1);
        }
        console.log('[qaap-worktree-setup] node_modules already exists; skipping clone.');
    } else if (donor) {
        console.log(`[qaap-worktree-setup] Cloning node_modules via CoW from ${donor}...`);
        const ok = cowCloneDir(path.join(donor, 'node_modules'), targetNodeModules, opts.dryRun);
        if (!ok) {
            if (!opts.fallbackNpmCi) {
                console.error('[qaap-worktree-setup] CoW clone unavailable on this filesystem. Pass --fallback-npm-ci to run npm ci instead.');
                process.exit(1);
            }
            if (freeMbBefore !== undefined && freeMbBefore < opts.minFreeMb) {
                console.error(`[qaap-worktree-setup] Refusing npm ci fallback: only ${freeMbBefore} MB free (need >= ${opts.minFreeMb} MB). Run npm run qaap:worktree:prune first.`);
                process.exit(1);
            }
            if (!opts.dryRun) {
                execFileSync('bash', [path.join(targetRoot, 'scripts', 'qaap-npm-ci-retry.sh')], {
                    cwd: targetRoot,
                    stdio: 'inherit',
                    env: { ...process.env, NX_WORKSPACE_ROOT_PATH: targetRoot, NX_DAEMON: 'false' },
                });
            }
        } else {
            // Also CoW-clone nested workspace node_modules (non-hoisted npm workspace deps such as
            // packages/ai-ide/node_modules/simple-git or examples/playwright/node_modules).
            let nestedCloned = 0;
            for (const wsRoot of ['dev-packages', 'packages', 'examples']) {
                const donorWs = path.join(donor, wsRoot);
                if (!fs.existsSync(donorWs)) {
                    continue;
                }
                for (const entry of fs.readdirSync(donorWs, { withFileTypes: true })) {
                    if (!entry.isDirectory()) {
                        continue;
                    }
                    const srcNested = path.join(donorWs, entry.name, 'node_modules');
                    const dstPkg = path.join(targetRoot, wsRoot, entry.name);
                    const dstNested = path.join(dstPkg, 'node_modules');
                    if (!fs.existsSync(srcNested) || !fs.existsSync(dstPkg) || fs.existsSync(dstNested)) {
                        continue;
                    }
                    try {
                        const st = fs.lstatSync(srcNested);
                        if (!st.isDirectory() || st.isSymbolicLink()) {
                            continue;
                        }
                    } catch {
                        continue;
                    }
                    if (!cowCloneDir(srcNested, dstNested, opts.dryRun)) {
                        console.error(`[qaap-worktree-setup] Could not clone ${srcNested}; the dependencies are incomplete. Remove node_modules and retry.`);
                        process.exit(1);
                    }
                    nestedCloned++;
                }
            }
            if (nestedCloned > 0) {
                console.log(`[qaap-worktree-setup] CoW-cloned ${nestedCloned} nested workspace node_modules director(y/ies).`);
            }
        }
    } else {
        console.log(`[qaap-worktree-setup] No CoW donor found (${reason}).`);
        if (!opts.fallbackNpmCi) {
            console.error('[qaap-worktree-setup] Pass --from <dir> with a matching package-lock.json or --fallback-npm-ci.');
            process.exit(1);
        }
        if (freeMbBefore !== undefined && freeMbBefore < opts.minFreeMb) {
            console.error(`[qaap-worktree-setup] Refusing npm ci: only ${freeMbBefore} MB free (need >= ${opts.minFreeMb} MB).`);
            process.exit(1);
        }
        if (!opts.dryRun) {
            execFileSync('bash', [path.join(targetRoot, 'scripts', 'qaap-npm-ci-retry.sh')], {
                cwd: targetRoot,
                stdio: 'inherit',
                env: { ...process.env, NX_WORKSPACE_ROOT_PATH: targetRoot, NX_DAEMON: 'false' },
            });
        }
    }

    if (!opts.skipTsSeed && donor) {
        const { seedable, total, reason: seedReason } = computeSeedableTsPackages(donor, targetRoot);
        if (seedReason !== 'ok') {
            console.log(`[qaap-worktree-setup] Skipping TS cache seeding (${seedReason}).`);
        } else {
            let seeded = 0;
            const freshTime = Date.now() / 1000 + 2;
            for (const pkgRel of seedable) {
                const targetLib = path.join(targetRoot, pkgRel, 'lib');
                const targetBuildInfo = path.join(targetRoot, pkgRel, 'tsconfig.tsbuildinfo');
                if (fs.existsSync(targetLib) && fs.existsSync(targetBuildInfo)) {
                    continue;
                }
                if (opts.dryRun) {
                    seeded++;
                    continue;
                }
                fs.rmSync(targetLib, { recursive: true, force: true });
                const clonedLib = cowCloneDir(path.join(donor, pkgRel, 'lib'), targetLib, false);
                if (!clonedLib) {
                    fs.cpSync(path.join(donor, pkgRel, 'lib'), targetLib, { recursive: true });
                }
                fs.copyFileSync(path.join(donor, pkgRel, 'tsconfig.tsbuildinfo'), targetBuildInfo);
                fs.utimesSync(targetBuildInfo, freshTime, freshTime);
                seeded++;
            }
            console.log(`[qaap-worktree-setup] Seeded TS build artifacts for ${seeded}/${total} unchanged packages.`);
        }
    }

    // Outputs of `npm ci`, needed even when the TypeScript cache is not seeded.
    if (donor && !opts.dryRun) {
        seedInstallOutputs(donor, targetRoot);
    }

    const freeMbAfter = getFreeDiskMb(targetRoot);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    const deltaMb = freeMbBefore !== undefined && freeMbAfter !== undefined ? freeMbBefore - freeMbAfter : undefined;
    console.log(`[qaap-worktree-setup] Done in ${elapsed}s (disk delta: ${deltaMb ?? '?'} MB, free: ${freeMbAfter ?? '?'} MB).`);
    console.log(`[qaap-worktree-setup] Tip: export NX_WORKSPACE_ROOT_PATH="${targetRoot}" NX_DAEMON=false when invoking lerna.`);
}

const isEntrypoint = Boolean(
    process.argv[1]
    && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url)),
);
if (isEntrypoint) {
    main();
}
