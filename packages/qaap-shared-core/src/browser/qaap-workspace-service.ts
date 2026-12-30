// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable, interfaces } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { CollaborationWorkspaceService } from '@theia/collaboration/lib/browser/collaboration-workspace-service';
import { WorkspaceInput, WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { fetchQaapAuthSession } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { safeUserIdSegment, tenantSegmentKey } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    QAAP_HOSTED_USERS_ROOT,
    QAAP_LAST_WORKSPACE_URI_KEY,
    parseQaapShortUrlPath,
    qaapHostedCloneOfPath,
    toQaapWorkspaceUrlPath,
} from '@theia/qaap-adapters/lib/common/qaap-workspace-url-path';
import { peekPreferDesktopIde } from '../common/qaap-mobile-work-surface-preference';
import { isQaapTaskWorktreeCwd, readQaapWorktreeOrigin } from '../common/qaap-worktree-workspace';
import { markQaapBootMilestone } from './qaap-boot-marks';

/**
 * Lets the Work Hub open the IDE on a project without reloading the page.
 *
 * Upstream `WorkspaceService.open` always reloads (`reloadWindow`), even when the page has no
 * workspace yet. On a desktop the Work Hub runs at `/` without a workspace, so the first click on
 * the IDE tab paid a full reload: modules, backend connection and plugin host again (prod
 * 2026-10-06: tree ~22 s after the click).
 * Extends the collaboration subclass, which upstream already binds as the `WorkspaceService` and
 * which switches workspaces in place the same way (`setHostWorkspace`).
 */
/** Window-title name of the project the Work Hub pinned, from its root folder. */
export namespace QaapWindowTitleRootName {
    export function fromHubProjectRoot(root: URI | undefined): string | undefined {
        const name = root?.path.base;
        return name ? name : undefined;
    }
}

/** A short address `/{owner}/{repo}` of a hosted clone. */
interface QaapShortUrlPathParts {
    readonly owner: string;
    readonly repo: string;
}

@injectable()
export class QaapWorkspaceService extends CollaborationWorkspaceService {

    protected skippedMostRecentWorkspace = false;

    /** The signed-in GitHub login, once answered. Hosted clones are addressed by it (see {@link workspaceUrlPath}). */
    protected signedInLogin: string | undefined;
    protected signedInLoginRequest: Promise<string | undefined> | undefined;
    /** Bumped when the session changes, so an answer to an older session never overwrites the current one. */
    protected signedInGeneration = 0;
    /**
     * The short address this page resolved to a hosted clone, with the clone's long path. While the fragment still is
     * that short address, the page keeps it without a session request (see {@link isResolvedShortAddress}).
     */
    protected resolvedShortUrl: { readonly short: string; readonly clonePath: string } | undefined;

    /** The last session request failed (timeout, server error), as opposed to answering "signed out". */
    protected signedInLoginFailed = false;
    /** The page's short address could not be resolved because the session failed: it stays, so a reload tries again. */
    protected keepsUnresolvedShortUrl = false;

    /** Project root the Work Hub pinned (`QaapProjectBootstrapService.hubPinnedWorkspaceRoot`), if any. */
    protected hubProjectRoot: URI | undefined;

    /**
     * Makes the window title name the Work Hub project instead of the open workspace; `undefined`
     * restores the workspace name.
     */
    setHubProjectRoot(root: URI | undefined): void {
        this.hubProjectRoot = root;
        this.updateTitle();
    }

    protected override updateTitle(): void {
        super.updateTitle();
        const hubRootName = QaapWindowTitleRootName.fromHubProjectRoot(this.hubProjectRoot);
        if (hubRootName) {
            this.windowTitleService.update({ rootName: hubRootName });
        }
    }

    protected override async doInit(): Promise<void> {
        if (typeof window !== 'undefined') {
            window.addEventListener('qaap-auth-session-changed', this.forgetSignedInLogin);
        }
        await super.doInit();
        markQaapBootMilestone('workspace-ready');
    }

