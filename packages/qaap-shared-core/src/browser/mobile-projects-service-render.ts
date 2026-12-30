import type { MobileProjectsServiceContext } from './mobile-projects-service-context';
// Extracted from mobile-projects-service.ts

import URI from '@theia/core/lib/common/uri';
import { SingleTextInputDialog } from '@theia/core/lib/browser/dialogs';
import { nls } from '@theia/core/lib/common/nls';
import {
    createQaapGithubRepository,
    createQaapLocalProject,
    openQaapGithubRepository,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { QaapUserFacingError } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { QAAP_OPEN_BILLING_COMMAND_ID, QaapPlanLimit } from '@theia/qaap-adapters/lib/common/qaap-plan-limit';
import type { QaapGithubOpenRepositoryResponse, QaapGithubRepositorySummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    formatRepositoryImportStatus,
    QaapRepositoryImport,
    QaapRepositoryImportError,
} from './qaap-repository-import-tracker';
import {
    MobileProjectEntry,
    mobileProjectColorForName,
    StoredMobileProject,
} from './mobile-projects-types';
import {
    clearMobileProjectReadmeOpenRequest,
    clearMobileProjectsPanelDismiss,
    markMobileProjectReadmeForOpen,
    markMobileProjectsPanelDismiss,
    requestMobileProjectsPanelDismiss,
    requestMobileProjectsPanelRestore,
} from './mobile-projects-open';
import { setLocalProjectRemoved } from './mobile-projects-session-cache';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { QaapWorkspaceService } from './qaap-workspace-service';
import { readQaapAuthUser } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { QaapNewProjectDialog, type QaapNewProjectSubmitFailure } from './qaap-new-project-dialog';
import { parseQaapWorkspaceRepoRoot, safeUserIdSegment } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    mobileProjectsUserStorageKey,
} from './mobile-projects-user-storage';
import { CUSTOM_PROJECTS_STORAGE_KEY, DISPLAY_NAMES_STORAGE_KEY, HIDDEN_PROJECT_IDS_STORAGE_KEY, PINNED_PROJECT_IDS_STORAGE_KEY } from './mobile-projects-service';

function clearHiddenProjectIdExtracted(ctx: MobileProjectsServiceContext, id: string): void {
        const hiddenIds = ctx.readHiddenProjectIds();
        if (hiddenIds.delete(id)) {
            ctx.writeHiddenProjectIds(hiddenIds);
        }
}

export function readHiddenProjectIdsExtracted(ctx: MobileProjectsServiceContext): Set<string> {
        if (typeof localStorage === 'undefined') {
            return new Set();
        }
        try {
            const raw = localStorage.getItem(mobileProjectsUserStorageKey(HIDDEN_PROJECT_IDS_STORAGE_KEY));
            if (!raw) {
                return new Set();
            }
            const parsed = JSON.parse(raw) as unknown;
            if (!Array.isArray(parsed)) {
                return new Set();
            }
            return new Set(parsed.filter((id): id is string => typeof id === 'string'));
        } catch {
            return new Set();
        }
}

export function writeHiddenProjectIdsExtracted(ctx: MobileProjectsServiceContext, ids: Set<string>): void {
        if (typeof localStorage === 'undefined') {
            return;
        }
        localStorage.setItem(mobileProjectsUserStorageKey(HIDDEN_PROJECT_IDS_STORAGE_KEY), JSON.stringify([...ids]));
}

export function readPinnedProjectIdsExtracted(ctx: MobileProjectsServiceContext): Set<string> {
        if (typeof localStorage === 'undefined') {
            return new Set();
        }
        try {
            const raw = localStorage.getItem(mobileProjectsUserStorageKey(PINNED_PROJECT_IDS_STORAGE_KEY));
            if (!raw) {
                return new Set();
            }
            const parsed = JSON.parse(raw) as unknown;
            if (!Array.isArray(parsed)) {
                return new Set();
            }
            return new Set(parsed.filter((id): id is string => typeof id === 'string'));
        } catch {
            return new Set();
        }
}

export function writePinnedProjectIdsExtracted(ctx: MobileProjectsServiceContext, ids: Set<string>): void {
        if (typeof localStorage === 'undefined') {
            return;
        }
        localStorage.setItem(mobileProjectsUserStorageKey(PINNED_PROJECT_IDS_STORAGE_KEY), JSON.stringify([...ids]));
}

