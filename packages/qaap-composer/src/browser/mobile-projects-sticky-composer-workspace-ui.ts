// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { nls } from '@theia/core/lib/common/nls';
import { isOSX } from '@theia/core/lib/common/os';
import {
    QAAP_GIT_REVIEW_API_PATH,
    isQaapGitReviewMissingRootError,
    isQaapGitReviewNotRepoError,
    readQaapGitReviewErrorBody,
    type QaapGitBranchesResponse,
    type QaapGitChangesResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { qaapAddProjectActions } from '@theia/qaap-shared-core/lib/browser/qaap-add-project-actions';
import { peekPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { attachSheetListEdgeFades } from './mobile-projects-sticky-composer-sheet-edge-fades';
import { createComposerWorkspaceSheetNavGroup, type ComposerWorkspaceSheetNavKind } from './qaap-sticky-composer-workspace-bar';
import {
    isWorkHubHeaderProjectPopoverAnchor,
    markStickyComposerPopoverAnchor,
    mountStickyComposerBottomSheet,
    mountStickyComposerSheetPopover,
    scheduleStickyComposerPopoverPosition,
    shouldUseStickyComposerPopover,
    type StickyComposerPopoverAlign,
} from '@theia/qaap-transcript/lib/browser/qaap-sticky-composer-popover';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import type { MobileProjectsTranscriptComposerUi } from './mobile-projects-transcript-composer-ui';
import type { MobileProjectsTranscriptStickyComposerUi } from './mobile-projects-transcript-sticky-composer-ui';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { QaapRunNewTasksOnDefault } from '@theia/qaap-shared-core/lib/browser/qaap-run-new-tasks-on-default';
import { QaapRunInProjectChoice, type QaapRunInProjectChoiceValue } from '@theia/qaap-shared-core/lib/browser/qaap-run-in-project-choice';
import {
    closeComposerBranchSheetMenu,
    COMPOSER_BRANCH_SHEET_ROW_SELECTOR,
    copyComposerBranchName,
    createComposerBranchSheetRow,
    findComposerBranchSheetRow,
    indexComposerBranchSheetRow,
    updateComposerBranchSheetRowUncommittedChanges,
} from './qaap-composer-branch-sheet-row';

export interface MobileProjectsStickyComposerWorkspaceHost {
composerWorkspaceBranchByProjectId: Map<string, string>;
preparedCwdByProjectId: Map<string, string>;
projects: MobileProjectEntry[];
agentsHubSelectedProjectId: string | undefined;
agentsHubShellActive: boolean;
agentsHubInlineActive: boolean;
transcriptOpenProject: MobileProjectEntry | undefined;
stickyComposerWorkspaceSheet: HTMLElement | undefined;
transcriptComposerHost: HTMLElement | undefined;
transcriptComposerProject: MobileProjectEntry | undefined;
transcriptComposerSummary: import('@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client').QaapAgentConversationSummaryDTO | undefined;
projectsService: MobileProjectsService;
delegate: { onProjectsChanged?: () => void };
transcriptComposerUi: MobileProjectsTranscriptComposerUi;
transcriptStickyComposerUi: MobileProjectsTranscriptStickyComposerUi;
conversationIndexUi: import('@theia/qaap-shared-core/lib/browser/mobile-projects-conversation-index-ui').MobileProjectsConversationIndexUi;
render(): void;
renderAgentsHubExecutionShell(): void;
openProject(project: MobileProjectEntry): Promise<void>;
openAgentsHubInlineTranscript(
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
): Promise<void>;
onNewClick(): Promise<void>;
activateAgentsHubProject(project: MobileProjectEntry): Promise<void>;
/** The idle New chat composer scoped to `project` (what the sidebar's "New task" opens). */
openEmptyMobileChatSheet?(project: MobileProjectEntry): Promise<void>;
stickyComposerRenderUi: import('./mobile-projects-sticky-composer-render-ui').MobileProjectsStickyComposerRenderUi;
stickyComposerSheetsUi: import('./mobile-projects-sticky-composer-sheets-ui').MobileProjectsStickyComposerSheetsUi;
cloudHandoff?: QaapCloudHandoffService;
syncCloudHandoffNewTaskChip?(): void;
}

/** Where a new composer task runs: the project's working tree, an isolated git worktree, or Qaaq cloud. */
export type QaapComposerWorkspaceDestination = 'local' | 'worktree' | 'cloud' | 'device';

export type ComposerWorkspaceSheetOpenIntent = 'toggle' | 'switch';

export class MobileProjectsStickyComposerWorkspaceUi {
    private workspaceSheetAnchor: HTMLElement | undefined;
    private workspacePopoverCleanup: (() => void) | undefined;
    private workspacePopoverAlign: StickyComposerPopoverAlign = 'start';
    /** Session-only "Run in" choice per project — resets to the current workspace on reload. */
    private readonly workspaceDestinationByProjectId = new Map<string, QaapComposerWorkspaceDestination>();
    /**
     * Session-only "Run in <computer>" choice per project (web): the linked computer a new task is sent to, or `undefined`
     * for an explicit Cloud. Without a choice the browser's "Run new tasks on" default applies.
     */
    private readonly workspaceDeviceIdByProjectId = new Map<string, string | undefined>();
    /** The last "Run in" choice per project, kept in this browser (web only) so a reopened app still runs there. */
    private readonly runInChoice = new QaapRunInProjectChoice();
    /** Prevents duplicate delete requests while an optimistic removal is in flight. */
    private readonly deletingComposerWorkspaceBranches = new Set<string>();
    /** Branches removed in this tab session — filtered out of subsequent sheet loads. */
    private readonly deletedComposerWorkspaceBranchesByProjectId = new Map<string, Set<string>>();
    /** Uncommitted file count for the current branch, refreshed whenever its sheet opens. */
    private readonly composerWorkspaceUncommittedChangeCountByProjectId = new Map<string, number>();

    /** The branch chip also refreshes automatically. Only an explicit checkout pins the next chat. */
    readonly manualBranchProjects = new Set<string>();

    constructor(protected readonly host: MobileProjectsStickyComposerWorkspaceHost) { }

    resolveComposerWorkspaceDestination(project: MobileProjectEntry): QaapComposerWorkspaceDestination {
        if (this.resolveComposerWorkspaceDeviceId(project)) {
            return 'device';
        }
        if (this.host.cloudHandoff?.isAvailable() && this.host.cloudHandoff.newTaskTarget(project.id) === 'cloud') {
            return 'cloud';
        }
        const stored = this.workspaceDestinationByProjectId.get(project.id);
        return stored === 'worktree' ? 'worktree' : 'local';
    }

    /**
     * On the web, with linked computers listed, a task runs in Qaaq cloud unless a computer or a local place was picked:
     * "Cloud" is the default there. The submit itself is unchanged (the web is the cloud already).
     */
    isWebCloudDefault(project: MobileProjectEntry): boolean {
        const handoff = this.host.cloudHandoff;
        return !!handoff && !handoff.isAvailable() && this.hasWebDeviceList()
            && !this.workspaceDestinationByProjectId.has(project.id) && !this.resolveComposerWorkspaceDeviceId(project);
    }

    /** Whether the web lists the owner's computers in the "Run in" sheet (the cloud answered and at least one is linked). */
    protected hasWebDeviceList(): boolean {
        const handoff = this.host.cloudHandoff;
        return !!handoff && !handoff.isAvailable() && handoff.areDevicesAvailable() && handoff.listDevices().length > 0;
    }

    /**
     * The linked computer the project's next task goes to, while it is still online. An offline or vanished computer reads
     * as "not chosen" here (the pill shows Cloud); {@link takeComposerWorkspaceDeviceForSubmit} reports that at submit.
     */
    resolveComposerWorkspaceDeviceId(project: MobileProjectEntry): string | undefined {
        const deviceId = this.chosenDeviceId(project);
        if (!deviceId || !this.hasWebDeviceList()) {
            return undefined;
        }
        return this.host.cloudHandoff?.listDevices().find(device => device.id === deviceId && device.online)?.id;
    }

    /** The computer the project's task was chosen for (even when offline now): the explicit pick, else the browser default. */
    protected chosenDeviceId(project: MobileProjectEntry): string | undefined {
        if (this.workspaceDeviceIdByProjectId.has(project.id)) {
            return this.workspaceDeviceIdByProjectId.get(project.id);
        }
        if (this.workspaceDestinationByProjectId.has(project.id)) {
            return undefined;
        }
        const saved = this.readSavedRunInChoice(project);
        if (saved) {
            this.workspaceDeviceIdByProjectId.set(project.id, saved.deviceId);
            return saved.deviceId;
        }
        return QaapRunNewTasksOnDefault.read();
    }

    /** The project's choice kept in this browser. Only the web keeps it: the desktop never picks a computer for a task. */
    protected readSavedRunInChoice(project: MobileProjectEntry): QaapRunInProjectChoiceValue | undefined {
        const handoff = this.host.cloudHandoff;
        return handoff && !handoff.isAvailable() ? this.runInChoice.read(project.id) : undefined;
    }

    /** Remembers the "Run in" pick of a project for this session and, on the web, in this browser. */
    protected rememberRunInDeviceChoice(projectId: string, deviceId: string | undefined): void {
        this.workspaceDeviceIdByProjectId.set(projectId, deviceId);
        if (this.host.cloudHandoff && !this.host.cloudHandoff.isAvailable()) {
            this.runInChoice.write(projectId, deviceId);
        }
    }

    /** The name of the computer the project's next task goes to, when one is chosen and online. */
    resolveComposerWorkspaceDeviceName(project: MobileProjectEntry): string | undefined {
        const deviceId = this.resolveComposerWorkspaceDeviceId(project);
        return deviceId ? this.host.cloudHandoff?.listDevices().find(device => device.id === deviceId)?.deviceName : undefined;
    }

    /**
     * At submit: the computer the task goes to (`undefined` for Cloud or the workspace). A chosen computer that went away
     * is never replaced silently: `'lost'` is returned, the choice is dropped, and the caller shows why and keeps the draft.
     */
    takeComposerWorkspaceDeviceForSubmit(project: MobileProjectEntry): string | 'lost' | undefined {
        const chosen = this.chosenDeviceId(project);
        if (!chosen) {
            return undefined;
        }
        const online = this.resolveComposerWorkspaceDeviceId(project);
        if (online) {
            return online;
        }
        // The task falls back to Cloud from now on (what the pill shows), and the caller says so; a computer that is no
        // longer linked also stops being the browser's default.
        this.workspaceDeviceIdByProjectId.set(project.id, undefined);
        if (!this.host.cloudHandoff?.listDevices().some(device => device.id === chosen)) {
            QaapRunNewTasksOnDefault.write(undefined);
            this.runInChoice.forget(project.id);
        }
        return 'lost';
    }

    resolveComposerWorkspaceDestinationLabel(project: MobileProjectEntry): string {
        const deviceName = this.resolveComposerWorkspaceDeviceName(project);
        if (deviceName) {
            return deviceName;
        }
        const destination = this.resolveComposerWorkspaceDestination(project);
        if (destination === 'cloud' || this.isWebCloudDefault(project)) {
            return nls.localize('qaap/handoff/target/cloud', 'Cloud');
        }
        return destination === 'worktree'
            ? nls.localize('qaap/composerWorkspace/destinationWorktree', 'New Worktree')
            : nls.localize('qaap/composerWorkspace/destinationCurrentWorkspace', 'Current workspace');
    }

    resolveComposerWorkspaceDestinationIconClass(project: MobileProjectEntry): string {
        const destination = this.resolveComposerWorkspaceDestination(project);
        if (destination === 'device') {
            return 'codicon-device-desktop';
        }
        if (destination === 'cloud' || this.isWebCloudDefault(project)) {
            return 'codicon-cloud';
        }
        return destination === 'worktree'
            ? 'codicon-repo-forked'
            : 'codicon-repo';
    }

    closeComposerWorkspaceSheet(): void {
        closeComposerBranchSheetMenu();
        this.workspacePopoverCleanup?.();
        this.workspacePopoverCleanup = undefined;
        if (this.workspaceSheetAnchor) {
            markStickyComposerPopoverAnchor(this.workspaceSheetAnchor, false);
            this.workspaceSheetAnchor = undefined;
        }
        if (this.host.stickyComposerWorkspaceSheet) {
            this.host.stickyComposerWorkspaceSheet.remove();
            this.host.stickyComposerWorkspaceSheet = undefined;
        }
    }

    protected shouldUseWorkspacePopover(anchor?: HTMLElement): anchor is HTMLElement {
        return shouldUseStickyComposerPopover(anchor);
    }

    /** Every workspace popover opens from its trigger's left edge, below it (or above when it does not fit). */
    protected resolveWorkspacePopoverAlign(_anchor?: HTMLElement): StickyComposerPopoverAlign {
        return 'start';
    }

    protected shouldToggleCloseComposerWorkspaceSheet(
        anchor: HTMLElement | undefined,
        intent: ComposerWorkspaceSheetOpenIntent,
    ): boolean {
        return intent === 'toggle'
            && this.shouldUseWorkspacePopover(anchor)
            && this.workspaceSheetAnchor === anchor
            && !!this.host.stickyComposerWorkspaceSheet;
    }

    protected appendComposerWorkspaceSheetNavIfHeader(
        panel: HTMLElement,
        project: MobileProjectEntry,
        active: ComposerWorkspaceSheetNavKind,
        transcriptOverlay: boolean,
        anchor?: HTMLElement,
    ): void {
        if (anchor?.dataset.workspaceControl || !isWorkHubHeaderProjectPopoverAnchor(anchor)) {
            return;
        }
        const header = panel.querySelector('.theia-mobile-sticky-composer-sheet-header');
        const nav = createComposerWorkspaceSheetNavGroup({
            active,
            destinationIconClass: this.resolveComposerWorkspaceDestinationIconClass(project),
            onSelect: kind => {
                if (kind === active) {
                    return;
                }
                const intent: ComposerWorkspaceSheetOpenIntent = 'switch';
                switch (kind) {
                    case 'project':
                        this.openComposerWorkspaceProjectSheet(project, transcriptOverlay, anchor, intent);
                        break;
                    case 'branch':
                        this.openComposerWorkspaceBranchSheet(project, transcriptOverlay, anchor, intent);
                        break;
                    case 'destination':
                        this.openComposerWorkspaceDestinationSheet(project, transcriptOverlay, anchor, intent);
                        break;
                }
            },
        });
        if (header) {
            header.after(nav);
        } else {
            panel.prepend(nav);
        }
    }

    protected syncWorkspacePopoverPosition(): void {
        const root = this.host.stickyComposerWorkspaceSheet;
        const anchor = this.workspaceSheetAnchor;
        if (!root?.classList.contains('qaap-sticky-composer-sheet-popover') || !anchor) {
            return;
        }
        scheduleStickyComposerPopoverPosition(root, anchor, this.workspacePopoverAlign);
    }

    protected mountComposerWorkspaceSheetPresentation(
        panel: HTMLElement,
        options: {
            readonly transcriptOverlay: boolean;
            readonly anchor?: HTMLElement;
            readonly align?: StickyComposerPopoverAlign;
            readonly variant?: 'project' | 'branch';
        },
    ): void {
        const onClose = (): void => { this.host.stickyComposerSheetsUi.closeStickyComposerSheets(); };
        this.workspacePopoverAlign = options.align ?? 'start';
        if (this.shouldUseWorkspacePopover(options.anchor)) {
            const modifierClasses = options.variant === 'branch'
                ? ['theia-mod-branch-sheet']
                : ['theia-mod-project-sheet'];
            const mounted = mountStickyComposerSheetPopover(panel, {
                anchor: options.anchor,
                onClose,
                align: this.workspacePopoverAlign,
                transcriptOverlay: options.transcriptOverlay,
                modifierClasses,
            });
            // The workspace popovers keep 16px from the viewport edges, as the picker does.
            mounted.root.dataset.viewportInset = '16';
            document.body.append(mounted.root);
            this.host.stickyComposerWorkspaceSheet = mounted.root;
            this.workspaceSheetAnchor = options.anchor;
            this.workspacePopoverCleanup = mounted.cleanup;
            scheduleStickyComposerPopoverPosition(mounted.root, options.anchor, this.workspacePopoverAlign);
            return;
        }
        const sheet = mountStickyComposerBottomSheet(panel, {
            sheetClassName: options.transcriptOverlay
                ? 'theia-mobile-sticky-composer-sheet theia-mod-workspace theia-mod-transcript-overlay'
                : 'theia-mobile-sticky-composer-sheet theia-mod-workspace',
            onClose,
        });
        document.body.append(sheet);
        this.host.stickyComposerWorkspaceSheet = sheet;
    }

    protected createComposerWorkspaceSheetHeader(
        titleText: string,
        onClose: () => void,
        valueText?: string,
    ): HTMLElement {
        const header = document.createElement('header');
        header.className = 'theia-mobile-sticky-composer-sheet-header';
        const title = document.createElement('h2');
        const label = document.createElement('span');
        label.className = 'theia-mobile-sticky-composer-sheet-header-label';
        label.textContent = titleText;
        title.append(label);
        const trimmedValue = valueText?.trim();
        if (trimmedValue) {
            const value = document.createElement('span');
            value.className = 'theia-mobile-sticky-composer-sheet-header-value';
            value.textContent = trimmedValue;
            title.append(value);
            title.setAttribute('aria-label', `${titleText} ${trimmedValue}`);
        }
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'theia-mobile-sticky-composer-sheet-close codicon codicon-close';
        close.title = nls.localize('qaap/mobileAgentComposer/close', 'Close');
        close.setAttribute('aria-label', close.title);
        close.addEventListener('click', onClose);
        header.append(title, close);
        return header;
    }

    resolveComposerWorkspaceBranch(project: MobileProjectEntry): string {
        return this.host.composerWorkspaceBranchByProjectId.get(project.id)
            ?? project.branch
            ?? this.host.projectsService.getCurrentWorkspaceBranch()
            ?? 'main';
    }
    async refreshComposerWorkspaceBranch(project: MobileProjectEntry): Promise<string> {
        const cwd = this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id);
        if (!cwd) {
            return this.resolveComposerWorkspaceBranch(project);
        }
        try {
            const params = new URLSearchParams({ root: cwd });
            const response = await fetch(`${QAAP_GIT_REVIEW_API_PATH}/changes?${params.toString()}`, {
                credentials: 'include',
                cache: 'no-store',
            });
            if (!response.ok) {
                return this.resolveComposerWorkspaceBranch(project);
            }
            const payload = await response.json() as QaapGitChangesResponse;
            if (Array.isArray(payload.files)) {
                this.composerWorkspaceUncommittedChangeCountByProjectId.set(project.id, payload.files.length);
            }
            if (payload.branch) {
                this.host.composerWorkspaceBranchByProjectId.set(project.id, payload.branch);
                return payload.branch;
            }
        } catch {
            /* optional */
        }
        return this.resolveComposerWorkspaceBranch(project);
    }
    remountComposerWithWorkspaceBar(project: MobileProjectEntry): void {
        if (this.host.transcriptComposerHost?.isConnected && this.host.transcriptComposerProject && this.host.transcriptComposerSummary) {
            this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
            return;
        }
        this.host.stickyComposerRenderUi.renderStickyComposer();
        void this.refreshComposerWorkspaceBranch(project).then(() => {
            if (this.host.transcriptComposerHost?.isConnected) {
                this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
            } else {
                this.host.stickyComposerRenderUi.renderStickyComposer();
            }
        });
    }

    /**
     * The IDE works on the one project it has open: its chat cannot switch to, add or open another project
     * (several projects at once is what the Work Hub is for).
     */
    protected isProjectPickerLockedToIde(): boolean {
        return peekPreferDesktopIde();
    }

    async selectComposerWorkspaceProject(
        entry: MobileProjectEntry,
        contextProject: MobileProjectEntry,
    ): Promise<void> {
        if (entry.id === contextProject.id) {
            return;
        }
        if (this.isProjectPickerLockedToIde() && !entry.isCurrent) {
            return;
        }
        this.host.agentsHubSelectedProjectId = entry.id;
        const cwd = await this.host.projectsService.prepareProjectCwd(entry);
        if (cwd) {
            this.host.preparedCwdByProjectId.set(entry.id, cwd);
        }
        if (this.host.agentsHubInlineActive || this.host.agentsHubShellActive) {
            // Picking a project starts clean: the New chat composer in that project, never one of its old
            // conversations (those open from the sidebar).
            if (this.host.openEmptyMobileChatSheet) {
                await this.host.openEmptyMobileChatSheet(entry);
            } else {
                await this.host.activateAgentsHubProject(entry);
            }
            this.remountComposerWithWorkspaceBar(entry);
            return;
        }
        if (entry.isCurrent) {
            this.remountComposerWithWorkspaceBar(entry);
            return;
        }
        await this.host.openProject(entry);
    }
    openComposerWorkspaceProjectSheet(
        project: MobileProjectEntry,
        transcriptOverlay = false,
        anchor?: HTMLElement,
        intent: ComposerWorkspaceSheetOpenIntent = 'toggle',
    ): void {
        if (this.shouldToggleCloseComposerWorkspaceSheet(anchor, intent)) {
            this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
            return;
        }
        this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
        this.host.transcriptComposerUi.closeTranscriptComposerSheets();

        const panel = document.createElement('section');
        panel.className = 'theia-mobile-sticky-composer-sheet-panel';
        const onClose = (): void => { this.host.stickyComposerSheetsUi.closeStickyComposerSheets(); };
        panel.append(this.createComposerWorkspaceSheetHeader(
            nls.localize('qaap/composerWorkspace/projectSheetTitle', 'Project'),
            onClose,
            project.name,
        ));
        this.appendComposerWorkspaceSheetNavIfHeader(panel, project, 'project', transcriptOverlay, anchor);

        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        attachSheetListEdgeFades(list);

        if (this.isProjectPickerLockedToIde()) {
            this.appendIdeLockedProjectList(list, project);
            panel.append(list);
            this.mountComposerWorkspaceSheetPresentation(panel, {
                transcriptOverlay,
                anchor,
                align: this.resolveWorkspacePopoverAlign(anchor),
                variant: 'project',
            });
            window.requestAnimationFrame(() => this.syncWorkspacePopoverPosition());
            return;
        }

        const actionsLabel = document.createElement('div');
        actionsLabel.className = 'theia-mobile-sticky-composer-sheet-section-label';
        actionsLabel.textContent = nls.localize('qaap/composerWorkspace/projectSheetActions', 'Add');
        list.append(actionsLabel);
        list.append(this.createComposerProjectSheetAction({
            iconClass: 'codicon-new-folder',
            label: nls.localize('qaap/newProject/menuLocal', 'New local project'),
            onSelect: () => {
                this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
                void this.onCreateNewProjectFromSheet('local');
            },
        }));
        // Desktop only: a folder that already exists on this computer, through the same open path.
        if (this.host.projectsService.isDesktop()) {
            list.append(this.createComposerProjectSheetAction({
                iconClass: 'codicon-folder-opened',
                label: nls.localize('theia/qaap-work-hub/openLocalProject', 'Open local project'),
                onSelect: () => {
                    this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
                    // openLocalProject() reloads into the chosen folder; a cancelled picker changes nothing.
                    void this.host.projectsService.openLocalProject();
                },
            }));
        }
        list.append(this.createComposerProjectSheetAction({
            iconClass: 'codicon-github',
            label: nls.localize('qaap/newProject/menuGithub', 'New GitHub repository'),
            onSelect: () => {
                this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
                void this.onCreateNewProjectFromSheet('github');
            },
        }));
        list.append(this.createComposerProjectSheetAction({
            iconClass: 'codicon-repo-clone',
            label: nls.localize('qaap/mobileProjects/newRepository', 'Add repository'),
            onSelect: () => {
                this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
                void this.host.onNewClick();
            },
        }));
        // Entries other packages add (the desktop app's "Open SSH server…"); none in the browser app.
        for (const action of qaapAddProjectActions.getActions()) {
            list.append(this.createComposerProjectSheetAction({
                iconClass: action.iconClass,
                label: action.label,
                onSelect: () => {
                    this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
                    void Promise.resolve().then(() => action.run()).catch(error => console.error(`Project action '${action.id}' failed`, error));
                },
            }));
        }

        const label = document.createElement('div');
        label.className = 'theia-mobile-sticky-composer-sheet-section-label';
        label.textContent = nls.localize('qaap/composerWorkspace/projectSheetRecent', 'Recent');
        list.append(label);

        for (const entry of this.host.projects) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'theia-mobile-sticky-composer-sheet-option';
            if (entry.id === project.id) {
                btn.classList.add('theia-mod-selected');
            }
            const content = document.createElement('span');
            content.className = 'theia-mobile-sticky-composer-sheet-option-content';
            const name = document.createElement('span');
            name.className = 'theia-mobile-sticky-composer-sheet-option-label';
            name.textContent = entry.name;
            content.append(name);
            if (entry.id === project.id) {
                const check = document.createElement('span');
                check.className = 'codicon codicon-check theia-mobile-sticky-composer-sheet-option-check';
                check.setAttribute('aria-hidden', 'true');
                content.append(check);
            }
            btn.append(content);
            btn.addEventListener('click', () => {
                this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
                void this.selectComposerWorkspaceProject(entry, project);
            });
            list.append(btn);
        }

        panel.append(list);
        this.mountComposerWorkspaceSheetPresentation(panel, {
            transcriptOverlay,
            anchor,
            align: this.resolveWorkspacePopoverAlign(anchor),
            variant: 'project',
        });
        window.requestAnimationFrame(() => this.syncWorkspacePopoverPosition());
    }
    /** IDE project list: only the project the IDE has open, plus where to go to work on several. */
    protected appendIdeLockedProjectList(list: HTMLElement, project: MobileProjectEntry): void {
        const ideProject = this.host.projects.find(entry => entry.isCurrent) ?? project;
        const label = document.createElement('div');
        label.className = 'theia-mobile-sticky-composer-sheet-section-label';
        label.textContent = nls.localize('qaap/composerWorkspace/projectSheetIdeOpen', 'Open in the IDE');
        list.append(label);

        const option = document.createElement('div');
        option.className = 'theia-mobile-sticky-composer-sheet-option theia-mod-selected theia-mod-locked';
        option.setAttribute('aria-current', 'true');
        const content = document.createElement('span');
        content.className = 'theia-mobile-sticky-composer-sheet-option-content';
        const name = document.createElement('span');
        name.className = 'theia-mobile-sticky-composer-sheet-option-label';
        name.textContent = ideProject.name;
        const check = document.createElement('span');
        check.className = 'codicon codicon-check theia-mobile-sticky-composer-sheet-option-check';
        check.setAttribute('aria-hidden', 'true');
        content.append(name, check);
        option.append(content);
        list.append(option);

        const hint = document.createElement('p');
        hint.className = 'theia-mobile-sticky-composer-sheet-hint';
        hint.textContent = nls.localize(
            'qaap/composerWorkspace/projectSheetIdeHint',
            'The IDE works on this project only. To work on several projects, use the Work Hub.',
        );
        list.append(hint);
    }

    openComposerWorkspaceDestinationSheet(
        project: MobileProjectEntry,
        transcriptOverlay = false,
        anchor?: HTMLElement,
        intent: ComposerWorkspaceSheetOpenIntent = 'toggle',
    ): void {
        if (this.shouldToggleCloseComposerWorkspaceSheet(anchor, intent)) {
            this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
            return;
        }
        this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
        this.host.transcriptComposerUi.closeTranscriptComposerSheets();

        const panel = document.createElement('section');
        panel.className = 'theia-mobile-sticky-composer-sheet-panel';
        const onClose = (): void => { this.host.stickyComposerSheetsUi.closeStickyComposerSheets(); };
        panel.append(this.createComposerWorkspaceSheetHeader(
            nls.localize('qaap/composerWorkspace/destinationSheetTitle', 'Run in'),
            onClose,
            this.resolveComposerWorkspaceDestinationLabel(project),
        ));
        this.appendComposerWorkspaceSheetNavIfHeader(panel, project, 'destination', transcriptOverlay, anchor);

        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        attachSheetListEdgeFades(list);
        const current = this.resolveComposerWorkspaceDestination(project);
        const appendDestinationOption = (option: {
            readonly iconClass: string;
            readonly label: string;
            readonly meta?: string;
            readonly title?: string;
            readonly selected: boolean;
            /** Visible but not choosable (an offline computer). */
            readonly disabled?: boolean;
            readonly onSelect: () => void;
        }): void => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'theia-mobile-sticky-composer-sheet-option';
            if (option.title) {
                btn.title = option.title;
            }
            if (option.disabled) {
                btn.disabled = true;
                btn.setAttribute('aria-disabled', 'true');
                btn.classList.add('theia-mod-disabled');
            }
            if (option.selected) {
                btn.classList.add('theia-mod-selected');
            }
            const content = document.createElement('span');
            content.className = 'theia-mobile-sticky-composer-sheet-option-content';
            const icon = document.createElement('span');
            icon.className = `codicon ${option.iconClass} theia-mobile-sticky-composer-sheet-option-icon`;
            icon.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');
            label.className = 'theia-mobile-sticky-composer-sheet-option-label';
            label.textContent = option.label;
            content.append(icon, label);
            if (option.meta) {
                const meta = document.createElement('span');
                meta.className = 'theia-mobile-sticky-composer-sheet-option-meta';
                meta.textContent = option.meta;
                content.append(meta);
            }
            if (option.selected) {
                const check = document.createElement('span');
                check.className = 'codicon codicon-check theia-mobile-sticky-composer-sheet-option-check';
                check.setAttribute('aria-hidden', 'true');
                content.append(check);
            }
            btn.append(content);
            btn.addEventListener('click', () => {
                this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
                option.onSelect();
            });
            list.append(btn);
        };

        const handoff = this.host.cloudHandoff;
        if (handoff && !handoff.isAvailable() && this.hasWebDeviceList()) {
            // Web: "Cloud" (the default) and the owner's computers, the same Machine section the desktop shows.
            const heading = document.createElement('div');
            heading.className = 'theia-mobile-sticky-composer-sheet-section-heading';
            heading.textContent = nls.localize('qaap/composerWorkspace/machineSection', 'Machine');
            list.append(heading);
            const chosenDeviceId = this.resolveComposerWorkspaceDeviceId(project);
            const webCloud = this.isWebCloudDefault(project);
            appendDestinationOption({
                iconClass: 'codicon-cloud',
                label: nls.localize('qaap/handoff/target/cloud', 'Cloud'),
                title: nls.localize('qaap/handoff/target/cloudTitle', 'Run the task in Qaaq cloud: it keeps going when this computer sleeps.'),
                selected: !chosenDeviceId && webCloud,
                onSelect: () => {
                    this.rememberRunInDeviceChoice(project.id, undefined);
                    this.workspaceDestinationByProjectId.delete(project.id);
                    this.remountComposerWithWorkspaceBar(project);
                    this.host.syncCloudHandoffNewTaskChip?.();
                },
            });
            for (const device of handoff.listDevices()) {
                appendDestinationOption({
                    iconClass: 'codicon-device-desktop',
                    label: device.deviceName,
                    meta: device.online
                        ? nls.localize('qaap/handoff/device/online', 'Online')
                        : nls.localize('qaap/handoff/device/offline', 'Offline'),
                    title: device.online
                        ? nls.localize('qaap/handoff/device/runOnTitle', 'Run the task on {0}.', device.deviceName)
                        : nls.localize('qaap/handoff/device/offlineTitle', '{0} is offline. Open Qaaq on that computer to run tasks there.', device.deviceName),
                    selected: chosenDeviceId === device.id,
                    disabled: !device.online,
                    onSelect: () => {
                        this.rememberRunInDeviceChoice(project.id, device.id);
                        this.remountComposerWithWorkspaceBar(project);
                        this.host.syncCloudHandoffNewTaskChip?.();
                    },
                });
            }
            const divider = document.createElement('div');
            divider.className = 'theia-mobile-sticky-composer-sheet-divider';
            divider.setAttribute('role', 'separator');
            list.append(divider);
        } else if (handoff?.isAvailable()) {
            const heading = document.createElement('div');
            heading.className = 'theia-mobile-sticky-composer-sheet-section-heading';
            heading.textContent = nls.localize('qaap/composerWorkspace/machineSection', 'Machine');
            list.append(heading);

            const thisMachineTag = isOSX
                ? nls.localize('qaap/handoff/target/thisMac', 'This Mac')
                : nls.localize('qaap/handoff/target/thisComputer', 'This computer');
            const machineName = handoff.deviceName?.();

            appendDestinationOption({
                iconClass: 'codicon-cloud',
                label: nls.localize('qaap/handoff/target/cloud', 'Cloud'),
                title: nls.localize(
                    'qaap/handoff/target/cloudTitle',
                    'Run the task in Qaaq cloud: it keeps going when this computer sleeps.',
                ),
                selected: current === 'cloud',
                onSelect: () => {
                    void handoff.chooseNewTaskTarget(project.id, 'cloud').then(() => {
                        this.remountComposerWithWorkspaceBar(project);
                        this.host.syncCloudHandoffNewTaskChip?.();
                    });
                },
            });
            appendDestinationOption({
                iconClass: 'codicon-device-desktop',
                label: machineName ?? thisMachineTag,
                meta: machineName ? thisMachineTag : undefined,
                title: nls.localize('qaap/handoff/target/localTitle', 'Run the task on this computer.'),
                selected: current !== 'cloud',
                onSelect: () => {
                    if (handoff.newTaskTarget(project.id) === 'cloud') {
                        void handoff.chooseNewTaskTarget(project.id, 'local').then(() => {
                            this.remountComposerWithWorkspaceBar(project);
                            this.host.syncCloudHandoffNewTaskChip?.();
                        });
                    }
                },
            });

            const divider = document.createElement('div');
            divider.className = 'theia-mobile-sticky-composer-sheet-divider';
            divider.setAttribute('role', 'separator');
            list.append(divider);
        }

        const localDestinations: ReadonlyArray<{
            readonly id: 'local' | 'worktree';
            readonly iconClass: string;
            readonly label: string;
        }> = [
            {
                id: 'local',
                iconClass: 'codicon-repo',
                label: nls.localize('qaap/composerWorkspace/destinationCurrentWorkspace', 'Current workspace'),
            },
            {
                id: 'worktree',
                iconClass: 'codicon-repo-forked',
                label: nls.localize('qaap/composerWorkspace/destinationWorktree', 'New Worktree'),
            },
        ];
        for (const destination of localDestinations) {
            appendDestinationOption({
                iconClass: destination.iconClass,
                label: destination.label,
                selected: current === destination.id && !this.isWebCloudDefault(project),
                onSelect: () => {
                    this.workspaceDeviceIdByProjectId.delete(project.id);
                    this.runInChoice.forget(project.id);
                    this.workspaceDestinationByProjectId.set(project.id, destination.id);
                    if (handoff?.isAvailable() && handoff.newTaskTarget(project.id) === 'cloud') {
                        void handoff.chooseNewTaskTarget(project.id, 'local').then(() => {
                            this.remountComposerWithWorkspaceBar(project);
                            this.host.syncCloudHandoffNewTaskChip?.();
                        });
                        return;
                    }
                    this.remountComposerWithWorkspaceBar(project);
                    this.host.syncCloudHandoffNewTaskChip?.();
                },
            });
        }

        panel.append(list);
        if (handoff && !handoff.isAvailable()) {
            // The web asks who is linked when the sheet opens, and repaints the open sheet when the list changes.
            void handoff.refreshDevices();
            const subscription = handoff.onDidChange(changed => {
                if (changed !== undefined) {
                    return;
                }
                if (!panel.isConnected) {
                    subscription.dispose();
                    return;
                }
                this.openComposerWorkspaceDestinationSheet(project, transcriptOverlay, anchor, 'switch');
            });
        }
        this.mountComposerWorkspaceSheetPresentation(panel, {
            transcriptOverlay,
            anchor,
            align: this.resolveWorkspacePopoverAlign(anchor),
            variant: 'branch',
        });
        window.requestAnimationFrame(() => this.syncWorkspacePopoverPosition());
    }
    createComposerProjectSheetAction(options: {
        readonly iconClass: string;
        readonly label: string;
        readonly onSelect: () => void;
    }): HTMLButtonElement {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'theia-mobile-sticky-composer-sheet-option theia-mod-action';
        const content = document.createElement('span');
        content.className = 'theia-mobile-sticky-composer-sheet-option-content';
        const icon = document.createElement('span');
        icon.className = `codicon ${options.iconClass} theia-mobile-sticky-composer-sheet-option-icon`;
        icon.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.className = 'theia-mobile-sticky-composer-sheet-option-label';
        label.textContent = options.label;
        content.append(icon, label);
        btn.append(content);
        btn.addEventListener('click', () => options.onSelect());
        return btn;
    }
    async onCreateNewProjectFromSheet(kind: 'local' | 'github' = 'github'): Promise<void> {
        const previousIds = new Set(this.host.projects.map(entry => entry.id));
        const nextProjects = kind === 'local'
            ? await this.host.projectsService.createLocalProject()
            : await this.host.projectsService.createGithubProject();
        if (!nextProjects) {
            return;
        }
        this.host.projects = nextProjects;
        const created = this.resolveNewlyCreatedProject(previousIds, nextProjects);
        if (created) {
            await this.host.activateAgentsHubProject(created);
        } else {
            this.host.render();
        }
        this.host.delegate.onProjectsChanged?.();
    }

    protected resolveNewlyCreatedProject(
        previousIds: ReadonlySet<string>,
        projects: MobileProjectEntry[],
    ): MobileProjectEntry | undefined {
        const fresh = projects.filter(entry => !previousIds.has(entry.id));
        if (fresh.length === 1) {
            return fresh[0];
        }
        if (fresh.length === 0) {
            return undefined;
        }
        return [...fresh].sort((left, right) =>
            (right.lastActiveAt ?? '').localeCompare(left.lastActiveAt ?? ''),
        )[0];
    }
    openComposerWorkspaceBranchSheet(
        project: MobileProjectEntry,
        transcriptOverlay = false,
        anchor?: HTMLElement,
        intent: ComposerWorkspaceSheetOpenIntent = 'toggle',
    ): void {
        if (this.shouldToggleCloseComposerWorkspaceSheet(anchor, intent)) {
            this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
            return;
        }
        this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
        this.host.transcriptComposerUi.closeTranscriptComposerSheets();

        const panel = document.createElement('section');
        panel.className = 'theia-mobile-sticky-composer-sheet-panel';
        const onClose = (): void => { this.host.stickyComposerSheetsUi.closeStickyComposerSheets(); };
        panel.append(this.createComposerWorkspaceSheetHeader(
            nls.localize('qaap/composerWorkspace/branchSheetTitle', 'Branch'),
            onClose,
            this.resolveComposerWorkspaceBranch(project),
        ));
        this.appendComposerWorkspaceSheetNavIfHeader(panel, project, 'branch', transcriptOverlay, anchor);

        const list = document.createElement('div');
        list.className = 'theia-mobile-sticky-composer-sheet-list';
        attachSheetListEdgeFades(list);
        const loading = document.createElement('p');
        loading.className = 'theia-mobile-sticky-composer-sheet-loading';
        loading.textContent = nls.localize('qaap/composerWorkspace/branchLoading', 'Loading branches…');
        list.append(loading);

        panel.append(list);
        this.mountComposerWorkspaceSheetPresentation(panel, {
            transcriptOverlay,
            anchor,
            align: this.resolveWorkspacePopoverAlign(anchor),
            variant: 'branch',
        });

        void this.loadComposerWorkspaceBranchSheet(project, list);
    }
    protected finishComposerWorkspaceBranchSheetList(list: HTMLElement): void {
        window.requestAnimationFrame(() => this.syncWorkspacePopoverPosition());
    }

    protected composerWorkspaceBranchDeleteKey(projectId: string, branch: string): string {
        return `${projectId}::${branch}`;
    }

    protected markComposerWorkspaceBranchDeleted(projectId: string, branch: string): void {
        let deleted = this.deletedComposerWorkspaceBranchesByProjectId.get(projectId);
        if (!deleted) {
            deleted = new Set();
            this.deletedComposerWorkspaceBranchesByProjectId.set(projectId, deleted);
        }
        deleted.add(branch);
    }

    protected filterComposerWorkspaceBranchList(projectId: string, branches: readonly string[]): string[] {
        const deleted = this.deletedComposerWorkspaceBranchesByProjectId.get(projectId);
        if (!deleted?.size) {
            return [...branches];
        }
        return branches.filter(branch => !deleted.has(branch));
    }

    protected createComposerWorkspaceBranchRow(
        project: MobileProjectEntry,
        list: HTMLElement,
        branch: string,
        current: string | undefined,
    ): HTMLElement {
        return createComposerBranchSheetRow({
            branch,
            selected: branch === current,
            uncommittedChanges: branch === current
                ? this.composerWorkspaceUncommittedChangeCountByProjectId.get(project.id)
                : undefined,
            deleteDisabled: branch === current,
            onSelect: () => {
                void this.checkoutComposerWorkspaceBranch(project, branch);
            },
            onCopy: async () => {
                const copied = await copyComposerBranchName(branch);
                if (copied) {
                    MobileSnackbar.show(
                        nls.localize('qaap/composerWorkspace/branchCopied', 'Copied {0}', branch),
                        { kind: 'success', duration: 1400 },
                    );
                } else {
                    MobileSnackbar.show(
                        nls.localize('qaap/composerWorkspace/branchCopyFailed', 'Could not copy branch name'),
                        { kind: 'warning', duration: 2200 },
                    );
                }
            },
            onDelete: () => {
                void this.deleteComposerWorkspaceBranch(project, branch, list, current);
            },
        });
    }

    protected appendComposerWorkspaceBranchRow(
        project: MobileProjectEntry,
        list: HTMLElement,
        branch: string,
        current: string | undefined,
    ): void {
        list.append(this.createComposerWorkspaceBranchRow(project, list, branch, current));
    }

    protected insertComposerWorkspaceBranchRowAt(
        project: MobileProjectEntry,
        list: HTMLElement,
        branch: string,
        current: string | undefined,
        index: number,
    ): void {
        const row = this.createComposerWorkspaceBranchRow(project, list, branch, current);
        const rows = list.querySelectorAll(COMPOSER_BRANCH_SHEET_ROW_SELECTOR);
        if (index >= 0 && index < rows.length) {
            list.insertBefore(row, rows[index]);
        } else {
            list.append(row);
        }
    }

    protected clearComposerWorkspaceBranchEmptyState(list: HTMLElement): void {
        list.querySelector('p.theia-mobile-sticky-composer-sheet-loading')?.remove();
    }

    protected showComposerWorkspaceBranchEmptyState(list: HTMLElement): void {
        if (list.querySelector(COMPOSER_BRANCH_SHEET_ROW_SELECTOR)) {
            return;
        }
        list.replaceChildren();
        const empty = document.createElement('p');
        empty.className = 'theia-mobile-sticky-composer-sheet-loading';
        empty.textContent = nls.localize('qaap/composerWorkspace/branchEmpty', 'No local branches found.');
        list.append(empty);
    }
    protected resolveComposerWorkspaceBranchCwd(project: MobileProjectEntry): string | undefined {
        return this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id);
    }

    protected async ensureComposerWorkspaceBranchCwd(project: MobileProjectEntry): Promise<string | undefined> {
        const existing = this.resolveComposerWorkspaceBranchCwd(project);
        if (existing) {
            return existing;
        }
        const prepared = await this.host.projectsService.prepareProjectCwd(project);
        if (prepared) {
            this.host.preparedCwdByProjectId.set(project.id, prepared);
        }
        return prepared;
    }

    protected clearStaleComposerWorkspaceBranchCwd(project: MobileProjectEntry): void {
        this.host.preparedCwdByProjectId.delete(project.id);
    }

    protected formatComposerWorkspaceBranchApiError(raw: string): string {
        const message = readQaapGitReviewErrorBody(raw) ?? raw.trim();
        if (isQaapGitReviewMissingRootError(message)) {
            return nls.localize(
                'qaap/composerWorkspace/branchUnavailable',
                'Open this project in the workspace to switch branches.',
            );
        }
        if (isQaapGitReviewNotRepoError(message)) {
            return nls.localize(
                'qaap/composerWorkspace/branchNotGitRepo',
                'This project folder is not a git repository yet.',
            );
        }
        if (!message || message.startsWith('{')) {
            return nls.localize(
                'qaap/composerWorkspace/branchLoadFailed',
                'Could not load branches. Try opening the project again.',
            );
        }
        return message;
    }

    protected showComposerWorkspaceBranchSheetMessage(list: HTMLElement, text: string): void {
        list.replaceChildren();
        const message = document.createElement('p');
        message.className = 'theia-mobile-sticky-composer-sheet-loading';
        message.textContent = text;
        list.append(message);
        this.finishComposerWorkspaceBranchSheetList(list);
    }

    async loadComposerWorkspaceBranchSheet(
        project: MobileProjectEntry,
        list: HTMLElement,
    ): Promise<void> {
        const cwd = await this.ensureComposerWorkspaceBranchCwd(project);
        if (!cwd) {
            this.showComposerWorkspaceBranchSheetMessage(
                list,
                nls.localize(
                    'qaap/composerWorkspace/branchUnavailable',
                    'Open this project in the workspace to switch branches.',
                ),
            );
            return;
        }
        try {
            const params = new URLSearchParams({ root: cwd });
            const changesPromise = fetch(`${QAAP_GIT_REVIEW_API_PATH}/changes?${params.toString()}`, {
                credentials: 'include',
                cache: 'no-store',
            }).then(async changesResponse => changesResponse.ok
                ? await changesResponse.json() as QaapGitChangesResponse
                : undefined).catch(() => undefined);
            const response = await fetch(`${QAAP_GIT_REVIEW_API_PATH}/branches?${params.toString()}`, {
                credentials: 'include',
                cache: 'no-store',
            });
            if (!response.ok) {
                const raw = await response.text();
                const parsed = readQaapGitReviewErrorBody(raw);
                if (isQaapGitReviewMissingRootError(parsed)) {
                    this.clearStaleComposerWorkspaceBranchCwd(project);
                }
                throw new Error(this.formatComposerWorkspaceBranchApiError(raw));
            }
            const payload = await response.json() as QaapGitBranchesResponse;
            if (this.host.stickyComposerWorkspaceSheet === undefined || !list.isConnected) {
                return;
            }
            const current = payload.current ?? this.resolveComposerWorkspaceBranch(project);
            if (payload.current) {
                this.host.composerWorkspaceBranchByProjectId.set(project.id, payload.current);
            }
            list.replaceChildren();
            if (payload.branches.length === 0) {
                const empty = document.createElement('p');
                empty.className = 'theia-mobile-sticky-composer-sheet-loading';
                empty.textContent = nls.localize('qaap/composerWorkspace/branchEmpty', 'No local branches found.');
                list.append(empty);
                this.finishComposerWorkspaceBranchSheetList(list);
                return;
            }
            for (const branch of this.filterComposerWorkspaceBranchList(project.id, payload.branches)) {
                this.appendComposerWorkspaceBranchRow(project, list, branch, current);
            }
            this.finishComposerWorkspaceBranchSheetList(list);
            void changesPromise.then(changes => {
                if (!changes || !Array.isArray(changes.files) || (changes.branch && changes.branch !== current)) {
                    return;
                }
                const count = changes.files.length;
                this.composerWorkspaceUncommittedChangeCountByProjectId.set(project.id, count);
                if (list.isConnected) {
                    updateComposerBranchSheetRowUncommittedChanges(
                        findComposerBranchSheetRow(list, current),
                        count,
                    );
                }
            });
        } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            this.showComposerWorkspaceBranchSheetMessage(
                list,
                this.formatComposerWorkspaceBranchApiError(text),
            );
        }
    }
    async checkoutComposerWorkspaceBranch(
        project: MobileProjectEntry,
        branch: string,
    ): Promise<void> {
        const cwd = this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id);
        if (!cwd) {
            return;
        }
        const alreadyManual = this.manualBranchProjects.has(project.id);
        this.manualBranchProjects.add(project.id);
        const hadPrevious = this.host.composerWorkspaceBranchByProjectId.has(project.id);
        const previousBranch = this.host.composerWorkspaceBranchByProjectId.get(project.id);
        // Optimistically switch the visible branch chip and close the sheet immediately; roll back on error.
        this.host.composerWorkspaceBranchByProjectId.set(project.id, branch);
        this.composerWorkspaceUncommittedChangeCountByProjectId.delete(project.id);
        this.host.stickyComposerSheetsUi.closeStickyComposerSheets();
        this.remountComposerWithWorkspaceBar(project);
        try {
            const response = await fetch(`${QAAP_GIT_REVIEW_API_PATH}/checkout`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ root: cwd, branch }),
            });
            if (!response.ok) {
                throw new Error(this.formatComposerWorkspaceBranchApiError(await response.text()));
            }
            const payload = await response.json() as { branch?: string };
            if (payload.branch && payload.branch !== branch) {
                this.host.composerWorkspaceBranchByProjectId.set(project.id, payload.branch);
                this.remountComposerWithWorkspaceBar(project);
            }
            MobileSnackbar.show(
                nls.localize('qaap/composerWorkspace/branchSwitched', 'Switched to {0}', payload.branch ?? branch),
                { kind: 'success', duration: 1600 },
            );
        } catch (error) {
            if (!alreadyManual) {
                this.manualBranchProjects.delete(project.id);
            }
            if (hadPrevious && previousBranch !== undefined) {
                this.host.composerWorkspaceBranchByProjectId.set(project.id, previousBranch);
            } else {
                this.host.composerWorkspaceBranchByProjectId.delete(project.id);
            }
            this.remountComposerWithWorkspaceBar(project);
            const raw = error instanceof Error ? error.message : String(error);
            const detail = this.formatComposerWorkspaceBranchApiError(raw);
            MobileSnackbar.show(
                nls.localize('qaap/composerWorkspace/branchSwitchFailed', 'Could not switch branch: {0}', detail),
                { kind: 'warning', duration: 2600 },
            );
        }
    }
    async deleteComposerWorkspaceBranch(
        project: MobileProjectEntry,
        branch: string,
        list: HTMLElement,
        currentBranch?: string,
    ): Promise<void> {
        const deleteKey = this.composerWorkspaceBranchDeleteKey(project.id, branch);
        if (this.deletingComposerWorkspaceBranches.has(deleteKey)) {
            return;
        }
        const current = currentBranch ?? this.resolveComposerWorkspaceBranch(project);
        if (branch === current) {
            MobileSnackbar.show(
                nls.localize(
                    'qaap/composerWorkspace/branchDeleteCurrent',
                    'Switch to another branch before deleting {0}',
                    branch,
                ),
                { kind: 'warning', duration: 2800 },
            );
            return;
        }
        const row = findComposerBranchSheetRow(list, branch);
        if (!row) {
            return;
        }
        const rowIndex = indexComposerBranchSheetRow(list, branch);
        this.deletingComposerWorkspaceBranches.add(deleteKey);
        closeComposerBranchSheetMenu();
        row.remove();
        this.clearComposerWorkspaceBranchEmptyState(list);
        this.showComposerWorkspaceBranchEmptyState(list);
        this.finishComposerWorkspaceBranchSheetList(list);

        const cwd = this.host.projectsService.getProjectCwd(project) ?? this.host.preparedCwdByProjectId.get(project.id);
        if (!cwd) {
            this.deletingComposerWorkspaceBranches.delete(deleteKey);
            this.insertComposerWorkspaceBranchRowAt(project, list, branch, current, rowIndex);
            this.clearComposerWorkspaceBranchEmptyState(list);
            this.finishComposerWorkspaceBranchSheetList(list);
            MobileSnackbar.show(
                nls.localize(
                    'qaap/composerWorkspace/branchDeleteFailed',
                    'Could not delete branch: {0}',
                    nls.localize(
                        'qaap/composerWorkspace/branchUnavailable',
                        'Open this project in the workspace to switch branches.',
                    ),
                ),
                { kind: 'warning', duration: 2800 },
            );
            return;
        }
        try {
            const response = await fetch(`${QAAP_GIT_REVIEW_API_PATH}/delete-branch`, {
                method: 'POST',
                credentials: 'include',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ root: cwd, branch }),
            });
            if (!response.ok) {
                throw await QaapUserFacingErrors.fromResponse(response);
            }
            if (this.host.composerWorkspaceBranchByProjectId.get(project.id) === branch) {
                this.host.composerWorkspaceBranchByProjectId.delete(project.id);
            }
            this.markComposerWorkspaceBranchDeleted(project.id, branch);
            MobileSnackbar.show(
                nls.localize('qaap/composerWorkspace/branchDeleted', 'Deleted {0}', branch),
                { kind: 'success', duration: 1600 },
            );
            this.finishComposerWorkspaceBranchSheetList(list);
        } catch (error) {
            if (list.isConnected) {
                this.clearComposerWorkspaceBranchEmptyState(list);
                this.insertComposerWorkspaceBranchRowAt(project, list, branch, current, rowIndex);
                this.finishComposerWorkspaceBranchSheetList(list);
            }
            const detail = error instanceof Error ? error.message : String(error);
            MobileSnackbar.show(
                nls.localize('qaap/composerWorkspace/branchDeleteFailed', 'Could not delete branch: {0}', detail),
                { kind: 'warning', duration: 2800 },
            );
        } finally {
            this.deletingComposerWorkspaceBranches.delete(deleteKey);
        }
    }
}
