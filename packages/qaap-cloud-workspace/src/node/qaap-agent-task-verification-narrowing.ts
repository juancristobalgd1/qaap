// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import {
    narrowVerificationScripts,
    type QaapNarrowedVerificationScript,
    type QaapVerificationWorkspace,
} from '../common/qaap-verification-narrowing';

/** A whole run longer than this leaves too little of the verification's five minutes for the other scripts and a repair. */
export const QAAP_VERIFY_SLOW_SCRIPT_MS = 90_000;
/** A script known to be slow is timed again after this long: the project may have become faster. */
const SLOW_SCRIPT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_WORKSPACES = 400;
const MAX_PACKAGE_JSON_BYTES = 512 * 1024;

interface PackageJson {
    readonly name?: unknown;
    readonly scripts?: unknown;
    readonly workspaces?: unknown;
    readonly dependencies?: unknown;
    readonly devDependencies?: unknown;
    readonly peerDependencies?: unknown;
}

function readPackageJson(directory: string): PackageJson | undefined {
    try {
        const file = path.join(directory, 'package.json');
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > MAX_PACKAGE_JSON_BYTES) {
            return undefined;
        }
        const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed as PackageJson : undefined;
    } catch {
        return undefined;
    }
}

function stringRecord(value: unknown): Record<string, string> {
    return value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        : {};
}

/** Expands `packages/*` style patterns. `undefined` for a pattern this does not understand: a package missed would go untested. */
function listWorkspaceDirectories(root: string, patterns: readonly unknown[]): string[] | undefined {
    const directories = new Set<string>();
    for (const pattern of patterns) {
        const segments = typeof pattern === 'string' ? pattern.replace(/^\.\//, '').replace(/\/$/, '').split('/') : [];
        if (segments.length === 0 || segments.some(segment => segment === '' || segment === '..' || (segment !== '*' && /[*?!{}[\]]/.test(segment)))) {
            return undefined;
        }
        let level = [''];
        for (const segment of segments) {
            level = segment !== '*' ? level.map(parent => path.posix.join(parent, segment)) : level.flatMap(parent => {
                try {
                    return fs.readdirSync(path.join(root, parent), { withFileTypes: true })
                        .filter(entry => entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'))
                        .map(entry => path.posix.join(parent, entry.name));
                } catch {
                    return [];
                }
            });
        }
        level.forEach(directory => directories.add(directory));
    }
    return directories.size <= MAX_WORKSPACES ? [...directories] : undefined;
}

function readWorkspaces(root: string, declared: unknown): QaapVerificationWorkspace[] {
    const patterns = Array.isArray(declared) ? declared : (declared as { packages?: unknown } | undefined)?.packages;
    const workspaces: QaapVerificationWorkspace[] = [];
    for (const directory of Array.isArray(patterns) ? listWorkspaceDirectories(root, patterns) ?? [] : []) {
        const packageJson = readPackageJson(path.join(root, directory));
        if (packageJson && typeof packageJson.name === 'string') {
            workspaces.push({
                directory,
                name: packageJson.name,
                scripts: stringRecord(packageJson.scripts),
                dependencies: [packageJson.dependencies, packageJson.devDependencies, packageJson.peerDependencies]
                    .flatMap(dependencies => Object.keys(stringRecord(dependencies))),
            });
        }
    }
    return workspaces;
}

/** Narrowed variants of `scripts` for the files `task` changed; empty when the repository gives no safe way to run less. */
export function resolveNarrowedVerificationScripts(
    task: Pick<QaapAgentTask, 'cwd' | 'worktreeBaselineHead'>,
    scripts: readonly string[],
    changedPaths: readonly string[],
): ReadonlyMap<string, QaapNarrowedVerificationScript> {
    const root = readPackageJson(task.cwd);
    // The changed paths are relative to the repository, which must be the folder the scripts run in.
    if (!root || !fs.existsSync(path.join(task.cwd, '.git'))) {
        return new Map();
    }
    return narrowVerificationScripts(scripts, {
        rootScripts: stringRecord(root.scripts),
        workspaces: readWorkspaces(task.cwd, root.workspaces),
        changedPaths,
        baselineHead: task.worktreeBaselineHead,
        fileExists: relativePath => fs.existsSync(path.join(task.cwd, relativePath)),
    });
}

/** The repository `cwd` belongs to, the same for all of its worktrees. */
function repositoryKey(cwd: string): string {
    const dotGit = path.join(cwd, '.git');
    let common = cwd;
    try {
        common = dotGit;
        if (fs.statSync(dotGit).isFile()) {
            const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))?.[1];
            common = (gitDir && /^(.*)[\\/]worktrees[\\/][^\\/]+$/.exec(path.resolve(cwd, gitDir))?.[1]) || cwd;
        }
        // The native variant expands Windows short names (`RUNNER~1`): git writes the long ones.
        common = fs.realpathSync.native(common);
    } catch {
        // A folder that is gone or is no repository: its own path is the key.
    }
    return process.platform === 'win32' ? common.toLowerCase() : common;
}

/** Remembers which scripts of a repository are too slow to run whole, across tasks and restarts. */
export class QaapSlowVerificationScripts {

    protected store: QaapSqliteStore | undefined;

    isSlow(cwd: string, script: string, now = Date.now()): boolean {
        try {
            const at = this.getStore().get<number>(this.key(cwd, script));
            return at !== undefined && now - at < SLOW_SCRIPT_TTL_MS;
        } catch {
            return false;
        }
    }

    /** Records a whole run of `script`. */
    record(cwd: string, script: string, durationMs: number, now = Date.now()): void {
        try {
            if (durationMs >= QAAP_VERIFY_SLOW_SCRIPT_MS) {
                this.getStore().set(this.key(cwd, script), now);
            } else {
                this.getStore().delete(this.key(cwd, script));
            }
        } catch (error) {
            console.warn('[qaap-verify] could not record a script duration:', error instanceof Error ? error.message : String(error));
        }
    }

    protected key(cwd: string, script: string): string {
        return `${script}\n${repositoryKey(cwd)}`;
    }

    protected getStore(): QaapSqliteStore {
        return this.store ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'slow-verification-scripts.json')),
            namespace: 'slow-verification-scripts',
        });
    }
}