export function isPinnedExtracted(ctx: MobileProjectsServiceContext, id: string, pinnedIds: Set<string>, defaultPinned: boolean): boolean {
        if (pinnedIds.has(id)) {
            return true;
        }
        if (pinnedIds.has(`!${id}`)) {
            return false;
        }
        return defaultPinned;
}

export function togglePinExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): boolean {
        const pinnedIds = ctx.readPinnedProjectIds();
        const nextPinned = !project.pinned;
        pinnedIds.delete(project.id);
        pinnedIds.delete(`!${project.id}`);
        if (nextPinned) {
            pinnedIds.add(project.id);
        } else {
            pinnedIds.add(`!${project.id}`);
        }
        ctx.writePinnedProjectIds(pinnedIds);
        return nextPinned;
}

export function workspacePathFromUriExtracted(ctx: MobileProjectsServiceContext, uri: URI): string {
        return uri.authority
            ? `//${uri.authority}${uri.path.toString()}`
            : uri.path.toString();
}

/** Upper bound for the pre-open existence check of the workspace root. */
const OPEN_WORKSPACE_RESOLVE_TIMEOUT_MS = 20_000;
/** `workspaceService.open` reloads the page; if we are still alive after this, the open silently failed. */
const OPEN_WORKSPACE_RELOAD_WATCHDOG_MS = 20_000;

async function resolveWorkspaceRootExtracted(ctx: MobileProjectsServiceContext, uri: URI): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(nls.localize(
                'qaap/mobileProjects/openWorkspaceResolveTimedOut',
                'The workspace folder did not respond in time.'
            ))), OPEN_WORKSPACE_RESOLVE_TIMEOUT_MS);
        });
        try {
            await Promise.race([ctx.fileService.resolve(uri), timeout]);
        } finally {
            clearTimeout(timer);
        }
}

/**
 * Fire `onNoReload` if the page is still alive {@link OPEN_WORKSPACE_RELOAD_WATCHDOG_MS} after the
 * open. `pagehide` means the reload is committing, so the watchdog is cancelled instead of flashing
 * an error and the restored panel right before the reload. `beforeunload` switches to the longer
 * `navigationGraceMs`: navigation has started, and `pagehide` only fires once the new page starts
 * arriving, which a cold tenant backend can delay well past `timeoutMs`. A vetoed navigation
 * (dirty-editor prompt) still reports once that longer grace elapses.
 */
export function armWorkspaceReloadWatchdog(
    onNoReload: () => void,
    timeoutMs = OPEN_WORKSPACE_RELOAD_WATCHDOG_MS,
    navigationGraceMs = 3 * timeoutMs,
): () => void {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = (delayMs: number): void => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                cancel();
                onNoReload();
            }, delayMs);
        };
        const onBeforeUnload = (): void => arm(navigationGraceMs);
        const cancel = (): void => {
            clearTimeout(timer);
            window.removeEventListener('beforeunload', onBeforeUnload);
            window.removeEventListener('pagehide', cancel);
        };
        window.addEventListener('beforeunload', onBeforeUnload);
        window.addEventListener('pagehide', cancel);
        arm(timeoutMs);
        return cancel;
}

function failWorkspaceOpenExtracted(ctx: MobileProjectsServiceContext, uri: URI, detail: string, panelDismissed = false): void {
        MobileSnackbar.dismiss();
        clearMobileProjectReadmeOpenRequest();
        if (panelDismissed) {
            // The Work Hub already left the Projects panel; bring it back so the error has context.
            requestMobileProjectsPanelRestore();
        } else {
            clearMobileProjectsPanelDismiss();
        }
        void ctx.messageService.error(nls.localize(
            'qaap/mobileProjects/openWorkspaceFailed',
            'Could not open {0}: {1}',
            ctx.workspacePathFromUri(uri),
            detail
        ));
}

/**
 * Open `uri` as the workspace of this window. Resolves `true` once the (reloading) open was
 * issued, `false` when the workspace root could not be reached; the error is already surfaced.
 */
