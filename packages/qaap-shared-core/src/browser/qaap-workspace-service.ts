// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable, interfaces } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { CollaborationWorkspaceService } from '@theia/collaboration/lib/browser/collaboration-workspace-service';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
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

@injectable()
export class QaapWorkspaceService extends CollaborationWorkspaceService {

    protected skippedMostRecentWorkspace = false;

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
        await super.doInit();
        markQaapBootMilestone('workspace-ready');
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
        return super.getDefaultWorkspaceUri();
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
     */
    protected override async setWorkspace(workspaceStat: FileStat | undefined): Promise<void> {
        if (!workspaceStat && !this._workspace && this.skippedMostRecentWorkspace) {
            this.setURLFragment('');
            this.updateTitle();
            await this.updateWorkspace();
            return;
        }
        await super.setWorkspace(workspaceStat);
        if (isQaapTaskWorktreeCwd(workspaceStat?.resource.path.toString())) {
            // Upstream just recorded the task worktree as the backend's most recent workspace.
            this.setMostRecentlyUsedWorkspace();
        }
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
