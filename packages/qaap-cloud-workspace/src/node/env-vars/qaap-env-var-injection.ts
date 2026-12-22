// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { inject, injectable } from '@theia/core/shared/inversify';
import { parseQaapWorkspaceRepoPath } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { qaapEnvVarProjectScope } from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import { QaapKeychainWaitingError } from '../qaap-harness-env-secret-store';
import { QaapEnvVarStore } from './qaap-env-var-store';
import { checkQaapEnvVarNameOnBackend } from './qaap-env-var-names';

/** Fixed log line when the user's variables cannot be read and a process starts without them. */
export const QAAP_ENV_VARS_UNREADABLE_LOG = '[qaap-env-vars] The user variables could not be read; the process starts without them.';

/**
 * Canonical project scope (`github:owner/repo`) of a working directory: the clone root, any folder below it, a
 * VS Code linked worktree, and, through `parallelBaseCwd`, a task worktree (which lives in a temp folder and stands
 * for its source project). `undefined` for a folder that is not a clone of a repository: only the `all` variables
 * apply there.
 */
export function qaapEnvVarScopeForCwd(cwd: string | undefined, parallelBaseCwd?: string): string | undefined {
    for (const candidate of [parallelBaseCwd, cwd]) {
        if (!candidate) {
            continue;
        }
        const clone = parseQaapWorkspaceRepoPath(candidate.replace(/^file:\/\//i, ''));
        if (clone) {
            return qaapEnvVarProjectScope(clone.owner, clone.repo);
        }
    }
    const source = cwd ? linkedWorktreeSource(cwd) : undefined;
    const clone = source ? parseQaapWorkspaceRepoPath(source) : undefined;
    return clone ? qaapEnvVarProjectScope(clone.owner, clone.repo) : undefined;
}

/**
 * The clone a git linked worktree at `cwd` belongs to (task worktrees live outside the clone, in a temp folder): its
 * `.git` is a file `gitdir: <clone>/.git/worktrees/<name>`. `undefined` for anything else.
 */
function linkedWorktreeSource(cwd: string): string | undefined {
    try {
        const dotGit = path.join(cwd, '.git');
        if (!fs.statSync(dotGit).isFile()) {
            return undefined;
        }
        const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (!match) {
            return undefined;
        }
        const worktreesDir = path.dirname(path.resolve(cwd, match[1].trim()));
        const commonGitDir = path.dirname(worktreesDir);
        return path.basename(worktreesDir) === 'worktrees' && path.basename(commonGitDir) === '.git' ? path.dirname(commonGitDir) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Adds the user's variables to a spawn environment. A name that is not allowed, or a value with a NUL, is skipped,
 * and the runner always wins: a variable the spawner already set to a value of its own (one that differs from the
 * backend's environment) is kept, and so is anything a later spawn step writes after this. Returns the names applied.
 */
export function applyQaapUserEnvVars(
    env: NodeJS.ProcessEnv,
    variables: Readonly<Record<string, string>>,
    backendEnv: NodeJS.ProcessEnv = process.env,
): string[] {
    const applied: string[] = [];
    for (const [name, value] of Object.entries(variables)) {
        if (checkQaapEnvVarNameOnBackend(name) || typeof value !== 'string' || value.includes('\0')) {
            continue;
        }
        const current = env[name];
        if (current !== undefined && current !== backendEnv[name]) {
            continue;
        }
        env[name] = value;
        applied.push(name);
    }
    return applied;
}

/**
 * The seam the three spawners (agent CLI turns, integrated terminals, the preview dev server) call. The owner is
 * always the one the spawner already authenticated (task owner, websocket login, preview identity), never a value
 * from a request body, so one user's variables cannot reach another user's process. A failure to read the store never
 * stops a spawn: the process simply starts without the variables.
 *
 * Task sandbox: the exec deny-list of `qaap-task-sandbox.ts` still applies to what reaches a sandboxed process (host
 * variables and backend-only secrets are dropped). User variables are not on it and pass by name; their reserved
 * names are refused when they are saved.
 */
@injectable()
export class QaapEnvVarInjection {

    @inject(QaapEnvVarStore)
    protected readonly store: QaapEnvVarStore;

    /**
     * Variables of `ownerLogin` for the project that contains `cwd` (`all` ones overridden by the project's).
     * A {@link QaapKeychainWaitingError} is rethrown: the task runner must not start a turn without them.
     */
    async resolve(ownerLogin: string | undefined, cwd: string | undefined, parallelBaseCwd?: string): Promise<Record<string, string>> {
        const owner = QaapEnvVarStore.normalizeOwner(ownerLogin);
        if (!owner) {
            return {};
        }
        try {
            return await this.store.resolve(owner, qaapEnvVarScopeForCwd(cwd, parallelBaseCwd));
        } catch (error) {
            if (error instanceof QaapKeychainWaitingError) {
                throw error;
            }
            console.warn(QAAP_ENV_VARS_UNREADABLE_LOG);
            return {};
        }
    }

    /**
     * {@link resolve} then {@link applyQaapUserEnvVars}. Returns the names applied. Rethrows a waiting keychain
     * (see {@link resolve}); a spawner that may start without the variables catches it itself.
     */
    async applyTo(env: NodeJS.ProcessEnv, ownerLogin: string | undefined, cwd: string | undefined, parallelBaseCwd?: string): Promise<string[]> {
        return applyQaapUserEnvVars(env, await this.resolve(ownerLogin, cwd, parallelBaseCwd));
    }

    /**
     * The env of an integrated terminal: the user's variables underneath `env`, so what the terminal was explicitly
     * opened with (and the helper env the backend sets) wins. `null` values in `env` stay (they unset a variable).
     * A waiting keychain starts the terminal without the variables, as an unreadable value does.
     */
    async mergeTerminalEnv(
        env: { [key: string]: string | null } | undefined,
        ownerLogin: string | undefined,
        cwd: string | undefined,
    ): Promise<{ [key: string]: string | null }> {
        const user: NodeJS.ProcessEnv = {};
        try {
            applyQaapUserEnvVars(user, await this.resolve(ownerLogin, cwd), {});
        } catch (error) {
            if (!(error instanceof QaapKeychainWaitingError)) {
                throw error;
            }
            console.warn(QAAP_ENV_VARS_UNREADABLE_LOG);
        }
        return { ...(user as { [key: string]: string }), ...(env ?? {}) };
    }
}
