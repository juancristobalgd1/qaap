import type { MobileProjectsServiceContext } from './mobile-projects-service-context';
// Extracted from mobile-projects-service.ts

import { isQaapTaskWorktreeCwd, readQaapWorktreeOrigin } from '../common/qaap-worktree-workspace';
import URI from '@theia/core/lib/common/uri';
import { nls } from '@theia/core/lib/common/nls';
import {
    fetchQaapAuthConfig,
    fetchQaapGithubRepositories,
    fetchQaapProjectSessions,
    openQaapGithubRepository,
    syncQaapAuthSessionFromServer,
    upsertQaapProjectSession,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import type {
    QaapProjectSessionSummary,
    QaapProjectSessionUpsertRequest,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { readQaapSignedIn } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { QaapApiRequestError } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { QAAP_GITHUB_SIGN_IN_REQUIRED_CODE } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { isQaapWorkspaceContainerPath } from '@theia/qaap-adapters/lib/common/qaap-workspace-container-path';
import type { QaapGithubRepositorySummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { MobileProjectEntry, mobileProjectColorForName } from './mobile-projects-types';
import { dropQaapPreviewUrlFromAnotherBackend, isQaapPreviewUrlFromAnotherBackend } from '../common/qaap-dev-preview';
import { findProjectMatchingWorkspaceCwd } from '../common/qaap-composer-workspace-project';
import {
    mergeSessionMaps,
    patchLocalProjectSession,
    readLocalProjectSessions,
    readLocalRemovedProjects,
    removeLocalSessionsOfRemovedProjects,
    removeStaleLocalGithubSessions,
    writeLocalProjectSessions,
    writeLocalRemovedProjects,
} from './mobile-projects-session-cache';
import { parseGithubFullNameFromWorkspacePath } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';

export async function prepareProjectCwdExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): Promise<string | undefined> {
        const existing = ctx.getProjectCwd(project);
        if (existing) {
            return existing;
        }
        // Deliberately no readQaapSignedIn() gate here: the localStorage hint can lag the real
        // session (observed live: hint false while the authenticated hub was working), and an
        // instant-undefined here bricks every composer submit for hosted projects. The /open
        // fetch itself is the authority — signed-out just fails it with a 401.
        if (!project.github) {
            return undefined;
        }
        // Hub state (selected project, open transcript, tool tabs) can still reference a project the
        // user just removed; opening it here would clone the repository straight back on the server.
        const repoKey = `github:${project.github.fullName}`;
        if (ctx.readHiddenProjectIds().has(repoKey) || ctx.isProjectRemovalPending(project.id) || ctx.isProjectRemovalPending(repoKey)) {
            return undefined;
        }
        try {
            const result = await openQaapGithubRepository(project.github.owner, project.github.name);
            return ctx.cwdFromFileUri(new URI(result.workspaceUri));
        } catch {
            return undefined;
        }
}

export function cwdFromFileUriExtracted(ctx: MobileProjectsServiceContext, uri: URI | undefined): string | undefined {
        if (!uri || uri.scheme !== 'file') {
            return undefined;
        }
        const raw = uri.path.toString();
        const fsPath = /^\/[A-Za-z]:/.test(raw) ? raw.slice(1) : raw;
        return isQaapWorkspaceContainerPath(fsPath) ? undefined : fsPath;
}

export async function recordProjectSessionExtracted(ctx: MobileProjectsServiceContext, patch: Omit<QaapProjectSessionUpsertRequest, 'repoKey'> & { repoKey?: string }): Promise<void> {
        const repoKey = patch.repoKey ?? ctx.currentRepoKey();
        if (!repoKey) {
            return;
        }
        const row: QaapProjectSessionSummary = {
            repoKey,
            branch: patch.branch ?? 'main',
            tokens: patch.tokens,
            cost: patch.cost,
            agentState: patch.agentState,
            lastTask: patch.lastTask,
            previewUrl: patch.previewUrl,
            bootstrapPhase: patch.bootstrapPhase,
            lastActiveAt: new Date().toISOString(),
        };
        patchLocalProjectSession(row);
        if (readQaapSignedIn()) {
            await upsertQaapProjectSession(row).catch(() => undefined);
        }
}

export async function recordProjectPreviewUrlExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry, previewUrl: string): Promise<void> {
        const repoKey = ctx.projectSessionKey(project);
        // Never persist a preview another Qaap backend issued: the sessions are shared through ~/.qaap.
        if (!repoKey || isQaapPreviewUrlFromAnotherBackend(previewUrl)) {
            return;
        }
        await ctx.recordProjectSession({
            repoKey,
            branch: project.branch || 'main',
            previewUrl,
        });
}

export async function resolveProjectPreviewUrlExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry, cwd?: string): Promise<string | undefined> {
        const repoKey = ctx.projectSessionKey(project);
        const cwdRepoKey = cwd ? `ws:${new URI(cwd).withScheme('file').toString()}` : undefined;
        if (!repoKey && !cwdRepoKey) {
            return dropQaapPreviewUrlFromAnotherBackend(project.previewUrl);
        }
        const sessions = await ctx.loadSessionMap();
        return dropQaapPreviewUrlFromAnotherBackend(repoKey ? sessions.get(repoKey)?.previewUrl : undefined)
            ?? dropQaapPreviewUrlFromAnotherBackend(cwdRepoKey ? sessions.get(cwdRepoKey)?.previewUrl : undefined)
            ?? dropQaapPreviewUrlFromAnotherBackend(project.previewUrl);
}