export async function openWorkspaceUriExtracted(ctx: MobileProjectsServiceContext, uri: URI): Promise<boolean> {
        // `WorkspaceService.open` is fire-and-forget and swallows an unreachable root, which left
        // the loading snackbar spinning forever. Check the root first so failures are visible.
        try {
            await resolveWorkspaceRootExtracted(ctx, uri);
        } catch (err) {
            failWorkspaceOpenExtracted(ctx, uri, err instanceof Error ? err.message : String(err));
            return false;
        }
        const hiddenIds = ctx.readHiddenProjectIds();
        const recentId = `recent:${uri.toString()}`;
        if (hiddenIds.delete(recentId)) {
            ctx.writeHiddenProjectIds(hiddenIds);
        }
        ctx.touchWorkspaceActivity(uri);
        requestMobileProjectsPanelDismiss();
        markMobileProjectReadmeForOpen();
        ctx.workspaceService.open(uri, { preserveWindow: true });
        armWorkspaceReloadWatchdog(() => failWorkspaceOpenExtracted(ctx, uri, nls.localize(
            'qaap/mobileProjects/openWorkspaceNoReload',
            'the workspace did not load. Please try again.'
        ), true));
        return true;
}

export function formatRepositoryLabelExtracted(ctx: MobileProjectsServiceContext, repository: string): string {
        const trimmed = repository.trim().replace(/\.git$/, '');
        try {
            const url = new URL(trimmed);
            if (url.hostname.toLowerCase() === 'github.com') {
                const segments = url.pathname.replace(/^\/+/, '').split('/').filter(Boolean);
                if (segments.length >= 2) {
                    return `${segments[0]}/${segments[1]}`;
                }
            }
        } catch {
            /* owner/repo */
        }
        return trimmed;
}

export async function openInCurrentWindowAsyncExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): Promise<boolean> {
        markMobileProjectsPanelDismiss();
        if (project.github) {
            return ctx.openGithubProject(project);
        }
        if (project.uri) {
            ctx.touchProjectActivity(project);
            return ctx.openWorkspaceUri(project.uri);
        }
        return false;
}

/**
 * Opens the project as this page's workspace without a reload; only possible while the page has
 * no workspace (see `QaapWorkspaceService.openWithoutReload`). Resolves `false` when the caller
 * must fall back to `openInCurrentWindowAsync` (reload).
 */
export async function openProjectWithoutReloadExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): Promise<boolean> {
        const workspaceService = ctx.workspaceService;
        if (!(workspaceService instanceof QaapWorkspaceService) || workspaceService.opened) {
            return false;
        }
        let uri = project.uri?.scheme === 'file' ? project.uri : undefined;
        let repository: QaapGithubRepositorySummary | undefined;
        const ownedClone = project.github && ownedGithubCloneUri(project);
        if (ownedClone && project.github && await workspaceService.openWithoutReload(ownedClone)) {
            // The regular open fetches the repository first (seconds on a hosted tenant); the IDE shows
            // the clone now and the fetch only updates its refs.
            const { owner, name } = project.github;
            void openQaapGithubRepository(owner, name).then(result => {
                clearHiddenProjectIdExtracted(ctx, `github:${result.repository.fullName}`);
                ctx.touchGithubRepositoryActivity(result.repository);
            }, () => undefined);
            clearHiddenProjectIdExtracted(ctx, `recent:${ownedClone.toString()}`);
            return true;
        }
        if (project.github) {
            // The backend owns the clone path: a cached entry can name another login's folder.
            try {
                const result = await openQaapGithubRepository(project.github.owner, project.github.name);
                uri = new URI(result.workspaceUri);
                repository = result.repository;
            } catch {
                return false;
            }
        }
        if (!uri || !await workspaceService.openWithoutReload(uri)) {
            return false;
        }
        clearHiddenProjectIdExtracted(ctx, `recent:${uri.toString()}`);
        if (repository) {
            clearHiddenProjectIdExtracted(ctx, `github:${repository.fullName}`);
            ctx.touchGithubRepositoryActivity(repository);
        } else {
            ctx.touchProjectActivity(project);
        }
        return true;
}

/**
 * The project's local clone when it is the signed-in login's own (`…/repos/users/{login}/{owner}/{repo}`,
 * the path the backend rebuilds from the login). A cached entry can name another login's folder.
 */