    /** A session change (sign-in, sign-out, another account) makes the known login stale: asked again when needed. */
    protected forgetSignedInLogin = (): void => {
        this.signedInLogin = undefined;
        this.signedInLoginRequest = undefined;
        this.signedInGeneration++;
    };

    /**
     * The signed-in login from `/auth/session` (`undefined` when signed out). Errors propagate: {@link loadSignedInLogin}
     * retries a failed request. Overridable, so tests answer without a server.
     */
    protected async fetchSignedInLogin(): Promise<string | undefined> {
        const session = await fetchQaapAuthSession();
        return session.signedIn ? session.user?.login : undefined;
    }

    /**
     * The signed-in login, asked once per session and shared by concurrent callers. Resolves `undefined` when signed out
     * or when the session cannot be read. Never rejects. Waits as long as the request does: there is no extra timeout.
     */
    protected loadSignedInLogin(): Promise<string | undefined> {
        if (this.signedInLogin) {
            return Promise.resolve(this.signedInLogin);
        }
        if (!this.signedInLoginRequest) {
            const generation = this.signedInGeneration;
            const request = this.requestSignedInLogin().then(login => {
                if (generation === this.signedInGeneration) {
                    this.signedInLogin = login;
                    this.signedInLoginRequest = undefined;
                }
                return login;
            });
            this.signedInLoginRequest = request;
        }
        return this.signedInLoginRequest;
    }

    /** One session request, retried once when it fails (threw). Never rejects. */
    protected async requestSignedInLogin(): Promise<string | undefined> {
        this.signedInLoginFailed = false;
        try {
            return await this.fetchSignedInLogin();
        } catch {
            // A failed request is asked once more before giving up.
        }
        try {
            return await this.fetchSignedInLogin();
        } catch {
            this.signedInLoginFailed = true;
            return undefined;
        }
    }

    /**
     * The address of `workspacePath` for this page: an exact hosted clone of the signed-in user becomes `/{owner}/{repo}`,
     * everything else (other logins, unknown login, subfolders, desktop and task worktree paths) stays as it is. A clone
     * that this page resolved from its own short address keeps that short address even while the login is unknown.
     */
    workspaceUrlPath(workspacePath: string): string {
        const clone = qaapHostedCloneOfPath(workspacePath);
        if (!clone) {
            return workspacePath;
        }
        const short = `/${clone.owner}/${clone.repo}`;
        if (this.isResolvedShortAddress(workspacePath, short)) {
            return short;
        }
        const login = this.signedInLogin;
        if (!login || tenantSegmentKey(clone.login) !== tenantSegmentKey(login)) {
            return workspacePath;
        }
        return short;
    }

    /**
     * Whether the fragment is still exactly the short address `short`, and this page resolved it to the clone at
     * `workspacePath`. Then nothing needs the login: the address stays short.
     */
    protected isResolvedShortAddress(workspacePath: string, short: string): boolean {
        const resolved = this.resolvedShortUrl;
        return !!resolved
            && resolved.short === short
            && resolved.clonePath === workspacePath.replace(/\/+$/, '')
            && this.currentFragmentPath() === short;
    }