export function touchProjectActivityExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): void {
        const repoKey = ctx.projectSessionKey(project);
        if (!repoKey) {
            return;
        }
        ctx.touchProjectSession(repoKey, project.branch);
}

export function touchProjectSessionExtracted(ctx: MobileProjectsServiceContext, repoKey: string, branch: string): void {
        const row: QaapProjectSessionSummary = {
            repoKey,
            branch: branch || 'main',
            lastActiveAt: new Date().toISOString(),
        };
        patchLocalProjectSession(row);
        if (readQaapSignedIn()) {
            void upsertQaapProjectSession(row).catch(() => undefined);
        }
}

export function projectSessionKeyExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): string | undefined {
        // A workspace card reads its session by path (preview URL, activity), also when it carries the GitHub identity.
        const workspaceCard = !!project.uri && (project.id.startsWith('recent:') || project.id.startsWith('ws:'));
        if (project.github && !workspaceCard) {
            return `github:${project.github.fullName}`;
        }
        return project.uri ? `ws:${project.uri.toString()}` : undefined;
}

export function currentRepoKeyExtracted(ctx: MobileProjectsServiceContext): string | undefined {
        const fullName = ctx.currentGithubRepositoryFullName();
        if (fullName) {
            return `github:${fullName}`;
        }
        const uri = ctx.currentWorkspaceUri();
        return uri ? `ws:${uri.toString()}` : undefined;
}

export function getProjectWorkspaceMatchKeyExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): string | undefined {
        if (project.github) {
            return `github:${project.github.fullName.toLowerCase()}`;
        }
        return project.uri ? `ws:${project.uri.toString()}` : undefined;
}

export function getCurrentWorkspaceMatchKeyExtracted(ctx: MobileProjectsServiceContext): string | undefined {
        const fullName = ctx.currentGithubRepositoryFullName();
        if (fullName) {
            return `github:${fullName}`;
        }
        const uri = ctx.currentWorkspaceUri();
        return uri ? `ws:${uri.toString()}` : undefined;
}

export function projectMatchesCurrentWorkspaceExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): boolean {
        if (project.isCurrent) {
            return true;
        }
        const projectKey = ctx.getProjectWorkspaceMatchKey(project);
        return !!projectKey && projectKey === ctx.getCurrentWorkspaceMatchKey();
}