function ownedGithubCloneUri(project: MobileProjectEntry): URI | undefined {
        const login = readQaapAuthUser()?.login;
        if (!login || !project.github || project.uri?.scheme !== 'file') {
            return undefined;
        }
        const clone = parseQaapWorkspaceRepoRoot(project.uri.path.toString());
        const owned = !!clone
            && clone.login === safeUserIdSegment(login)
            && `${clone.owner}/${clone.repo}`.toLowerCase() === `${project.github.owner}/${project.github.name}`.toLowerCase();
        return owned ? project.uri : undefined;
}

export async function openGithubProjectExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry, newWindow = false): Promise<boolean> {
        if (!project.github) {
            return false;
        }
        markMobileProjectReadmeForOpen();
        const label = project.github.fullName;
        MobileSnackbar.show(
            nls.localize('qaap/mobileProjects/openingRepo', 'Opening {0}…', label),
            { kind: 'loading' }
        );
        try {
            const result = await openQaapGithubRepository(project.github.owner, project.github.name);
            const uri = new URI(result.workspaceUri);
            clearHiddenProjectIdExtracted(ctx, `github:${result.repository.fullName}`);
            ctx.touchGithubRepositoryActivity(result.repository);
            if (newWindow) {
                MobileSnackbar.dismiss();
                const url = new URL(window.location.href);
                // The new tab shortens its own address once its workspace is set; this one only uses the short form when
                // the workspace service already knows it.
                const workspaceService = ctx.workspaceService as Partial<{ workspaceUrlPath(workspacePath: string): string }>;
                const workspacePath = ctx.workspacePathFromUri(uri);
                url.hash = encodeURI(workspaceService.workspaceUrlPath?.(workspacePath) ?? workspacePath);
                ctx.windowService.openNewWindow(url.toString());
                return false;
            }
            if (!await ctx.openWorkspaceUri(uri)) {
                return false;
            }
            MobileSnackbar.show(
                nls.localize('qaap/mobileProjects/repoOpened', 'Opened {0}', result.repository.fullName),
                { kind: 'success', duration: 2400 }
            );
            return true;
        } catch (err) {
            MobileSnackbar.dismiss();
            // Without this, the backend error (e.g. failed clone, missing workspace root) is silently
            // dropped on the floor and the user sees the project tap as a no-op.
            clearMobileProjectReadmeOpenRequest();
            // No reload follows, so a later F5 must not skip the Projects landing.
            clearMobileProjectsPanelDismiss();
            const detail = err instanceof Error ? err.message : String(err);
            await ctx.messageService.error(
                nls.localize(
                    'qaap/mobileProjects/openGithubFailed',
                    'Could not open {0}: {1}',
                    project.github.fullName,
                    detail
                )
            );
            return false;
        }
}

export async function createGithubProjectExtracted(ctx: MobileProjectsServiceContext): Promise<MobileProjectEntry[] | undefined> {
        // The owner is the signed-in account (the API creates repositories for the token's user).
        const owner = readQaapAuthUser()?.login;
        const commandService = ctx.commandService;
        let result: QaapGithubOpenRepositoryResponse | undefined;
        // The dialog stays open (busy) while the server creates the repository and shows a refusal inline, with
        // "Upgrade plan" at the plan limit, like the import dialog. It closes only once the repository exists.
        const value = await new QaapNewProjectDialog({
            kind: 'github',
            owner,
            submit: async request => {
                const attempt = await createGithubRepositoryForDialog(request.name, request.private);
                result = attempt.created;
                return attempt.failure;
            },
            onUpgrade: commandService ? () => { void commandService.executeCommand(QAAP_OPEN_BILLING_COMMAND_ID); } : undefined,
        }).open();
        if (!value?.name || !result) {
            return undefined;
        }
        try {
            const workspaceUri = new URI(result.workspaceUri);
            ctx.registerGithubWorkspaceProject(result.repository, workspaceUri);
            if (!await ctx.openWorkspaceUri(workspaceUri)) {
                return ctx.loadProjects();
            }
            MobileSnackbar.show(
                nls.localize('qaap/mobileProjects/repoCreated', 'Created {0}', result.repository.fullName),
                { kind: 'success', duration: 2400 }
            );
            return ctx.loadProjects();
        } catch (err) {
            await ctx.messageService.error(err instanceof Error ? err.message : String(err));
            return undefined;
        }
}