    /**
     * A desktop Work Hub at `/` (no hash, no IDE choice in this tab) starts without a workspace.
     *
     * Upstream falls back to the backend's most recently used workspace, a value shared by every
     * page of the backend process. The hub never shows that workspace, yet it made the page "opened",
     * so the IDE tab on the project the hub shows took the reload path unless both happened to be
     * the same repository. Without it the IDE opens the hub's project in place
     * ({@link openWithoutReload}). The IDE surface (F5 keeps the hash) and mobile keep upstream.
     *
     * Mobile keeps the lookup on purpose: it has no IDE to open in place, and the restored workspace
     * is the hub's "Active workspace" row (`isCurrent`), which a tap re-enters without a reload
     * and which the Agents surface persistence (`persistWorkHubSurfacePreference`) keys on. Its
     * cost is kept off the first paint instead: the mobile Work Hub paints before `ready`
     * (`MobileShellWorkHubBootstrapController`).
     */
    protected override async getDefaultWorkspaceUri(): Promise<string | undefined> {
        if (this.startsHubWithoutWorkspace()) {
            this.skippedMostRecentWorkspace = true;
            // Not opened, but still a project the hub can list: a backend started on a folder must not greet a new
            // tab with "No projects yet" (see {@link skippedDefaultWorkspace}). A plain lookup, nothing is opened.
            this.skippedDefaultWorkspaceUri = Promise.resolve(this.server.getMostRecentlyUsedWorkspace()).catch(() => undefined);
            return undefined;
        }
        const shortPath = this.shortUrlPathFromHash();
        if (!shortPath) {
            return super.getDefaultWorkspaceUri();
        }
        const clone = await this.resolveShortUrlClone(shortPath);
        if (clone) {
            return clone;
        }
        // Not a clone of this user: the path is a folder only when that folder exists. Otherwise upstream would open
        // the backend's most recent workspace (another project, silently) because the URI does not exist (see doInit).
        const folder = await super.getDefaultWorkspaceUri();
        if (folder && await this.toFileStat(folder)) {
            return folder;
        }
        // Nothing opens because of this address: the backend's most recent workspace must survive for its other pages.
        this.skippedMostRecentWorkspace = true;
        this.keepsUnresolvedShortUrl = this.signedInLoginFailed;
        return undefined;
    }

    /** The `{owner}/{repo}` short address of the fragment, or `undefined` when the fragment is not one. */
    protected shortUrlPathFromHash(): QaapShortUrlPathParts | undefined {
        if (window.location.hash.length <= 1) {
            return undefined;
        }
        try {
            return parseQaapShortUrlPath(decodeURI(window.location.hash.substring(1)));
        } catch {
            return undefined;
        }
    }

    /**
     * The hosted clone behind a short address, as a file URI string, or `undefined` when there is none. The remembered
     * workspace of this device comes first (no session request); then the signed-in user's clone
     * `/workspace/repos/users/{segment}/{owner}/{repo}`, where the segment is the tenant key of the login, then its
     * plain segment.
     */
    protected async resolveShortUrlClone(shortPath: QaapShortUrlPathParts): Promise<string | undefined> {
        const remembered = this.rememberedShortUrlClone(shortPath);
        if (remembered && await this.toValidRoot(remembered)) {
            return this.recordResolvedShortUrl(shortPath, remembered);
        }
        const login = await this.loadSignedInLogin();
        if (!login) {
            return undefined;
        }
        for (const segment of new Set([tenantSegmentKey(login), safeUserIdSegment(login)])) {
            const uri = new URI().withScheme('file').withPath(`${QAAP_HOSTED_USERS_ROOT}/${segment}/${shortPath.owner}/${shortPath.repo}`);
            if (await this.toValidRoot(uri)) {
                return this.recordResolvedShortUrl(shortPath, uri);
            }
        }
        return undefined;
    }

    /** The remembered workspace of this device, when it is an exact hosted clone of the short address. */
    protected rememberedShortUrlClone(shortPath: QaapShortUrlPathParts): URI | undefined {
        if (typeof window === 'undefined') {
            return undefined;
        }
        try {
            const value = window.localStorage.getItem(QAAP_LAST_WORKSPACE_URI_KEY);
            if (!value || !value.startsWith('file:')) {
                return undefined;
            }
            const uri = new URI(value);
            const path = uri.path.toString();
            const matches = !!qaapHostedCloneOfPath(path) && toQaapWorkspaceUrlPath(path) === `/${shortPath.owner}/${shortPath.repo}`;
            return matches ? uri : undefined;
        } catch {
            return undefined;
        }
    }