export function resolveCurrentWorkspaceProjectExtracted(ctx: MobileProjectsServiceContext, projects: readonly MobileProjectEntry[]): MobileProjectEntry | undefined {
        const openCwd = ctx.getCurrentWorkspaceCwd();
        // With a task worktree open in the IDE, the hub still shows the repository it came from.
        const workspaceCwd = readQaapWorktreeOrigin(openCwd) ?? openCwd;
        const matched = findProjectMatchingWorkspaceCwd(
            projects,
            workspaceCwd,
            project => ctx.getProjectCwd(project),
            project => ctx.projectMatchesCurrentWorkspace(project),
        );
        if (matched) {
            return matched;
        }
        if (ctx.isProjectContainerWorkspace(workspaceCwd, projects)) {
            // The open workspace is the folder that CONTAINS the user's
            // projects (the multi-repo workspaces root on hosted deployments).
            // Never fabricate it as a targetable "project": an agent turn with
            // that cwd would ingest every repository at once — wrong scope and
            // a massive LLM context. Callers fall back to the pinned/first
            // real project instead.
            return undefined;
        }
        return ctx.buildEphemeralCurrentWorkspaceEntry();
}

export function isProjectContainerWorkspaceExtracted(ctx: MobileProjectsServiceContext, workspaceCwd: string | undefined,
        projects: readonly MobileProjectEntry[],): boolean {
        if (!workspaceCwd) {
            return false;
        }
        const prefix = workspaceCwd.endsWith('/') ? workspaceCwd : `${workspaceCwd}/`;
        return projects.some(project => {
            const cwd = ctx.getProjectCwd(project);
            return !!cwd && cwd !== workspaceCwd && cwd.startsWith(prefix);
        });
}

export function buildEphemeralCurrentWorkspaceEntryExtracted(ctx: MobileProjectsServiceContext): MobileProjectEntry | undefined {
        const uri = ctx.currentWorkspaceUri();
        if (!uri || uri.scheme !== 'file' || !ctx.cwdFromFileUri(uri) || isQaapTaskWorktreeCwd(ctx.cwdFromFileUri(uri))) {
            // No usable repository cwd (e.g. the open workspace is the container of every repo):
            // never surface it as a targetable project.
            return undefined;
        }
        const id = `ws:${uri.toString()}`;
        const name = ctx.resolveDisplayName(id, ctx.labelProvider.getName(uri));
        return {
            id,
            name,
            color: mobileProjectColorForName(name),
            branch: uri.path.base,
            status: 'working',
            task: nls.localize('qaap/mobileProjects/currentTask', 'Active workspace'),
            progress: 0.35,
            agents: [{ role: 'ai', color: '#3B6FA0' }],
            lastActive: nls.localize('qaap/mobileProjects/lastActiveNow', 'now'),
            lastActiveAt: new Date().toISOString(),
            tokens: '—',
            cost: '—',
            pinned: false,
            uri,
            isCurrent: true,
        };
}

export async function loadSessionMapExtracted(ctx: MobileProjectsServiceContext): Promise<Map<string, QaapProjectSessionSummary>> {
        const local = readLocalProjectSessions();
        const config = await fetchQaapAuthConfig().catch(() => ({ skipAuth: false, githubOAuth: false }));
        if (!config.skipAuth) {
            if (readQaapSignedIn()) {
                // A timed-out session read rejects with AbortError: keep the local session.
                await syncQaapAuthSessionFromServer().catch(() => false);
            }
            if (!readQaapSignedIn()) {
                return local;
            }
        }
        try {
            const remote = await fetchQaapProjectSessions();
            const remoteMap = new Map(remote.sessions.map(s => [s.repoKey, s]));
            // A server-side delete must also evict an older browser session row;
            // otherwise the merge would resurrect the project on the next refresh.
            // The server is authoritative for removals too; older backends do not report them.
            const removedProjects = remote.removedProjects ? new Set(remote.removedProjects) : readLocalRemovedProjects();
            if (remote.removedProjects) {
                writeLocalRemovedProjects(removedProjects);
            }
            const reconciledLocal = removeLocalSessionsOfRemovedProjects(removeStaleLocalGithubSessions(local, remoteMap), removedProjects);
            const merged = mergeSessionMaps(reconciledLocal, remoteMap);
            writeLocalProjectSessions(merged);
            return merged;
        } catch {
            return local;
        }
}