/**
 * One create attempt from the dialog: the repository, or the failure the dialog shows inline. Logs one line with the
 * elapsed time and the outcome, so a QA trace shows where the time went.
 */
async function createGithubRepositoryForDialog(name: string, isPrivate: boolean): Promise<{
    readonly created?: QaapGithubOpenRepositoryResponse;
    readonly failure?: QaapNewProjectSubmitFailure;
}> {
        const startedAt = Date.now();
        try {
            const created = await createQaapGithubRepository({ name, private: isPrivate });
            console.info(`[qaap-projects] create-repo ok in ${Date.now() - startedAt} ms`);
            return { created };
        } catch (err) {
            const status = err instanceof QaapUserFacingError ? err.status : undefined;
            const planLimit = err instanceof QaapUserFacingError ? QaapPlanLimit.fromResponseBody(err.code, err.details) : undefined;
            console.warn(`[qaap-projects] create-repo failed in ${Date.now() - startedAt} ms status=${status ?? 'none'}${planLimit ? ` plan_limit=${planLimit}` : ''}`);
            return {
                failure: planLimit
                    ? { message: QaapPlanLimit.describe(planLimit), planLimit }
                    : { message: err instanceof Error && err.message ? err.message : nls.localize('qaap/newProject/createFailed', 'Could not create the repository.') },
            };
        }
}

/**
 * Drops the loading snackbar after `timeoutMs` if the flow that showed it has not settled by then. `settle(dismiss)`
 * stops the watchdog, dismissing the snackbar too unless the caller replaces it with its own outcome toast.
 */
export function armLoadingSnackbarWatchdog(timeoutMs: number): { settle(dismiss: boolean): void } {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                console.warn(`[qaap-projects] loading toast still showing after ${timeoutMs} ms, dismissing it`);
                MobileSnackbar.dismiss();
            }
        }, timeoutMs);
        return {
            settle(dismiss: boolean): void {
                clearTimeout(timer);
                if (settled) {
                    return;
                }
                settled = true;
                if (dismiss) {
                    MobileSnackbar.dismiss();
                }
            },
        };
}

/** "New local project": a git folder on this workspace only; nothing is created on GitHub. */
export async function createLocalProjectExtracted(ctx: MobileProjectsServiceContext): Promise<MobileProjectEntry[] | undefined> {
        const value = await new QaapNewProjectDialog({ kind: 'local' }).open();
        const name = value?.name;
        if (!name) {
            return undefined;
        }
        MobileSnackbar.show(
            nls.localize('qaap/mobileProjects/creatingLocalProject', 'Creating {0}…', name),
            { kind: 'loading' }
        );
        try {
            const result = await createQaapLocalProject(name);
            const workspaceUri = new URI(result.workspaceUri);
            ctx.registerLocalWorkspaceProject(result.name, workspaceUri);
            if (!await ctx.openWorkspaceUri(workspaceUri)) {
                return ctx.loadProjects();
            }
            MobileSnackbar.show(
                nls.localize('qaap/mobileProjects/localProjectCreated', 'Created {0}', result.name),
                { kind: 'success', duration: 2400 }
            );
            return ctx.loadProjects();
        } catch (err) {
            MobileSnackbar.dismiss();
            await ctx.messageService.error(err instanceof Error ? err.message : String(err));
            return undefined;
        }
}

/**
 * "Open local project" (desktop only): the user picks any folder on this machine with the native dialog and
 * it opens as this window's workspace, through the same registration and open path as an existing project.
 * Nothing is created on disk and no backend call is made; the folder is only read by the workspace open.
 */
export async function openLocalProjectExtracted(ctx: MobileProjectsServiceContext): Promise<MobileProjectEntry[] | undefined> {
        if (!ctx.isDesktop()) {
            return undefined;
        }
        try {
            const selected = await ctx.fileDialogService.showOpenDialog({
                title: nls.localize('theia/qaap-work-hub/openLocalProject', 'Open local project'),
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
            });
            const folder = Array.isArray(selected) ? selected[0] : selected;
            if (!folder) {
                return undefined;
            }
            ctx.registerLocalWorkspaceProject(folder.displayName, folder);
            await ctx.openWorkspaceUri(folder);
            return ctx.loadProjects();
        } catch (err) {
            MobileSnackbar.dismiss();
            await ctx.messageService.error(err instanceof Error ? err.message : String(err));
            return undefined;
        }
}