    protected recordResolvedShortUrl(shortPath: QaapShortUrlPathParts, uri: URI): string {
        this.resolvedShortUrl = { short: `/${shortPath.owner}/${shortPath.repo}`, clonePath: uri.path.toString() };
        return uri.toString();
    }

    protected skippedDefaultWorkspaceUri: Promise<string | undefined> | undefined;

    /**
     * The backend's most recently used workspace (the folder it was started on, for a fresh backend) when this page
     * started the hub without opening it; undefined otherwise. The hub lists it as a recent project.
     */
    async skippedDefaultWorkspace(): Promise<string | undefined> {
        return this.skippedDefaultWorkspaceUri ? this.skippedDefaultWorkspaceUri : undefined;
    }

    /**
     * Upstream records "no workspace" as the backend's most recent one; after a skipped default that
     * would clear it for every other page of the backend (a phone loading `/` next).
     *
     * A hosted clone opens at once. Its short address needs the login: when the login is still unknown, it is asked for
     * in the background and the address is rewritten when it answers (see {@link shortenWhenLoginAnswers}).
     */
    protected override async setWorkspace(workspaceStat: FileStat | undefined): Promise<void> {
        if (!workspaceStat && !this._workspace && this.skippedMostRecentWorkspace) {
            if (!this.keepsUnresolvedShortUrl) {
                this.setURLFragment('');
            }
            this.updateTitle();
            await this.updateWorkspace();
            return;
        }
        await super.setWorkspace(workspaceStat);
        if (isQaapTaskWorktreeCwd(workspaceStat?.resource.path.toString())) {
            // Upstream just recorded the task worktree as the backend's most recent workspace.
            this.setMostRecentlyUsedWorkspace();
        }
        this.shortenWhenLoginAnswers(workspaceStat);
    }

    /**
     * Asks for the login in the background when the open workspace is a hosted clone whose address is not short yet.
     * Never awaited: the caller does not wait for the session.
     */
    protected shortenWhenLoginAnswers(workspace: FileStat | undefined): void {
        const resource = workspace?.resource;
        if (!resource || this.signedInLogin !== undefined) {
            return;
        }
        const path = resource.path.toString();
        const clone = qaapHostedCloneOfPath(path);
        if (!clone || this.isResolvedShortAddress(path, `/${clone.owner}/${clone.repo}`)) {
            return;
        }
        this.loadSignedInLogin()
            .then(login => this.shortenResolvedWorkspace(resource, login))
            .catch(() => undefined);
    }

    /**
     * Rewrites the address of the open clone once its login is known. Only while the workspace is still `resource` and
     * the fragment still names that same workspace: a user who navigated or switched workspace meanwhile keeps theirs.
     */
    protected shortenResolvedWorkspace(resource: URI, login: string | undefined): void {
        if (!login || typeof window === 'undefined') {
            return;
        }
        if (this._workspace?.resource.toString() !== resource.toString()) {
            return;
        }
        const path = resource.path.toString();
        const fragment = this.currentFragmentPath();
        if (!fragment || toQaapWorkspaceUrlPath(fragment) !== toQaapWorkspaceUrlPath(path)) {
            return;
        }
        this.setURLFragment(path);
    }

    /**
     * Writes the address of the open workspace. A short address replaces an old long entry of the same workspace (a long
     * link that just opened), so Back does not return to it; every other change is the upstream one.
     */
    protected override setURLFragment(workspacePath: string): void {
        const target = this.workspaceUrlPath(workspacePath);
        const current = this.currentFragmentPath();
        if (target !== workspacePath && current !== undefined && current !== target
            && toQaapWorkspaceUrlPath(current) === toQaapWorkspaceUrlPath(target)) {
            window.location.replace(`#${encodeURI(target)}`);
            return;
        }
        super.setURLFragment(target);
    }