export function applySessionToEntryExtracted(ctx: MobileProjectsServiceContext, entry: MobileProjectEntry, session?: QaapProjectSessionSummary): MobileProjectEntry {
        if (!session) {
            return entry;
        }
        const status = session.agentState ?? entry.status;
        const lastActiveAt = ctx.latestTimestamp(entry.lastActiveAt, session.lastActiveAt);
        return {
            ...entry,
            branch: session.branch || entry.branch,
            status,
            task: session.lastTask?.trim() || entry.task,
            tokens: session.tokens ?? entry.tokens,
            cost: session.cost ?? entry.cost,
            lastActive: lastActiveAt ? ctx.relativeUpdatedAt(lastActiveAt) : entry.lastActive,
            lastActiveAt,
            // A preview another Qaap backend issued (shared ~/.qaap) is stale for this app.
            previewUrl: dropQaapPreviewUrlFromAnotherBackend(session.previewUrl) ?? dropQaapPreviewUrlFromAnotherBackend(entry.previewUrl),
            progress: status === 'working' ? Math.max(entry.progress, 0.2) : entry.progress,
            agents: status === 'working' || status === 'review'
                ? (entry.agents.length > 0 ? entry.agents : [{ role: 'ai', color: '#3B6FA0' }])
                : entry.agents,
        };
}

/**
 * Without a GitHub session the repository list answers "sign in required" on every project load. Background
 * callers then skip the request until this backoff elapses, and that answer is logged once per episode.
 * A successful load or a local sign-out clears the state.
 */
const GITHUB_SIGN_IN_REQUIRED_RETRY_MS = 60_000;
let githubSignInRequiredSince: number | undefined;

/** Clears the sign-in backoff; for specs that exercise {@link loadGithubProjectsExtracted} in isolation. */
export function resetGithubSignInRequiredBackoffForTests(): void {
        githubSignInRequiredSince = undefined;
}

function isGithubSignInRequiredError(err: unknown): boolean {
        return err instanceof QaapApiRequestError && err.code === QAAP_GITHUB_SIGN_IN_REQUIRED_CODE;
}

/**
 * The stored GitHub token expired or was revoked (401 `session_expired`). Retrying cannot fix it: only a new
 * sign-in can. Without the backoff every project refresh asked again, about twice a second on staging,
 * each answer a 401 plus a 502 storm on the related endpoints.
 */
function isGithubSessionExpiredError(err: unknown): boolean {
        return !!err && typeof err === 'object' && (err as { code?: unknown }).code === 'session_expired';
}

export async function loadGithubProjectsExtracted(ctx: MobileProjectsServiceContext, sessionMap: Map<string, QaapProjectSessionSummary>, includeUnopened: boolean, surfaceSignInRequired = false): Promise<MobileProjectEntry[]> {
        if (!readQaapSignedIn()) {
            githubSignInRequiredSince = undefined;
            return [];
        }
        if (!surfaceSignInRequired && githubSignInRequiredSince !== undefined
            && Date.now() - githubSignInRequiredSince < GITHUB_SIGN_IN_REQUIRED_RETRY_MS) {
            return [];
        }
        try {
            const response = await fetchQaapGithubRepositories({ softAuth: true, bypassBackoff: surfaceSignInRequired });
            githubSignInRequiredSince = undefined;
            const pinnedIds = ctx.readPinnedProjectIds();
            const currentFullName = ctx.currentGithubRepositoryFullName();
            const openedRepoKeys = new Set([...sessionMap.keys()].map(key => key.toLowerCase()));
            return response.repositories
                .filter(repo => includeUnopened
                    || repo.fullName.toLowerCase() === currentFullName
                    || openedRepoKeys.has(`github:${repo.fullName}`.toLowerCase()))
                .map(repo => ctx.applySessionToEntry(
                    ctx.githubRepositoryToProject(repo, pinnedIds, currentFullName),
                    sessionMap.get(`github:${repo.fullName}`) ?? sessionMap.get(`github:${repo.fullName.toLowerCase()}`)
                ));
        } catch (err) {
            // The import dialog asks for the sign-in code itself; every other caller keeps the empty list.
            if (surfaceSignInRequired && isGithubSignInRequiredError(err)) {
                throw err;
            }
            if (isGithubSignInRequiredError(err)) {
                if (githubSignInRequiredSince === undefined) {
                    console.info('[qaap] GitHub repositories need a GitHub sign-in; not retrying until the session changes or a minute passes.');
                }
                githubSignInRequiredSince = Date.now();
                return [];
            }
            if (isGithubSessionExpiredError(err)) {
                // The import dialog offers to sign in to GitHub again; an empty list would read as "not signed in".
                if (surfaceSignInRequired) {
                    throw err;
                }
                if (githubSignInRequiredSince === undefined) {
                    console.info('[qaap] The GitHub session expired; not retrying the repository list until the session changes or a minute passes.');
                }
                githubSignInRequiredSince = Date.now();
                return [];
            }
            console.warn('[qaap] Failed to load GitHub repositories:', err);
            return [];
        }
}