export function registerLocalWorkspaceProjectExtracted(ctx: MobileProjectsServiceContext, name: string, uri: URI): void {
        const custom = ctx.readCustomProjects();
        const id = `custom:${uri.toString()}`;
        const existing = custom.findIndex(project => project.id === id || project.uri === uri.toString());
        const now = new Date().toISOString();
        const entry: StoredMobileProject = {
            id,
            name,
            color: mobileProjectColorForName(name),
            branch: 'main',
            status: 'idle',
            task: nls.localize('qaap/mobileProjects/recentTask', 'Tap to open workspace'),
            progress: 0,
            agents: [],
            lastActive: ctx.relativeUpdatedAt(now),
            lastActiveAt: now,
            tokens: '—',
            cost: '—',
            pinned: false,
            uri: uri.toString(),
        };
        if (existing >= 0) {
            custom[existing] = { ...custom[existing], ...entry, pinned: custom[existing].pinned };
        } else {
            custom.push(entry);
        }
        ctx.writeCustomProjects(custom);
        const hiddenIds = ctx.readHiddenProjectIds();
        if (hiddenIds.delete(id)) {
            ctx.writeHiddenProjectIds(hiddenIds);
        }
}

export async function cloneGithubProjectExtracted(ctx: MobileProjectsServiceContext): Promise<MobileProjectEntry[] | undefined> {
        const dialog = new SingleTextInputDialog({
            title: nls.localize('qaap/mobileProjects/cloneGithubRepo', 'Clone GitHub repository'),
            placeholder: nls.localize('qaap/mobileProjects/cloneGithubRepoPlaceholder', 'owner/repo or https://github.com/owner/repo'),
            validate: (value, mode) => {
                if (mode !== 'preview' && !value.trim()) {
                    return nls.localize('qaap/mobileProjects/cloneGithubRepoRequired', 'Enter a GitHub repository');
                }
                return true;
            },
        });
        const repository = (await dialog.open())?.trim();
        if (!repository) {
            return undefined;
        }
        return ctx.cloneGithubProjectByRepository(repository);
}

export async function cloneGithubProjectByRepositoryExtracted(ctx: MobileProjectsServiceContext, repository: string): Promise<MobileProjectEntry[] | undefined> {
        const trimmed = repository.trim();
        if (!trimmed) {
            return undefined;
        }
        const repositoryImport = ctx.repositoryImports.start({ kind: 'clone', repository: trimmed }, ctx.formatRepositoryLabel(trimmed));
        return runRepositoryImportWithSnackbarExtracted(ctx, repositoryImport);
}

/**
 * Follow an import in the snackbar (phase + percent) and open the workspace when it succeeds.
 * Used by flows without their own progress UI (text-input clone dialog, project list import).
 */
export async function runRepositoryImportWithSnackbarExtracted(
    ctx: MobileProjectsServiceContext,
    repositoryImport: QaapRepositoryImport,
): Promise<MobileProjectEntry[] | undefined> {
        const render = (): void => {
            if (repositoryImport.running) {
                MobileSnackbar.show(`${repositoryImport.job.label}: ${formatRepositoryImportStatus(repositoryImport.job)}`, { kind: 'loading' });
            }
        };
        render();
        const listener = repositoryImport.onDidChange(render);
        try {
            const result = await repositoryImport.result;
            listener.dispose();
            return await ctx.finishGithubRepositoryImport(result, true);
        } catch (err) {
            listener.dispose();
            MobileSnackbar.dismiss();
            if (err instanceof QaapRepositoryImportError && err.cancelled) {
                return undefined;
            }
            await ctx.messageService.error(err instanceof Error ? err.message : String(err));
            return undefined;
        }
}

/**
 * Register a finished import as a Work Hub project. With `open`, switch the IDE to it (this reloads
 * the page); otherwise the project only appears in the list so a closed dialog never yanks the user
 * out of what they are doing.
 */
