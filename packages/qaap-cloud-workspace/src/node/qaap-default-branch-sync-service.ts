// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import {
    QAAP_DEFAULT_BRANCH_SYNC_FETCH_TTL_MS,
    QAAP_DEFAULT_BRANCH_SYNC_SNOOZE_MS,
    type QaapDefaultBranchSyncPreference,
    type QaapDefaultBranchSyncPreferenceEntry,
    type QaapDefaultBranchSyncPreferenceUpdate,
    type QaapDefaultBranchSyncState,
    type QaapDefaultBranchSyncStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import { qaapCloneRootIdentity } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';
import { fetchGithubPullRequestsForHead } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import { parseGithubRepoFromRemoteUrl } from './qaap-agent-conversation-store-git';
import * as fs from 'fs';
import * as path from 'path';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import {
    decideDefaultBranchSyncState,
    findWorktreeForBranch,
    parseWorktreeListPorcelain,
    translateWorkerWorktreeEntries,
    type QaapWorktreeListEntry,
} from './qaap-default-branch-sync-decision';
import { QaapDefaultBranchSyncPreferenceStore } from './qaap-default-branch-sync-preference-store';
import { parseWorkspaceChanges, QaapDirtyWorkspace } from './qaap-task-workspace-dirty';

interface ChatBranch {
    offline: boolean;
    useLegacyIsolation?: boolean;
    base?: string;
    startedFrom?: string;
    dirty?: QaapDirtyWorkspace;
}

const CHAT_WRITE_TIMEOUT_MS = 40_000;
const FETCH_TIMEOUT_MS = 30_000;
const MERGE_TIMEOUT_MS = 60_000;
const REFLOG_MESSAGE = 'qaap: keep default branch up to date';

/** Facts about one repository gathered by {@link QaapDefaultBranchSyncService.inspect}. */
interface Inspection {
    readonly status: Omit<QaapDefaultBranchSyncStatus, 'preference' | 'autoSyncAll' | 'projectLabel'>;
    readonly mainCwd: string;
    readonly remote?: string;
    readonly entries: readonly QaapWorktreeListEntry[];
}

interface FetchRecord {
    readonly at: number;
    readonly ok: boolean;
}

/**
 * Keeps the LOCAL default branch (`master`/`main`) in step with `origin/<default>`: fetches the remote ref (never
 * touching a working tree) and fast-forwards the branch only when that is provably safe. Runs git exactly like
 * {@link QaapConversationWorktreeService} (tenant boundary, neutral config for reads and merges), whose helpers it
 * reuses by extending it.
 */
@injectable()
export class QaapDefaultBranchSyncService extends QaapConversationWorktreeService {

    @inject(QaapDefaultBranchSyncPreferenceStore)
    protected readonly preferences: QaapDefaultBranchSyncPreferenceStore;

    @inject(QaapAgentTaskRunner) @optional()
    protected readonly taskRunner: QaapAgentTaskRunner | undefined;

    /** A fetch younger than this is reused instead of hitting the remote again. */
    protected fetchTtlMs = QAAP_DEFAULT_BRANCH_SYNC_FETCH_TTL_MS;
    /** Shared budget for the reads and remote queries of {@link prepareChatBranch}. */
    protected chatReadDeadlineMs = 8000;

    protected readonly lastFetches = new Map<string, FetchRecord>();
    protected readonly pendingFetches = new Map<string, Promise<boolean>>();

    protected async chatBranchPulls(cwd: string, remote: string, name: string, token: string): ReturnType<typeof fetchGithubPullRequestsForHead> {
        const repo = parseGithubRepoFromRemoteUrl(await this.git(cwd, ['remote', 'get-url', '--', remote], true));
        return repo ? fetchGithubPullRequestsForHead(token, repo.owner, repo.name, name, 'all') : [];
    }