export function currentGithubRepositoryFullNameExtracted(ctx: MobileProjectsServiceContext): string | undefined {
        const current = ctx.currentWorkspaceUri();
        if (!current) {
            return undefined;
        }
        return parseGithubFullNameFromWorkspacePath(current.path.toString());
}

export function githubRepositoryToProjectExtracted(ctx: MobileProjectsServiceContext, repo: QaapGithubRepositorySummary, pinnedIds: Set<string>, currentFullName?: string): MobileProjectEntry {
        const id = `github:${repo.fullName}`;
        const name = ctx.resolveDisplayName(id, repo.name);
        const isCurrent = repo.fullName.toLowerCase() === currentFullName;
        const lastActiveAt = isCurrent ? new Date().toISOString() : repo.updatedAt;
        const workspaceUri = isCurrent ? ctx.currentWorkspaceUri() : undefined;
        return {
            id,
            name,
            color: mobileProjectColorForName(repo.fullName),
            branch: repo.defaultBranch,
            status: isCurrent ? 'working' : 'idle',
            task: isCurrent
                ? nls.localize('qaap/mobileProjects/currentGithubTask', 'Open in this QAAP workspace')
                : repo.description?.trim()
                || (repo.private
                    ? nls.localize('qaap/mobileProjects/privateGithubRepo', 'Private GitHub repository')
                    : nls.localize('qaap/mobileProjects/githubRepo', 'GitHub repository')),
            progress: isCurrent ? 0.35 : 0,
            agents: isCurrent ? [{ role: 'ai', color: '#3B6FA0' }] : [],
            lastActive: isCurrent
                ? nls.localize('qaap/mobileProjects/lastActiveNow', 'now')
                : ctx.relativeUpdatedAt(repo.updatedAt),
            lastActiveAt,
            tokens: '—',
            cost: '—',
            pinned: ctx.isPinned(id, pinnedIds, isCurrent),
            uri: workspaceUri,
            github: {
                owner: repo.owner,
                name: repo.name,
                fullName: repo.fullName,
                htmlUrl: repo.htmlUrl,
                private: repo.private,
            },
            isCurrent,
        };
}

export function relativeUpdatedAtExtracted(ctx: MobileProjectsServiceContext, value: string): string {
        const updated = Date.parse(value);
        if (!Number.isFinite(updated)) {
            return '—';
        }
        const diff = Math.max(0, Date.now() - updated);
        const minute = 60 * 1000;
        const hour = 60 * minute;
        const day = 24 * hour;
        if (diff < hour) {
            return nls.localize('qaap/mobileProjects/updatedMinutes', '{0} min', String(Math.max(1, Math.round(diff / minute))));
        }
        if (diff < day) {
            return nls.localize('qaap/mobileProjects/updatedHours', '{0} h', String(Math.round(diff / hour)));
        }
        return nls.localize('qaap/mobileProjects/updatedDays', '{0} d', String(Math.round(diff / day)));
}

export function projectActivityTimeExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): number {
        if (!project.lastActiveAt) {
            return 0;
        }
        const time = Date.parse(project.lastActiveAt);
        return Number.isFinite(time) ? time : 0;
}

export function latestTimestampExtracted(ctx: MobileProjectsServiceContext, a?: string, b?: string): string | undefined {
        const timeA = a ? Date.parse(a) : NaN;
        const timeB = b ? Date.parse(b) : NaN;
        if (Number.isFinite(timeA) && Number.isFinite(timeB)) {
            return timeA >= timeB ? a : b;
        }
        if (Number.isFinite(timeA)) {
            return a;
        }
        return Number.isFinite(timeB) ? b : undefined;
}