export async function finishGithubRepositoryImportExtracted(
    ctx: MobileProjectsServiceContext,
    result: QaapGithubOpenRepositoryResponse,
    open: boolean,
): Promise<MobileProjectEntry[] | undefined> {
        const workspaceUri = new URI(result.workspaceUri);
        ctx.registerGithubWorkspaceProject(result.repository, workspaceUri);
        if (open) {
            if (!await ctx.openWorkspaceUri(workspaceUri)) {
                return ctx.loadProjects();
            }
            MobileSnackbar.show(
                nls.localize('qaap/mobileProjects/repoReady', 'Opening {0}', result.repository.fullName),
                { kind: 'success', duration: 2400 }
            );
        }
        return ctx.loadProjects();
}

/**
 * Keep reporting an import whose dialog was closed: progress in the snackbar (with Cancel), then
 * the project appears in the list and the user may open it from the success toast.
 */
export function watchGithubRepositoryImportInBackgroundExtracted(
    ctx: MobileProjectsServiceContext,
    repositoryImport: QaapRepositoryImport,
    onProjectsChanged?: (next: MobileProjectEntry[]) => void,
): void {
        repositoryImport.presenter = 'background';
        if (repositoryImport.backgroundWatched) {
            return;
        }
        repositoryImport.backgroundWatched = true;
        const render = (): void => {
            // The dialog was reopened and took the import back.
            if (!repositoryImport.running || repositoryImport.presenter !== 'background') {
                return;
            }
            MobileSnackbar.show(`${repositoryImport.job.label}: ${formatRepositoryImportStatus(repositoryImport.job)}`, {
                kind: 'loading',
                actionLabel: nls.localize('qaap/repositoryImport/cancelAction', 'Cancel'),
                onAction: () => { void repositoryImport.cancel(); },
            });
        };
        render();
        const listener = repositoryImport.onDidChange(render);
        repositoryImport.result.then(async result => {
            listener.dispose();
            repositoryImport.backgroundWatched = false;
            if (repositoryImport.presenter !== 'background') {
                return;
            }
            const next = await ctx.finishGithubRepositoryImport(result, false);
            if (next) {
                onProjectsChanged?.(next);
            }
            MobileSnackbar.show(
                nls.localize('qaap/repositoryImport/readyInBackground', '{0} is ready', result.repository.fullName),
                {
                    kind: 'success',
                    duration: 8000,
                    actionLabel: nls.localize('qaap/repositoryImport/openAction', 'Open'),
                    onAction: () => { void ctx.openWorkspaceUri(new URI(result.workspaceUri)); },
                }
            );
        }, (err: unknown) => {
            listener.dispose();
            repositoryImport.backgroundWatched = false;
            if (repositoryImport.presenter !== 'background') {
                return;
            }
            if (err instanceof QaapRepositoryImportError && err.cancelled) {
                MobileSnackbar.show(nls.localize('qaap/repositoryImport/cancelled', 'Import cancelled.'), { duration: 2400 });
                return;
            }
            MobileSnackbar.dismiss();
            void ctx.messageService.error(nls.localize(
                'qaap/repositoryImport/failedNamed',
                'Could not import {0}: {1}',
                repositoryImport.job.label,
                err instanceof Error ? err.message : String(err),
            ));
        });
}

export function readDisplayNamesExtracted(ctx: MobileProjectsServiceContext): Record<string, string> {
        if (typeof localStorage === 'undefined') {
            return {};
        }
        try {
            const raw = localStorage.getItem(mobileProjectsUserStorageKey(DISPLAY_NAMES_STORAGE_KEY));
            if (!raw) {
                return {};
            }
            const parsed = JSON.parse(raw) as unknown;
            if (!parsed || typeof parsed !== 'object') {
                return {};
            }
            return parsed as Record<string, string>;
        } catch {
            return {};
        }
}

export function writeDisplayNamesExtracted(ctx: MobileProjectsServiceContext, names: Record<string, string>): void {
        if (typeof localStorage === 'undefined') {
            return;
        }
        localStorage.setItem(mobileProjectsUserStorageKey(DISPLAY_NAMES_STORAGE_KEY), JSON.stringify(names));
}