    /** The decoded fragment path, or `undefined` when the fragment names none. */
    protected currentFragmentPath(): string | undefined {
        const hash = window.location.hash;
        if (hash.length <= 1) {
            return undefined;
        }
        try {
            return decodeURI(hash.substring(1));
        } catch {
            return undefined;
        }
    }

    protected override openNewWindow(workspacePath: string, options?: WorkspaceInput): void {
        super.openNewWindow(this.workspaceUrlPath(workspacePath), options);
    }

    /**
     * A task worktree is temporary and belongs to its repository's card: another page of this backend (a phone
     * loading `/`) must restore the repository, never the worktree this tab has open.
     */
    protected override setMostRecentlyUsedWorkspace(): void {
        const cwd = this._workspace?.resource.path.toString();
        if (!isQaapTaskWorktreeCwd(cwd)) {
            super.setMostRecentlyUsedWorkspace();
            return;
        }
        const origin = readQaapWorktreeOrigin(cwd);
        if (origin && !this.isRemoteSession()) {
            this.server.setMostRecentlyUsedWorkspace(FileUri.create(origin).toString());
        }
    }

    /**
     * Theia's `environment.electron.is()` sniffs the user agent, so a browser that is itself built on Electron (the
     * T3 Code preview pane, other embedded webviews) looks like the desktop app. The desktop-only unload veto
     * ("Set workspace root as most recently used") then cancelled every reload and navigation of the web app
     * (`beforeunload` + `preventDefault`, no dialog without user activation). Only the real desktop shell, whose
     * preload exposes `electronTheiaCore`, keeps the upstream Electron behaviour; any browser records the most recent
     * workspace fire-and-forget on stop, as upstream does for browsers.
     */
    override onWillStop(): ReturnType<WorkspaceService['onWillStop']> {
        return isQaapDesktopShell() ? super.onWillStop() : undefined;
    }

    override onStop(): void {
        if (isQaapDesktopShell()) {
            super.onStop();
            return;
        }
        this.setMostRecentlyUsedWorkspace();
    }

    protected startsHubWithoutWorkspace(): boolean {
        return window.location.hash.length <= 1 && !peekPreferDesktopIde() && !matchesMobileOneColumnLayout();
    }

    /**
     * Makes the directory `uri` the workspace of this page in place and resolves `true`.
     *
     * Only while no workspace is open: nothing workspace-scoped (editors, terminals, folder
     * preferences, plugin host) exists yet, and the explorer, preferences and SCM follow
     * `onWorkspaceChanged`. Switching from one open workspace to another still needs the upstream
     * reload, so this resolves `false` then, and when `uri` is not an existing directory.
     */
    async openWithoutReload(uri: URI): Promise<boolean> {
        await this.ready;
        if (this.opened) {
            return false;
        }
        const stat = await this.toFileStat(uri);
        if (!stat?.isDirectory || this.opened) {
            return false;
        }
        await this.setWorkspace(stat);
        // Upstream fires this only for workspace files; listeners such as the workspace-scoped
        // layout storage otherwise keep the "no workspace" state they read at startup.
        this.onWorkspaceLocationChangedEmitter.fire(stat);
        return true;
    }
}

/** The real Qaap desktop app: its preload exposes `electronTheiaCore` (a browser built on Electron does not). */
export function isQaapDesktopShell(): boolean {
    return typeof window !== 'undefined' && typeof (window as { electronTheiaCore?: unknown }).electronTheiaCore !== 'undefined';
}

/** Binds {@link QaapWorkspaceService} as the single workspace service, also behind the collaboration binding. */
export function bindQaapWorkspaceService(bind: interfaces.Bind, rebind: interfaces.Rebind, isBound: interfaces.IsBound): void {
    bind(QaapWorkspaceService).toSelf().inSingletonScope();
    if (isBound(CollaborationWorkspaceService)) {
        rebind(CollaborationWorkspaceService).toService(QaapWorkspaceService);
    }
    rebind(WorkspaceService).toService(QaapWorkspaceService);
}