    /**
     * Bound reads and remote queries together. Never race a checkout against a timer:
     * a late switch must not run after the agent has started writing.
     */
    async prepareChatBranch(cwd: string, login: string | undefined, token: string | undefined, isolated: boolean,
        busy: () => boolean, options: { editing?: boolean; newProject?: () => Promise<boolean> } = {}): Promise<ChatBranch | undefined> {
        const deadline = Date.now() + this.chatReadDeadlineMs;
        const expired = new Error('Chat branch preparation timed out');
        const remaining = (): number => {
            const ms = deadline - Date.now();
            if (ms <= 0) {
                throw expired;
            }
            return ms;
        };
        const bounded = async <T>(work: Promise<T>): Promise<T> => {
            let timer: NodeJS.Timeout | undefined;
            try {
                return await Promise.race([work, new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(expired), remaining());
                })]);
            } finally {
                clearTimeout(timer);
            }
        };
        let writing = false;
        const write = async (...args: string[]): Promise<void> => {
            // Check before starting, but never interrupt a checkout with the short read timeout.
            remaining();
            writing = true;
            await this.mutatingGit(cwd, args, true, CHAT_WRITE_TIMEOUT_MS);
            writing = false;
        };
        let local: string | undefined;
        let startedFrom: string | undefined;
        const read = async (...args: string[]): Promise<string> => (await bounded(this.git(cwd, args, true))).trim();
        const resolve = (ref: string): Promise<string> => read('rev-parse', '--verify', '--end-of-options', ref);
        const current = (): Promise<string> => read('symbolic-ref', '--quiet', 'HEAD');
        let entries: QaapWorktreeListEntry[] = [];
        const active = async (): Promise<boolean> => {
            entries = await bounded(this.listWorktrees(cwd));
            return busy() || this.isBusy(cwd, entries);
        };
        const changes = async (): Promise<QaapDirtyWorkspace> => parseWorkspaceChanges(await bounded(this.git(cwd,
            ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], true)), true);
        try {
            isolated ||= await active();
            if (options.newProject && await bounded(options.newProject())) {
                return { offline: false, useLegacyIsolation: true };
            }
            const original = isolated ? '' : await current();
            const head = await resolve('HEAD');
            const remotes = (await read('remote')).split(/\s+/).filter(Boolean);
            const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
            let branch = remote && await bounded(this.resolveDefaultBranch(cwd, remote));
            if (!branch) {
                const candidates = (await read('for-each-ref', '--format=%(refname:short)', 'refs/heads/main', 'refs/heads/master'))
                    .split(/\s+/).filter(name => name === 'main' || name === 'master');
                if (candidates.length !== 1) {
                    return { offline: false, useLegacyIsolation: true };
                }
                branch = candidates[0];
            }
            const localRef = `refs/heads/${branch}`;
            const switching = original !== localRef;
            const checkChanges = async (): Promise<ChatBranch | undefined> => {
                const dirty = await changes();
                return dirty.total || options.editing ? { offline: false, dirty } : undefined;
            };
            if (!isolated) {
                const pending = await checkChanges();
                isolated = await active();
                if (pending && !isolated) {
                    return switching ? undefined : pending;
                }
            }
            local = await bounded(this.refExists(cwd, localRef)) ? await resolve(localRef) : undefined;
            const online = remote && await bounded(this.fetchDefaultBranch(cwd, login, token, remote, branch, false));
            const upstream = online ? await resolve(`refs/remotes/${remote}/${branch}`) : undefined;
            // A divergent default branch also contains local commits. Never replace or merge them.
            const contains = async (tip: string, commit: string): Promise<boolean> =>
                tip === commit || await read('rev-list', '--max-count=1', `${tip}..${commit}`) === '';
            const base = upstream && (!local || await contains(upstream, local)) ? upstream : local;
            if (!base) {
                return undefined;
            }
            if (isolated || await active()) {
                return { base, offline: !online };
            }
            if (switching) {
                const name = original.slice('refs/heads/'.length);
                const remoteDefault = upstream ?? (remote && await bounded(this.refExists(cwd, `refs/remotes/${remote}/${branch}`))
                    ? await resolve(`refs/remotes/${remote}/${branch}`) : undefined);
                let published = !!remoteDefault && await contains(remoteDefault, head);
                if (!published && remote) {
                    const tracking = `refs/remotes/${remote}/${name}`;
                    const available = online ? await bounded(this.fetchDefaultBranch(cwd, login, token, remote, name, false))
                        : await bounded(this.refExists(cwd, tracking));
                    published = available && await contains(await resolve(tracking), head);
                    if (!published && online && token) {
                        const pulls = await bounded(this.chatBranchPulls(cwd, remote, name, token));
                        published = pulls.some(pr => pr.merged_at && pr.head?.sha === head && pr.base?.ref === branch);
                    }
                }
                if (!published) {
                    return await active() ? { base, offline: !online } : undefined;
                }
            }
            if (await current() !== original || await resolve('HEAD') !== head) {
                return undefined;
            }
            const pending = await checkChanges();
            if (await active()) {
                return { base, offline: !online };
            }
            if (pending) {
                return switching ? undefined : pending;
            }
            if (switching) {
                await write('switch', '--no-overwrite-ignore', ...(local ? ['--', branch] : ['-c', branch, base]));
                startedFrom = branch;
            }
            if (local && base !== local) {
                remaining();
                if (await current() !== localRef || await resolve('HEAD') !== local || await active()) {
                    return { base, offline: !online, startedFrom };
                }
                await write('merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', '--no-edit', base);
            }
            return { offline: !online, startedFrom };
        } catch (error) {
            if (writing) {
                throw new Error(nls.localize('qaap/chatBranch/writeFailed',
                    'Git could not finish switching or updating the branch. The task was not started. Check the working tree before retrying.'));
            }
            if (error !== expired && !(error as { killed?: boolean })?.killed) {
                return undefined;
            }
            if (isolated || busy() || this.isBusy(cwd, entries)) {
                return local ? { base: local, offline: true } : { offline: true, useLegacyIsolation: true };
            }
            return { offline: true, startedFrom };
        }
    }

    /** Fetches (throttled) and reports how far the local default branch lags. */
    async status(cwd: string, login: string | undefined, token?: string): Promise<QaapDefaultBranchSyncStatus> {
        const inspection = await this.inspect(cwd, login, token, false);
        return this.withPreference(inspection, login);
    }

    /** Fetches (always, single-flight), then fast-forwards the local default branch when that is safe. */
    async sync(cwd: string, login: string | undefined, token?: string): Promise<QaapDefaultBranchSyncStatus> {
        let inspection = await this.inspect(cwd, login, token, true);
        let synced = false;
        const behind = inspection.status.behind;
        if (inspection.status.state === 'behind' && inspection.status.defaultBranch) {
            try {
                synced = await this.fastForward(inspection);
            } catch (error) {
                console.warn('[qaap-default-branch-sync] fast-forward failed:', error instanceof Error ? error.message : String(error));
            }
            inspection = await this.inspect(cwd, login, token, false);
        }
        const result = this.withPreference(inspection, login);
        return synced ? { ...result, synced: true, syncedCommits: behind } : result;
    }

    async updatePreference(cwd: string, login: string | undefined, update: Omit<QaapDefaultBranchSyncPreferenceUpdate, 'cwd'>,
        now: number = Date.now()): Promise<QaapDefaultBranchSyncPreference | undefined> {
        const project = await this.resolveProject(cwd);
        if (!project) {
            return undefined;
        }
        return this.preferences.update(login, project.key, { cwd: project.mainCwd, label: project.label }, {
            autoSync: typeof update.autoSync === 'boolean' ? update.autoSync : undefined,
            snoozedUntil: update.snooze === true ? now + QAAP_DEFAULT_BRANCH_SYNC_SNOOZE_MS : undefined,
            clearSnooze: update.snooze === false,
            resetAutoSync: update.resetAutoSync === true,
        });
    }

    listPreferences(login: string | undefined): QaapDefaultBranchSyncPreferenceEntry[] {
        return this.preferences.list(login);
    }

    getAutoSyncAll(login: string | undefined): boolean {
        return this.preferences.getAutoSyncAll(login);
    }

    setAutoSyncAll(login: string | undefined, autoSyncAll: boolean): boolean {
        return this.preferences.setAutoSyncAll(login, autoSyncAll);
    }

    /**
     * The source project of `cwd`: a task or linked worktree resolves to the repository's main worktree (first entry
     * of `git worktree list`), and the key is the canonical clone identity so every clone path of one repository
     * shares one entry.
     */
    protected async resolveProject(cwd: string): Promise<{ mainCwd: string; key: string; label: string; entries: QaapWorktreeListEntry[] } | undefined> {
        const resolved = path.resolve(cwd ?? '');
        let entries: QaapWorktreeListEntry[];
        try {
            entries = await this.listWorktrees(resolved);
        } catch {
            return undefined;
        }
        const mainCwd = entries[0]?.path && !entries[0].foreign ? path.resolve(entries[0].path) : undefined;
        if (!mainCwd) {
            return undefined;
        }
        const identity = qaapCloneRootIdentity(mainCwd);
        if (identity) {
            return { mainCwd, key: identity, label: path.basename(mainCwd) || mainCwd, entries };
        }
        const normalized = this.pathKey(mainCwd);
        return { mainCwd, key: `path:${normalized}`, label: path.basename(mainCwd) || mainCwd, entries };
    }

    /**
     * `git worktree list` with backend paths: under Docker tenant isolation git runs in the worker, where the tenant
     * repos root is `/workspace`, so the printed paths are mapped back through the orchestrator's mounts.
     */
    protected async listWorktrees(cwd: string): Promise<QaapWorktreeListEntry[]> {
        const output = await this.git(cwd, ['worktree', 'list', '--porcelain'], true);
        return translateWorkerWorktreeEntries(parseWorktreeListPorcelain(output), this.tenantSpawn.resolveTenantWorkerMountPairs?.(cwd));
    }

    protected async inspect(cwd: string, login: string | undefined, token: string | undefined, forceFetch: boolean): Promise<Inspection> {
        const project = await this.resolveProject(cwd);
        if (!project) {
            return { status: this.emptyStatus('unavailable'), mainCwd: cwd, entries: [] };
        }
        const { mainCwd, entries } = project;
        const remotes = (await this.git(mainCwd, ['remote'], true).catch(() => '')).split(/\r?\n/).map(r => r.trim()).filter(Boolean);
        const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
        if (!remote) {
            return { status: this.emptyStatus(decideDefaultBranchSyncState({
                hasRemote: false, localExists: false, behind: 0, ahead: 0, dirty: false, busy: false, fetchFailed: false,
            })), mainCwd, entries };
        }
        const defaultBranch = await this.resolveDefaultBranch(mainCwd, remote);
        if (!defaultBranch) {
            return { status: this.emptyStatus('no-default-branch'), mainCwd, remote, entries };
        }
        const fetchOk = await this.fetchDefaultBranch(mainCwd, login, token, remote, defaultBranch, forceFetch);
        const remoteRef = `refs/remotes/${remote}/${defaultBranch}`;
        const localRef = `refs/heads/${defaultBranch}`;
        const remoteRefExists = await this.refExists(mainCwd, remoteRef);
        const localExists = await this.refExists(mainCwd, localRef);
        let behind = 0;
        let ahead = 0;
        if (remoteRefExists && localExists) {
            const counts = await this.git(mainCwd, ['rev-list', '--left-right', '--count', `${localRef}...${remoteRef}`], true)
                .then(out => out.trim().split(/\s+/).map(n => Number.parseInt(n, 10)))
                .catch(() => []);
            if (counts.length === 2 && counts.every(Number.isInteger)) {
                [ahead, behind] = counts;
            }
        }
        const checkedOut = findWorktreeForBranch(entries, localRef);
        const foreign = checkedOut?.foreign === true;
        const checkedOutIn = checkedOut?.path;
        // A checkout we cannot map to a backend path is never inspected or touched: report it as busy.
        const dirty = checkedOutIn && !foreign ? await this.isDirty(checkedOutIn) : false;
        const busy = checkedOutIn ? foreign || this.isBusy(checkedOutIn, entries) : false;
        const state = decideDefaultBranchSyncState({
            hasRemote: true, defaultBranch, localExists, remoteRefExists, behind, ahead, checkedOutIn, dirty, busy, fetchFailed: !fetchOk,
        });
        return { status: { state, defaultBranch, behind, ahead, ...(checkedOutIn && !foreign ? { checkedOutIn } : {}) }, mainCwd, remote, entries };
    }

    /** `refs/remotes/<remote>/HEAD`, else `<remote>/main`, else `<remote>/master` (short name), from local refs only. */
    protected async resolveDefaultBranch(mainCwd: string, remote: string): Promise<string | undefined> {
        const prefix = `${remote}/`;
        const fromHead = (await this.git(mainCwd, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], true)
            .catch(() => '')).trim();
        if (fromHead.startsWith(prefix) && fromHead.length > prefix.length) {
            return fromHead.slice(prefix.length);
        }
        for (const name of ['main', 'master']) {
            if (await this.refExists(mainCwd, `refs/remotes/${remote}/${name}`)) {
                return name;
            }
        }
        return undefined;
    }

    protected async refExists(cwd: string, ref: string): Promise<boolean> {
        return (await this.git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref], true).catch(() => '')).trim().length > 0;
    }

    /** Returns whether the remote ref is as fresh as the throttle allows (`false`: the last fetch failed). */
    protected async fetchDefaultBranch(mainCwd: string, login: string | undefined, token: string | undefined, remote: string,
        defaultBranch: string, force: boolean): Promise<boolean> {
        const key = JSON.stringify([this.pathKey(mainCwd), remote, defaultBranch]);
        const pending = this.pendingFetches.get(key);
        if (pending) {
            return pending;
        }
        const last = this.lastFetches.get(key);
        if (!force && last && Date.now() - last.at < this.fetchTtlMs) {
            return last.ok;
        }
        const run = this.runFetch(mainCwd, login, token, remote, defaultBranch).then(ok => {
            this.lastFetches.set(key, { at: Date.now(), ok });
            return ok;
        }).finally(() => this.pendingFetches.delete(key));
        this.pendingFetches.set(key, run);
        return run;
    }

    /**
     * Hosted: the GitHub bundle fetch the task base uses, aimed at the remote-tracking ref (it accepts any destination
     * ref); when the checkout is no hosted project the plain `git fetch` runs, exactly like `resolveTaskBase`. Only
     * `refs/remotes/<remote>/<default>` is written, never a branch or a working tree.
     */
    protected async runFetch(mainCwd: string, login: string | undefined, token: string | undefined, remote: string,
        defaultBranch: string): Promise<boolean> {
        const remoteRef = `refs/remotes/${remote}/${defaultBranch}`;
        try {
            const project = isQaapHostedEnvironment()
                ? await this.hostedProjects?.resolve(login, mainCwd, (dir, args) => this.git(dir, args))
                : undefined;
            if (project && login && this.github) {
                await this.github.fetchHostedTaskBase(project, login, token, `refs/heads/${defaultBranch}`, remoteRef);
            } else {
                await this.ensureTenantContainerReady(mainCwd);
                await this.mutatingGit(mainCwd, ['fetch', '--no-tags', '--no-write-fetch-head', '--', remote,
                    `+refs/heads/${defaultBranch}:${remoteRef}`], false, FETCH_TIMEOUT_MS);
            }
            return true;
        } catch (error) {
            console.warn('[qaap-default-branch-sync] fetch failed:', error instanceof Error ? error.message : String(error));
            return false;
        }
    }

    protected async isDirty(worktreePath: string): Promise<boolean> {
        try {
            return (await this.git(worktreePath, ['status', '--porcelain', '--untracked-files=no'], true)).trim().length > 0;
        } catch {
            return true; // unknown: never touch it
        }
    }

    /**
     * True when an agent turn runs in the checkout that has the default branch, or could merge back into it: a task
     * whose cwd is that checkout, or a task in its own worktree of this repository while the branch is checked out in
     * the main worktree (a parallel task's merge-back fast-forwards the base checkout).
     */
    protected isBusy(checkedOutIn: string, entries: readonly QaapWorktreeListEntry[]): boolean {
        const runner = this.taskRunner;
        if (!runner) {
            return false;
        }
        const target = this.pathKey(checkedOutIn);
        const isMain = entries[0] !== undefined && this.pathKey(entries[0].path) === target;
        const worktreeKeys = new Set(entries.map(entry => this.pathKey(entry.path)));
        for (const task of runner.tasks.values()) {
            if (task.state !== 'running') {
                continue;
            }
            const taskKey = this.pathKey(task.cwd);
            if (taskKey === target || (isMain && task.sharedWorkingTree !== true && worktreeKeys.has(taskKey))) {
                return true;
            }
        }
        return false;
    }

    /** Moves the local default branch to the remote tip. Only fast-forwards; returns whether it moved. */
    protected async fastForward(inspection: Inspection): Promise<boolean> {
        const { mainCwd, remote } = inspection;
        const branch = inspection.status.defaultBranch;
        if (!remote || !branch) {
            return false;
        }
        const localRef = `refs/heads/${branch}`;
        const remoteRef = `refs/remotes/${remote}/${branch}`;
        const checkedOutIn = inspection.status.checkedOutIn;
        if (checkedOutIn) {
            // Re-check right before touching the working tree.
            if (await this.isDirty(checkedOutIn) || this.isBusy(checkedOutIn, inspection.entries)) {
                return false;
            }
            // `merge` fast-forwards whatever HEAD is: make sure that checkout is still on the default branch.
            const head = (await this.git(checkedOutIn, ['symbolic-ref', '--quiet', 'HEAD'], true).catch(() => '')).trim();
            if (head !== localRef) {
                return false;
            }
            await this.mutatingGit(checkedOutIn, ['merge', '--ff-only', '--no-edit', remoteRef], true, MERGE_TIMEOUT_MS);
            return true;
        }
        const oldSha = (await this.git(mainCwd, ['rev-parse', '--verify', '--end-of-options', localRef], true)).trim();
        const newSha = (await this.git(mainCwd, ['rev-parse', '--verify', '--end-of-options', remoteRef], true)).trim();
        if (!oldSha || !newSha || oldSha === newSha) {
            return false;
        }
        const isAncestor = await this.mutatingGit(mainCwd, ['merge-base', '--is-ancestor', oldSha, newSha], true)
            .then(() => true, () => false);
        if (!isAncestor) {
            return false;
        }
        // Moving the ref under a checkout would leave its index and files behind HEAD: re-check right before.
        const nowCheckedOut = findWorktreeForBranch(await this.listWorktrees(mainCwd), localRef);
        if (nowCheckedOut) {
            return false;
        }
        // Compare-and-swap: fails when the branch moved (or got checked out and committed to) since we read it.
        await this.mutatingGit(mainCwd, ['update-ref', '-m', REFLOG_MESSAGE, localRef, newSha, oldSha], true);
        return true;
    }

    protected emptyStatus(state: QaapDefaultBranchSyncState): Omit<QaapDefaultBranchSyncStatus, 'preference' | 'autoSyncAll'> {
        return { state, behind: 0, ahead: 0 };
    }

    protected withPreference(inspection: Inspection, login: string | undefined): QaapDefaultBranchSyncStatus {
        return {
            ...inspection.status,
            projectLabel: path.basename(inspection.mainCwd) || inspection.mainCwd,
            preference: this.preferences.get(login, this.preferenceKey(inspection.mainCwd)),
            autoSyncAll: this.preferences.getAutoSyncAll(login),
        };
    }

    protected preferenceKey(mainCwd: string): string {
        return qaapCloneRootIdentity(mainCwd) ?? `path:${this.pathKey(mainCwd)}`;
    }

    /** Resolved (symlinks included), lower-cased on win32 like `repoConcurrencyKey`. */
    protected pathKey(p: string): string {
        let resolved = path.resolve(p);
        try {
            resolved = fs.realpathSync.native(resolved);
        } catch {
            // keep the lexical path
        }
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }
}