export function readCustomProjectsExtracted(ctx: MobileProjectsServiceContext): StoredMobileProject[] {
        if (typeof localStorage === 'undefined') {
            return [];
        }
        try {
            const raw = localStorage.getItem(mobileProjectsUserStorageKey(CUSTOM_PROJECTS_STORAGE_KEY));
            if (!raw) {
                return [];
            }
            const parsed = JSON.parse(raw) as unknown;
            return Array.isArray(parsed) ? parsed as StoredMobileProject[] : [];
        } catch {
            return [];
        }
}

export function writeCustomProjectsExtracted(ctx: MobileProjectsServiceContext, projects: StoredMobileProject[]): void {
        if (typeof localStorage === 'undefined') {
            return;
        }
        localStorage.setItem(mobileProjectsUserStorageKey(CUSTOM_PROJECTS_STORAGE_KEY), JSON.stringify(projects));
}

export async function importGithubProjectExtracted(ctx: MobileProjectsServiceContext, project: MobileProjectEntry): Promise<MobileProjectEntry[] | undefined> {
        if (!project.github) {
            return undefined;
        }
        const repositoryImport = ctx.repositoryImports.start(
            { kind: 'open', owner: project.github.owner, name: project.github.name },
            project.github.fullName,
        );
        return runRepositoryImportWithSnackbarExtracted(ctx, repositoryImport);
}

export function registerGithubWorkspaceProjectExtracted(ctx: MobileProjectsServiceContext, repository: QaapGithubRepositorySummary, uri: URI): void {
        clearHiddenProjectIdExtracted(ctx, `github:${repository.fullName}`);
        // Imported again: the server cleared the removal, so the cached one must not hide the new card.
        setLocalProjectRemoved(`github:${repository.fullName}`, false);
        ctx.touchGithubRepositoryActivity(repository);
        const custom = ctx.readCustomProjects();
        const id = `custom:${uri.toString()}`;
        const existing = custom.findIndex(project => project.id === id || project.uri === uri.toString());
        const entry: StoredMobileProject = {
            id,
            name: repository.name,
            color: mobileProjectColorForName(repository.fullName),
            branch: repository.defaultBranch,
            status: 'idle',
            task: nls.localize('qaap/mobileProjects/recentTask', 'Tap to open workspace'),
            progress: 0,
            agents: [],
            lastActive: ctx.relativeUpdatedAt(new Date().toISOString()),
            lastActiveAt: new Date().toISOString(),
            tokens: '—',
            cost: '—',
            pinned: false,
            uri: uri.toString(),
        };
        if (existing >= 0) {
            custom[existing] = { ...custom[existing], ...entry, pinned: custom[existing].pinned };
        } else {
            custom.push(entry);
        }
        ctx.writeCustomProjects(custom);
        // If the repo was previously hidden (same workspace URI/id), unhide it so create/import
        // actions always surface it immediately in Work Hub.
        const hiddenIds = ctx.readHiddenProjectIds();
        if (hiddenIds.delete(id)) {
            ctx.writeHiddenProjectIds(hiddenIds);
        }
}

export function storedToEntryExtracted(ctx: MobileProjectsServiceContext, stored: StoredMobileProject, pinnedIds: Set<string>): MobileProjectEntry {
        return {
            id: stored.id,
            name: stored.name,
            color: stored.color,
            branch: stored.branch,
            status: stored.status,
            task: stored.task,
            progress: stored.progress,
            agents: stored.agents,
            lastActive: stored.lastActive,
            lastActiveAt: stored.lastActiveAt,
            tokens: stored.tokens,
            cost: stored.cost,
            pinned: ctx.isPinned(stored.id, pinnedIds, stored.pinned),
            uri: stored.uri ? new URI(stored.uri) : undefined,
            isCurrent: false,
        };
}

export function uniqueCopyNameExtracted(ctx: MobileProjectsServiceContext, base: string, existingNames: string[]): string {
        const trimmed = base.trim() || nls.localize('qaap/mobileProjects/untitled', 'Project');
        if (!existingNames.includes(trimmed)) {
            return trimmed;
        }
        let i = 2;
        while (existingNames.includes(`${trimmed} (${i})`)) {
            i++;
        }
        return `${trimmed} (${i})`;
}

