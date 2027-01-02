// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { showWorkHubInputDialog } from '@theia/qaap-mobile-shell/lib/browser/qaap-work-hub-dialog';
import { codicon, ConfirmDialog, LabelProvider, Message, open, OpenerService, ReactWidget } from '@theia/core/lib/browser';
import { QuickInputService } from '@theia/core/lib/common/quick-pick-service';
import { CommandRegistry, CommandService } from '@theia/core/lib/common/command';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import * as React from '@theia/core/shared/react';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { ScmService } from '@theia/scm/lib/browser/scm-service';
import type { ScmRepository } from '@theia/scm/lib/browser/scm-repository';
import {
    QAAP_GIT_REVIEW_API_PATH,
    type QaapGitChangedFile,
    type QaapGitCommitWorkflowAction,
    type QaapGitFileDiffResponse,
    type QaapGitIdentity,
    type QaapGitPrReadiness,
    type QaapGitPushDestination,
} from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { formatCommitFeedback } from '../common/qaap-commit-feedback';
import { QaapDiffRequestError } from './qaap-diff-request-error';
import { splitRepoRelativePath } from './qaap-diff-review-path';
import { QaapAgentFileSection, QaapDiffLine, type QaapDiffViewMode } from './qaap-diff-review-agent-file-section';
import { QaapDiffReviewScope } from './qaap-diff-review-scope';
import { diffLineKey } from './qaap-diff-review-segments';
import { isCurrentAgentDiffRequest } from './qaap-diff-review-request-state';
import { reconcileExpandedReviewFiles, selectFileAfterRefresh, selectFilesWithinExpansionBudget } from './qaap-diff-review-select';
import { watchReviewRootFileChanges } from './qaap-diff-review-file-watch';
import { QaapCommitMessageAi } from './qaap-commit-message-ai';
import { QaapAsyncConcurrencyLimiter } from '@theia/qaap-shared-core/lib/browser/qaap-async-concurrency-limiter';
import { recordConversationGitAction } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { buildRecordableGitCommitAction, type QaapGitCommitActionFacts } from '@theia/qaap-shared-core/lib/common/qaap-git-commit-action-record';
import { QaapLiveTaskBranch } from '@theia/qaap-shared-core/lib/browser/qaap-live-task-branch';
import { QaapLiveTaskDiff } from '@theia/qaap-shared-core/lib/common/qaap-live-task-diff';
import {
    evaluateVerifyCommitReadiness,
    localizeVerifyCommitReadiness,
    type EvaluateVerifyCommitReadinessInput,
    type VerifyCommitReadiness,
} from '../common/qaap-verify-commit-readiness';
import { confirmVerifyCommitReadiness } from './qaap-verify-commit-confirm';
import { QaapBulkReviewAction, runQaapBulkReviewAction } from './qaap-diff-review-bulk-action';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { QAAP_DIFF_REVIEW_CHANGES_TIMEOUT_MS, QaapDiffReviewChangesTimeoutError, runQaapDiffReviewChangesRequest } from './qaap-diff-review-changes-request';
import { pushAndCreateQaapPullRequest, type QaapPublishCommittedWork } from './qaap-git-push-pull-request';

/** Git extension commands used by the commit without a message (see also QAAP_BULK_REVIEW_GIT_COMMANDS). */
const GIT_STAGE_ALL = 'git.stageAll';
const GIT_COMMIT = 'git.commit';

interface QaapGitCommitMenuOption {
    action: QaapGitCommitWorkflowAction;
    label: string;
}

const GIT_COMMIT_MENU_OPTIONS: QaapGitCommitMenuOption[] = [
    {
        action: 'create-branch-commit',
        label: nls.localize('qaap/mobileProjects/createBranchAndCommit', 'Create Branch & Commit'),
    },
    {
        action: 'create-branch-commit-push',
        label: nls.localize('qaap/mobileProjects/createBranchCommitPush', 'Create Branch, Commit & Push'),
    },
    {
        action: 'commit-push',
        label: nls.localize('qaap/mobileProjects/commitPush', 'Commit & Push'),
    },
    {
        action: 'commit-create-pr',
        label: nls.localize('qaap/mobileProjects/commitCreatePr', 'Commit & Create PR'),
    },
];

/** Popup menus of the Agent Changes toolbar. */
type QaapAgentChangesMenu = 'commit' | 'publish' | 'scope' | 'view';

/** Keep browser/network pressure bounded when several review sections are expanded. */
const AGENT_DIFF_CONCURRENCY = 3;

export interface QaapDiffReviewRepositoryContext {
    rootUri: string;
    rootFsPath: string;
    /** When false, accept/reject actions are disabled (workspace must be open for git commands). */
    isActiveWorkspace: boolean;
    /**
     * Task baseline commit of the conversation this view belongs to. When set, the changed-file list is
     * measured against it (pre-existing dirt and other tasks' edits are excluded). Omitted for global views.
     */
    baselineCommit?: string;
    /**
     * Conversation this view belongs to. A commit made from the view is recorded in that conversation as a Commit
     * card. Omitted for repository-wide views.
     */
    conversationId?: string;
}

export namespace QaapDiffReviewRepositoryContext {
    /** Same repository, workspace state, task baseline and conversation. */
    export function equals(a: QaapDiffReviewRepositoryContext, b: QaapDiffReviewRepositoryContext): boolean {
        return a.rootUri === b.rootUri
            && a.rootFsPath === b.rootFsPath
            && a.isActiveWorkspace === b.isActiveWorkspace
            && a.baselineCommit === b.baselineCommit
            && a.conversationId === b.conversationId;
    }
}

/**
 * Review surface: lists working-tree changes, shows each file's diff inline, and offers a per-file
 * shortcut to the full editor. Embedded in Work Hub or opened as a standalone widget.
 */
@injectable()
export class QaapDiffReviewWidget extends ReactWidget {
    static readonly ID = 'qaap-diff-review';
    static readonly LABEL = nls.localize('qaap/diff/reviewLabel', 'Working changes');

    @inject(ScmService)
    protected readonly scmService!: ScmService;

    @inject(FileService)
    protected readonly fileService!: FileService;

    @inject(LabelProvider)
    protected readonly labelProvider!: LabelProvider;

    @inject(OpenerService)
    protected readonly openerService!: OpenerService;

    @inject(CommandService)
    protected readonly commands!: CommandService;

    @inject(CommandRegistry)
    protected readonly commandRegistry!: CommandRegistry;

    @inject(QuickInputService)
    protected readonly quickInputService!: QuickInputService;

    /** Generates commit messages automatically from the diff (Cursor-agents style). */
    @inject(QaapCommitMessageAi) @optional()
    protected readonly commitMessageAi?: QaapCommitMessageAi;

    protected readonly toDisposeOnRepository = new DisposableCollection();

    /** When set (Work Hub embed), overrides the SCM-selected repository. */
    protected repositoryContext: QaapDiffReviewRepositoryContext | undefined;

    protected commitReadinessProvider: (() => EvaluateVerifyCommitReadinessInput) | undefined;
    protected commitReadinessOnCommitted: (() => void) | undefined;
    protected publishProvider: ((readiness: QaapGitPrReadiness) => QaapPublishCommittedWork | undefined) | undefined;
    /** Told each accepted `/changes` read, so the Work Hub composer can re-read its own publish state. */
    protected publishReadinessRead: ((readiness: QaapGitPrReadiness | undefined) => void) | undefined;

    protected rootUri: string | undefined;
    protected rootFsPath: string | undefined;
    protected bulkActionsEnabled = true;
    /**
     * Files of the task diff that still have uncommitted changes; undefined while unknown (never blocks a commit).
     * The task scope lists everything the task changed since its baseline, committed or not, so it alone cannot
     * tell that there is nothing left to commit.
     */
    protected uncommittedTaskFileCount: number | undefined;

    protected files: QaapGitChangedFile[] = [];
    /** A file asked for (e.g. from the chat's changes card) before the list loaded; focused once it lands. */
    protected pendingFocusPath: string | undefined;
    /** Avoid showing a false clean-state claim while the authoritative git snapshot is loading. */
    protected loadingChanges = false;
    protected selectedPath: string | undefined;
    protected diff: QaapGitFileDiffResponse | undefined;
    protected loadingDiff = false;
    protected runningBulkAction = false;
    protected error: string | undefined;
    protected filesPanelCollapsed = false;
    /** Embedded in Work Hub: denser layout, file list collapsed by default. */
    protected workHubEmbed = false;
    /** Embedded in the execution-view Review tab (transcript sheet). */
    protected transcriptEmbed = false;
    /** Changes tab: checks + composer live in the panel below the diff widget. */
    protected transcriptExternalChrome = false;
    protected runningFileAction = false;
    protected branchName: string | undefined;
    protected prReadiness: QaapGitPrReadiness | undefined;
    protected gitIdentity: QaapGitIdentity | undefined;
    /** Open toolbar popup (scope picker, narrow-width view options, commit options). */
    protected openMenu: QaapAgentChangesMenu | undefined;
    /** Scope picked in the Agent Changes header; `undefined` uses the default (task when available). */
    protected requestedScope: QaapDiffReviewScope | undefined;
    /** Agent Changes view preferences (kept for the widget's lifetime). */
    protected diffViewMode: QaapDiffViewMode = 'unified';
    protected wrapLines = true;
    /** Set by "Collapse all" so a background refresh does not reopen the first file. */
    protected agentFilesCollapsedByUser = false;
    /** Set when "Expand all" stopped at the file/line budget instead of expanding every file. */
    protected agentExpandAllCapped = false;
    protected readonly agentFileDiffs = new Map<string, QaapGitFileDiffResponse>();
    /** Per-file /diff failure: raw detail for the title/log, and whether the file changed since the task. */
    protected readonly agentFileDiffErrors = new Map<string, { readonly detail: string; readonly stale: boolean }>();
    protected readonly loadingAgentDiffPaths = new Set<string>();
    protected readonly agentDiffLoadLimiter = new QaapAsyncConcurrencyLimiter(AGENT_DIFF_CONCURRENCY);
    protected agentDiffGeneration = 0;
    protected agentDiffRequestSerial = 0;
    protected readonly latestAgentDiffRequest = new Map<string, number>();
    protected refreshRequestSerial = 0;
    /** Aborts the in-flight `/changes` read when a newer refresh starts (its result would be dropped anyway). */
    protected refreshAbort: AbortController | undefined;
    /** The refresh whose changes list has not arrived yet: change events wait for it instead of replacing it. */
    protected pendingChangesRead: AbortController | undefined;
    /** A change arrived while the view was hidden or reading; refresh once when it can. */
    protected refreshDeferred = false;
    /** Budget of one changes read; past it the view shows a recoverable error instead of spinning forever. */
    protected changesRequestTimeoutMs = QAAP_DIFF_REVIEW_CHANGES_TIMEOUT_MS;
    protected selectRequestSerial = 0;
    /** Agent Changes tab: per-file diff sections expanded in the accordion. */
    protected readonly expandedAgentFiles = new Set<string>();
    /**
     * Expanded context bars per file path. Each file's set is replaced (never mutated) on toggle so
     * the memoized section of that file re-renders while the others keep their props identity.
     */
    protected readonly expandedContextBlocks = new Map<string, ReadonlySet<string>>();
    /** Pending requestAnimationFrame handle of {@link scheduleCoalescedUpdate}. */
    protected coalescedUpdateFrame: number | undefined;
    protected onTranscriptAgentFeedback: ((message: string) => void | Promise<void>) | undefined;
    protected onTranscriptClose: (() => void) | undefined;
    protected onReviewStatsChange: ((stats: { fileCount: number; adds: number; dels: number; pending: number }) => void) | undefined;

    /** Called when the widget is mounted inside {@link MobileProjectsPanel} Work Hub diff. */
    enableWorkHubEmbed(): void {
        if (this.workHubEmbed && !this.transcriptEmbed) {
            return;
        }
        this.transcriptEmbed = false;
        this.workHubEmbed = true;
        this.filesPanelCollapsed = true;
        this.removeClass('qaap-diff-review--transcript');
        this.removeClass('qaap-diff-review--transcript-agent');
        this.addClass('qaap-diff-review--work-hub');
        this.update();
    }

    /** Execution-view Changes tab: Cursor-style unified diff scroll. */
    enableTranscriptEmbed(options?: { externalChrome?: boolean }): void {
        const externalChrome = options?.externalChrome ?? false;
        // The Changes tab calls this on every re-mount (each switch back to it). Already in this mode:
        // keep the loaded diffs and open files, or every switch flashes the loading skeleton.
        if (this.transcriptEmbed && !this.workHubEmbed && this.transcriptExternalChrome === externalChrome) {
            return;
        }
        this.workHubEmbed = false;
        this.transcriptEmbed = true;
        this.transcriptExternalChrome = options?.externalChrome ?? false;
        this.agentFileDiffs.clear();
        this.agentFileDiffErrors.clear();
        this.loadingAgentDiffPaths.clear();
        this.latestAgentDiffRequest.clear();
        this.agentDiffGeneration++;
        this.expandedAgentFiles.clear();
        this.expandedContextBlocks.clear();
        this.agentExpandAllCapped = false;
        this.branchName = undefined;
        this.removeClass('qaap-diff-review--work-hub');
        this.addClass('qaap-diff-review--transcript');
        this.addClass('qaap-diff-review--transcript-agent');
        this.node.classList.toggle('qaap-mod-external-chrome', this.transcriptExternalChrome);
        this.applyTranscriptAgentLayoutStyles();
        this.update();
    }

    protected applyTranscriptAgentLayoutStyles(): void {
        const node = this.node;
        node.style.display = 'flex';
        node.style.flexDirection = 'column';
        node.style.flex = '1 1 auto';
        node.style.minHeight = '0';
        node.style.height = '100%';
        node.style.overflow = 'hidden';
    }

    setTranscriptAgentFeedbackHandler(
        handler: ((message: string) => void | Promise<void>) | undefined,
    ): void {
        this.onTranscriptAgentFeedback = handler;
    }

    setTranscriptCloseHandler(handler: (() => void) | undefined): void {
        this.onTranscriptClose = handler;
    }

    setReviewStatsChangeHandler(
        handler: ((stats: { fileCount: number; adds: number; dels: number; pending: number }) => void) | undefined,
    ): void {
        this.onReviewStatsChange = handler;
    }

    @postConstruct()
    protected init(): void {
        this.id = QaapDiffReviewWidget.ID;
        this.title.label = QaapDiffReviewWidget.LABEL;
        this.title.caption = QaapDiffReviewWidget.LABEL;
        this.title.iconClass = codicon('diff-multiple');
        this.title.closable = true;
        this.addClass('qaap-diff-review');

        this.toDispose.push(this.scmService.onDidChangeSelectedRepository(() => this.trackRepository()));
        this.toDispose.push(this.toDisposeOnRepository);
        this.toDispose.push(Disposable.create(() => this.detachMenuListener()));
        this.toDispose.push(Disposable.create(() => this.cancelScheduledRefresh()));
        this.toDispose.push(Disposable.create(() => this.cancelCoalescedUpdate()));
        this.observeVisibility();
        this.trackRepository();
    }

    /** Runs the refresh deferred while the view was hidden, as soon as it is on screen again. */
    protected observeVisibility(): void {
        const resume = (): void => this.runDeferredRefresh();
        if (typeof IntersectionObserver !== 'undefined') {
            const observer = new IntersectionObserver(resume);
            observer.observe(this.node);
            this.toDispose.push(Disposable.create(() => observer.disconnect()));
        }
        const ownerDocument = this.node.ownerDocument;
        ownerDocument.addEventListener('visibilitychange', resume);
        this.toDispose.push(Disposable.create(() => ownerDocument.removeEventListener('visibilitychange', resume)));
    }

    /** Whether the user can see the view: attached, laid out (no hidden ancestor) and in a foreground tab. */
    protected isShowing(): boolean {
        return this.node.isConnected && this.node.ownerDocument.visibilityState !== 'hidden' && this.node.getClientRects().length > 0;
    }

    protected runDeferredRefresh(): void {
        if (this.refreshDeferred && !this.pendingChangesRead && this.isShowing()) {
            this.refreshDeferred = false;
            this.scheduleRefresh();
        }
    }

    /** Work Hub: point the widget at a specific project repository. */
    setRepositoryContext(context: QaapDiffReviewRepositoryContext | undefined): void {
        // The Work Hub re-attaches this widget each time its Changes tab is shown again. The same
        // repository keeps what is on screen and refreshes in the background; resetting here blanked
        // the list and every open diff to the loading state on each tab switch (visible flicker).
        if (context && this.repositoryContext && QaapDiffReviewRepositoryContext.equals(context, this.repositoryContext)
            && this.rootFsPath === context.rootFsPath) {
            this.repositoryContext = context;
            this.scheduleRefresh();
            return;
        }
        // Another task or repository: what is on screen (and its publish button) belongs to the previous one.
        // Baseline-only changes keep the list above; the same task coming back is a new context, so it clears too.
        const switchesTask = this.repositoryContext?.rootFsPath !== context?.rootFsPath
            || this.repositoryContext?.conversationId !== context?.conversationId;
        if (switchesTask) {
            this.clearReviewedTask();
        }
        this.repositoryContext = context;
        this.baselineFallback = false;
        this.requestedScope = undefined;
        this.agentFilesCollapsedByUser = false;
        this.agentExpandAllCapped = false;
        this.trackRepository();
        if (switchesTask) {
            this.update();
        }
    }

    /** Drops what was read for the previous task; the loading state shows until the new list lands. */
    protected clearReviewedTask(): void {
        this.files = [];
        this.selectedPath = undefined;
        this.diff = undefined;
        this.loadingDiff = false;
        this.uncommittedTaskFileCount = undefined;
        this.prReadiness = undefined;
        this.branchName = undefined;
        this.gitIdentity = undefined;
        this.error = undefined;
        this.loadingChanges = true;
    }

    /** Set after the server rejected the task baseline (400); the view then shows the repository's changes. */
    protected baselineFallback = false;

    /**
     * Task baseline the view measures against, or `undefined` for a repository-wide view (no conversation,
     * or the server rejected the baseline).
     */
    protected activeBaseCommit(): string | undefined {
        return QaapDiffReviewScope.baseCommit(this.activeScope(), this.repositoryContext?.baselineCommit, this.baselineFallback);
    }

    /** Scope the view currently shows (the requested one when the context supports it). */
    protected activeScope(): QaapDiffReviewScope {
        return QaapDiffReviewScope.resolve(this.requestedScope, this.repositoryContext?.baselineCommit, this.baselineFallback);
    }

    protected availableScopes(): QaapDiffReviewScope[] {
        return QaapDiffReviewScope.available(this.repositoryContext?.baselineCommit, this.baselineFallback);
    }

    /** Switch the measured scope: the old scope's diffs never show under the new one. */
    protected setScope(scope: QaapDiffReviewScope): void {
        this.closeMenu();
        if (scope === this.activeScope()) {
            return;
        }
        this.requestedScope = scope;
        this.agentExpandAllCapped = false;
        this.refreshRequestSerial++;
        // The list stays until the new scope's files land (no empty flash); its diffs are dropped.
        this.invalidateAgentDiffs();
        this.loadingChanges = true;
        this.update();
        void this.refresh();
    }

    setCommitReadinessProvider(
        provider?: () => EvaluateVerifyCommitReadinessInput,
        onCommitted?: () => void,
    ): void {
        this.commitReadinessProvider = provider;
        this.commitReadinessOnCommitted = onCommitted;
        this.update();
    }

    /**
     * The Work Hub's "Create PR" / "Push to #12" for the reviewed task, or `undefined` while it has nothing to publish.
     * `onReadinessRead` is told every accepted `/changes` answer; it is dropped together with the provider.
     */
    setPublishProvider(
        provider?: (readiness: QaapGitPrReadiness) => QaapPublishCommittedWork | undefined,
        onReadinessRead?: (readiness: QaapGitPrReadiness | undefined) => void,
    ): void {
        this.publishProvider = provider;
        this.publishReadinessRead = provider ? onReadinessRead : undefined;
        this.update();
    }

    /** Publishing is offered once all the work is committed; uncommitted work keeps the commit menu. */
    protected resolvePublish(): QaapPublishCommittedWork | undefined {
        return this.files.length > 0 && this.uncommittedTaskFileCount === 0 && this.prReadiness
            ? this.publishProvider?.(this.prReadiness)
            : undefined;
    }

    protected readonly onPublish = async (): Promise<void> => {
        await this.runPublish(false);
    };

    protected readonly onPublishDraft = async (): Promise<void> => {
        this.closeMenu();
        await this.runPublish(true);
    };

    protected readonly onTogglePublishMenu = (event: React.MouseEvent): void => {
        event.stopPropagation();
        this.toggleMenu('publish');
    };

    protected async runPublish(draft: boolean): Promise<void> {
        const publish = this.resolvePublish();
        if (!publish || this.runningBulkAction) {
            return;
        }
        this.runningBulkAction = true;
        this.update();
        try {
            await (draft && publish.runDraft ? publish.runDraft() : publish.run());
            await this.refresh();
        } finally {
            this.runningBulkAction = false;
            this.update();
        }
    }

    protected readCommitReadiness(): VerifyCommitReadiness | undefined {
        if (!this.commitReadinessProvider) {
            return undefined;
        }
        return evaluateVerifyCommitReadiness(this.commitReadinessProvider());
    }

    protected trackRepository(): void {
        this.toDisposeOnRepository.dispose();
        this.refreshRequestSerial++;
        this.selectRequestSerial++;
        this.invalidateAgentDiffs();
        if (this.repositoryContext) {
            this.rootUri = this.repositoryContext.rootUri;
            this.rootFsPath = this.repositoryContext.rootFsPath;
            this.bulkActionsEnabled = this.repositoryContext.isActiveWorkspace;
            const repository = this.scmService.repositories.find(candidate =>
                candidate.provider.rootUri === this.repositoryContext?.rootUri);
            this.trackRepositoryChanges(repository);
            void this.refresh();
            return;
        }
        const repository = this.scmService.selectedRepository;
        this.rootUri = repository?.provider.rootUri;
        this.bulkActionsEnabled = true;
        this.trackRepositoryChanges(repository);
        void this.refresh();
    }

    /**
     * Refresh trigger: the SCM provider when one tracks the repository, otherwise file changes under
     * the reviewed root (the mobile entry has no git plugin, so there is no SCM provider there).
     */
    protected trackRepositoryChanges(repository: ScmRepository | undefined): void {
        this.toDisposeOnRepository.push(repository
            ? repository.provider.onDidChange(() => this.scheduleRefresh())
            : watchReviewRootFileChanges(this.fileService, this.rootUri, () => this.scheduleRefresh()));
    }

    protected refreshScheduleTimer?: number;

    /**
     * Coalesce rapid SCM change events into one refresh. Each refresh fetches `/git-review/changes`,
     * which shells out to `git status` + `git diff --numstat` on the backend; during an agent turn
     * that writes many files the provider fires onDidChange in bursts, so debounce to avoid a git
     * subprocess storm.
     */
    protected scheduleRefresh(): void {
        this.cancelScheduledRefresh();
        this.refreshScheduleTimer = window.setTimeout(() => {
            this.refreshScheduleTimer = undefined;
            if (this.isDisposed) {
                return;
            }
            // Nobody to show it to, or a read is already running (aborting it on every change of a burst would keep
            // the list from ever landing on a slow connection): remember it and run once later.
            if (this.pendingChangesRead || !this.isShowing()) {
                this.refreshDeferred = true;
                return;
            }
            void this.refresh();
        }, 250);
    }

    protected releaseChangesRead(read: AbortController): void {
        if (this.pendingChangesRead === read) {
            this.pendingChangesRead = undefined;
            this.runDeferredRefresh();
        }
    }

    protected cancelScheduledRefresh(): void {
        if (this.refreshScheduleTimer !== undefined) {
            window.clearTimeout(this.refreshScheduleTimer);
            this.refreshScheduleTimer = undefined;
        }
    }

    /**
     * Agent diffs load concurrently and each completion lands in its own task; batch the resulting
     * state changes into a single render per frame instead of one full render per file event.
     */
    protected scheduleCoalescedUpdate(): void {
        if (this.coalescedUpdateFrame !== undefined) {
            return;
        }
        this.coalescedUpdateFrame = window.requestAnimationFrame(() => {
            this.coalescedUpdateFrame = undefined;
            if (!this.isDisposed) {
                this.update();
            }
        });
    }

    protected cancelCoalescedUpdate(): void {
        if (this.coalescedUpdateFrame !== undefined) {
            window.cancelAnimationFrame(this.coalescedUpdateFrame);
            this.coalescedUpdateFrame = undefined;
        }
    }

    protected override onActivateRequest(message: Message): void {
        super.onActivateRequest(message);
        this.trackRepository();
        // The widget root is not focusable by default: without a tabindex, focus() is a no-op and the
        // shell logs "did not accept focus after 2000ms".
        if (!this.node.hasAttribute('tabindex')) {
            this.node.tabIndex = -1;
        }
        this.node.focus({ preventScroll: true });
    }

    /** How many of the task's files still differ from HEAD (what a commit would take); undefined when unknown. */
    protected async readUncommittedTaskFileCount(
        root: string,
        taskFiles: readonly QaapGitChangedFile[],
        signal: AbortSignal,
    ): Promise<number | undefined> {
        if (taskFiles.length === 0) {
            return 0;
        }
        try {
            // Bounded like the list itself: later changes wait for this read, so a hung one would stop every refresh.
            const body = await runQaapDiffReviewChangesRequest(async bounded => {
                const response = await fetch(QaapDiffReviewScope.changesUrl(root, undefined), { credentials: 'include', signal: bounded });
                return response.ok ? await response.json() as { files?: QaapGitChangedFile[] } : undefined;
            }, this.changesRequestTimeoutMs, signal);
            if (!body) {
                return undefined;
            }
            const uncommitted = new Set((body.files ?? []).flatMap(file => file.oldPath ? [file.path, file.oldPath] : [file.path]));
            return taskFiles.filter(file => uncommitted.has(file.path) || (!!file.oldPath && uncommitted.has(file.oldPath))).length;
        } catch {
            return undefined;
        }
    }

    protected async refresh(): Promise<void> {
        const requestSerial = ++this.refreshRequestSerial;
        this.refreshDeferred = false;
        // A read this refresh replaces no longer holds back change events; its own release is then a no-op.
        this.pendingChangesRead = undefined;
        if (!this.repositoryContext) {
            this.rootFsPath = this.rootUri ? await this.fileService.fsPath(new URI(this.rootUri)) : undefined;
        }
        const requestRoot = this.rootFsPath;
        if (requestSerial !== this.refreshRequestSerial) {
            return;
        }
        if (!requestRoot) {
            this.files = [];
            this.selectedPath = undefined;
            this.diff = undefined;
            this.error = undefined;
            this.gitIdentity = undefined;
            this.loadingChanges = false;
            this.update();
            return;
        }
        this.loadingChanges = true;
        this.update();
        // A newer refresh supersedes this one: abort the older read instead of letting it hold a connection.
        this.refreshAbort?.abort();
        const abort = new AbortController();
        this.refreshAbort = abort;
        this.pendingChangesRead = abort;
        const startedAt = Date.now();
        try {
            const baseCommit = this.activeBaseCommit();
            const changesUrl = (base: string | undefined): string => QaapDiffReviewScope.changesUrl(requestRoot, base);
            // Bounded: a hung backend request (git, baseline snapshot) used to leave "Checking workspace changes…" forever.
            const body = await runQaapDiffReviewChangesRequest(async signal => {
                let response = await fetch(changesUrl(baseCommit), { credentials: 'include', signal });
                if (!response.ok && response.status === 400 && baseCommit) {
                    // The baseline was rejected (for example garbage-collected): show the repository's changes instead.
                    console.warn(`[qaap-diff-review] task baseline ${baseCommit} rejected, showing repository changes`);
                    this.baselineFallback = true;
                    response = await fetch(changesUrl(undefined), { credentials: 'include', signal });
                }
                if (!response.ok) {
                    // The server's own message (e.g. 410: the conversation's task worktree was removed), not a bare code.
                    throw await QaapUserFacingErrors.fromResponse(response, `changes request failed (${response.status})`);
                }
                return await response.json() as {
                    files?: QaapGitChangedFile[];
                    branch?: string;
                    prReadiness?: QaapGitPrReadiness;
                    gitIdentity?: QaapGitIdentity;
                };
            }, this.changesRequestTimeoutMs, abort.signal);
            if (requestSerial !== this.refreshRequestSerial || requestRoot !== this.rootFsPath) {
                return;
            }
            this.files = body.files ?? [];
            this.uncommittedTaskFileCount = baseCommit && !this.baselineFallback
                ? await this.readUncommittedTaskFileCount(requestRoot, this.files, abort.signal)
                : this.files.length;
            if (requestSerial !== this.refreshRequestSerial || requestRoot !== this.rootFsPath) {
                return;
            }
            // A live task-scope read is the task's current total: the chat and Work Hub show this number too.
            const taskBaseCommit = QaapDiffReviewScope.baseCommit(this.activeScope(), this.repositoryContext?.baselineCommit, this.baselineFallback);
            if (taskBaseCommit) {
                QaapLiveTaskDiff.publish(taskBaseCommit, QaapLiveTaskDiff.sum(this.files));
            }
            this.branchName = body.branch;
            QaapLiveTaskBranch.publish(requestRoot, body.branch);
            this.prReadiness = body.prReadiness;
            this.publishReadinessRead?.(body.prReadiness);
            this.gitIdentity = body.gitIdentity;
            this.error = undefined;
            this.loadingChanges = false;
            this.notifyReviewStats();
            // The list landed: a change seen meanwhile can be read now, without waiting for the file diffs.
            this.releaseChangesRead(abort);
            if (this.transcriptEmbed && this.transcriptExternalChrome) {
                // Keep the diffs on screen until their reloads land (a file row with a diff never
                // falls back to the loading skeleton), so a background refresh does not flash.
                this.supersedeAgentDiffs();
                this.seedAgentFileAccordionDefaults();
                const pendingFocus = this.pendingFocusPath;
                this.pendingFocusPath = undefined;
                if (pendingFocus) {
                    this.focusTranscriptReviewFile(pendingFocus);
                }
                this.update();
                await this.loadAgentFileDiffs([...this.expandedAgentFiles]);
                return;
            }
            const next = selectFileAfterRefresh(this.files, this.selectedPath);
            if (next) {
                await this.selectFile(next);
                return;
            }
        } catch (error) {
            if (requestSerial === this.refreshRequestSerial && requestRoot === this.rootFsPath) {
                if (error instanceof QaapDiffReviewChangesTimeoutError) {
                    console.warn(`[qaap-diff-review] changes read gave up after ${Date.now() - startedAt} ms`);
                }
                this.error = error instanceof Error ? error.message : String(error);
                // A failed read cannot keep offering to publish what it last saw.
                this.prReadiness = undefined;
                this.loadingChanges = false;
            }
        } finally {
            if (this.refreshAbort === abort) {
                this.refreshAbort = undefined;
            }
            this.releaseChangesRead(abort);
        }
        if (requestSerial === this.refreshRequestSerial && requestRoot === this.rootFsPath) {
            this.update();
        }
    }

    protected async fetchFileDiff(path: string): Promise<QaapGitFileDiffResponse | undefined> {
        if (!this.rootFsPath) {
            return undefined;
        }
        const baseCommit = this.activeBaseCommit();
        const response = await fetch(QaapDiffReviewScope.diffUrl(this.rootFsPath, path, baseCommit), { credentials: 'include' });
        if (!response.ok) {
            // Surface the server's error body — a blind status code hides the actual git failure.
            let detail = '';
            try {
                const body = await response.json() as { error?: string };
                detail = body.error?.trim() ?? '';
            } catch {
                /* non-JSON body (proxy error page) — keep the status-only message */
            }
            throw new QaapDiffRequestError(response.status, detail
                ? `diff request failed (${response.status}): ${detail}`
                : `diff request failed (${response.status})`);
        }
        return await response.json() as QaapGitFileDiffResponse;
    }

    /**
     * Starts a new diff generation without dropping the diffs already shown: in-flight requests
     * become stale, failures are retried, and only files that left the list lose their diff.
     */
    protected supersedeAgentDiffs(): void {
        this.agentDiffGeneration++;
        const current = new Set(this.files.map(file => file.path));
        for (const path of [...this.agentFileDiffs.keys()]) {
            if (!current.has(path)) {
                this.agentFileDiffs.delete(path);
            }
        }
        this.agentFileDiffErrors.clear();
        this.loadingAgentDiffPaths.clear();
        this.latestAgentDiffRequest.clear();
    }

    protected invalidateAgentDiffs(): void {
        this.agentDiffGeneration++;
        this.agentFileDiffs.clear();
        this.agentFileDiffErrors.clear();
        this.loadingAgentDiffPaths.clear();
        this.latestAgentDiffRequest.clear();
    }

    /** Fetch one file's diff for the agent accordion, recording the failure detail on error. */
    protected async loadAgentFileDiff(path: string): Promise<void> {
        const root = this.rootFsPath;
        if (!root || !this.files.some(file => file.path === path) || this.loadingAgentDiffPaths.has(path)) {
            return;
        }
        const generation = this.agentDiffGeneration;
        const serial = ++this.agentDiffRequestSerial;
        this.latestAgentDiffRequest.set(path, serial);
        this.loadingAgentDiffPaths.add(path);
        this.agentFileDiffErrors.delete(path);
        this.scheduleCoalescedUpdate();
        try {
            await this.agentDiffLoadLimiter.run(async () => {
                if (!this.isCurrentAgentDiffRequest(path, root, generation, serial)) {
                    return;
                }
                const diff = await this.fetchFileDiff(path);
                if (diff && this.isCurrentAgentDiffRequest(path, root, generation, serial)) {
                    this.agentFileDiffs.set(path, diff);
                    this.agentFileDiffErrors.delete(path);
                }
            });
        } catch (error) {
            if (this.isCurrentAgentDiffRequest(path, root, generation, serial)) {
                this.agentFileDiffErrors.set(path, {
                    detail: error instanceof Error ? error.message : String(error),
                    // 409 from /diff: git reports the file as changed but has no diff data (it moved on since the task).
                    stale: error instanceof QaapDiffRequestError && error.status === 409,
                });
            }
        } finally {
            if (this.isCurrentAgentDiffRequest(path, root, generation, serial)) {
                this.loadingAgentDiffPaths.delete(path);
                this.scheduleCoalescedUpdate();
            }
        }
    }

    protected async loadAgentFileDiffs(paths: readonly string[]): Promise<void> {
        const pending = [...paths];
        const workerCount = Math.min(AGENT_DIFF_CONCURRENCY, pending.length);
        await Promise.all(Array.from({ length: workerCount }, async () => {
            let path: string | undefined;
            while ((path = pending.shift()) !== undefined) {
                await this.loadAgentFileDiff(path);
            }
        }));
    }

    protected isCurrentAgentDiffRequest(path: string, root: string, generation: number, serial: number): boolean {
        return isCurrentAgentDiffRequest({
            disposed: this.isDisposed,
            requestPath: path,
            requestRoot: root,
            requestGeneration: generation,
            requestSerial: serial,
            currentRoot: this.rootFsPath,
            currentGeneration: this.agentDiffGeneration,
            latestSerial: this.latestAgentDiffRequest.get(path),
            currentPaths: this.files.map(file => file.path),
        });
    }

    /** Retry a single failed file diff from the accordion error note. */
    protected async retryAgentFileDiff(path: string): Promise<void> {
        await this.loadAgentFileDiff(path);
    }

    protected seedAgentFileAccordionDefaults(): void {
        reconcileExpandedReviewFiles(this.expandedAgentFiles, this.files, !this.agentFilesCollapsedByUser);
        if (this.files.length === 0 || this.files.every(file => this.expandedAgentFiles.has(file.path))) {
            this.agentExpandAllCapped = false;
        }
    }

    protected isAgentFileExpanded(path: string): boolean {
        return this.expandedAgentFiles.has(path);
    }

    /** Transcript Review tab: expand and scroll to a changed file by workspace-relative path. */
    focusTranscriptReviewFile(filePath: string): boolean {
        const trimmed = filePath.trim();
        if (!trimmed) {
            return false;
        }
        const normalized = trimmed.replace(/^\.?\//, '');
        const match = this.files.find(file => file.path === normalized
            || file.path === trimmed
            || file.path.endsWith(`/${normalized}`)
            || normalized.endsWith(`/${file.path}`));
        if (!match) {
            if (this.loadingChanges || this.files.length === 0) {
                // The list is still loading (the Changes view was just opened): focus it when it lands.
                this.pendingFocusPath = trimmed;
                return true;
            }
            return false;
        }
        this.expandedAgentFiles.add(match.path);
        this.agentFilesCollapsedByUser = false;
        this.update();
        if (!this.agentFileDiffs.has(match.path) && !this.loadingAgentDiffPaths.has(match.path)) {
            void this.loadAgentFileDiff(match.path);
        }
        const path = match.path;
        window.requestAnimationFrame(() => {
            const section = this.node.querySelector<HTMLElement>(`[data-qaap-review-path="${CSS.escape(path)}"]`);
            section?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
        return true;
    }

    protected async selectFile(path: string | undefined): Promise<void> {
        const requestSerial = ++this.selectRequestSerial;
        this.selectedPath = path;
        this.diff = undefined;
        this.loadingDiff = false;
        if (!path || !this.rootFsPath) {
            this.update();
            return;
        }
        this.loadingDiff = true;
        this.update();
        try {
            const diff = await this.fetchFileDiff(path);
            if (requestSerial === this.selectRequestSerial && path === this.selectedPath) {
                this.diff = diff;
            }
        } catch (error) {
            if (requestSerial === this.selectRequestSerial && path === this.selectedPath) {
                this.error = error instanceof Error ? error.message : String(error);
            }
        } finally {
            if (requestSerial === this.selectRequestSerial && path === this.selectedPath) {
                this.loadingDiff = false;
                this.update();
            }
        }
    }

    protected fileUri(path: string): URI | undefined {
        return this.rootUri ? new URI(this.rootUri).resolve(path) : undefined;
    }

    protected notifyReviewStats(): void {
        if (!this.onReviewStatsChange) {
            return;
        }
        const totals = this.files.reduce(
            (acc, file) => ({ adds: acc.adds + file.adds, dels: acc.dels + file.dels }),
            { adds: 0, dels: 0 },
        );
        this.onReviewStatsChange({
            fileCount: this.files.length,
            adds: totals.adds,
            dels: totals.dels,
            pending: this.files.filter(file => !file.staged).length,
        });
    }

    protected render(): React.ReactNode {
        const totals = this.files.reduce(
            (acc, file) => ({ adds: acc.adds + file.adds, dels: acc.dels + file.dels }),
            { adds: 0, dels: 0 },
        );
        return (
            <div className='qaap-diff-review-body'>
                <div className='qaap-diff-review-status' role='status' aria-live='polite'>{this.statusMessage()}</div>
                {this.error && !this.showsEmptyError() && <div className='qaap-diff-review-error' role='alert'>{this.error}</div>}
                {!this.bulkActionsEnabled && this.files.length > 0 && !this.transcriptEmbed && (
                    <div className='qaap-diff-review-note qaap-diff-review-readonly-hint'>
                        {nls.localize(
                            'qaap/diff/openProjectToApply',
                            'Open this project in the workspace to discard or stage changes. You can commit them from here.',
                        )}
                    </div>
                )}
                {this.transcriptEmbed && this.transcriptExternalChrome && this.showAgentChanges()
                    ? this.renderAgentChangesContent(totals)
                    : this.files.length === 0 ? this.renderEmpty() : this.renderContent(totals)}
            </div>
        );
    }

    /** Short summary announced by the polite live region; the diff body itself is not a live region. */
    protected statusMessage(): string {
        if (this.loadingChanges) {
            return nls.localize('qaap/diff/checkingChanges', 'Checking workspace changes…');
        }
        if (this.showsEmptyError()) {
            // The empty state's alert announces the failure; never "No changes to review." here.
            return '';
        }
        if (this.runningBulkAction || this.runningFileAction) {
            return nls.localize('qaap/diff/applyingChanges', 'Applying changes…');
        }
        const count = this.files.length;
        if (count === 0) {
            return this.rootFsPath ? nls.localize('qaap/diff/noChanges', 'No changes to review.') : '';
        }
        return count === 1
            ? nls.localize('qaap/diff/oneFile', '1 file')
            : nls.localize('qaap/diff/nFiles', '{0} files', count);
    }

    /** Nothing listed because the changes read failed: the empty state shows the error and a retry, not "No changes". */
    protected showsEmptyError(): boolean {
        return !!this.error && !!this.rootFsPath && !this.loadingChanges && this.files.length === 0;
    }

    protected renderEmpty(): React.ReactNode {
        const agent = this.transcriptEmbed && this.transcriptExternalChrome;
        if (this.loadingChanges) {
            return (
                <div className={`qaap-diff-review-empty${agent ? ' qaap-diff-review-empty--agent' : ''}`} aria-busy='true'>
                    <i className={codicon('sync')} aria-hidden='true' />
                    <p>{nls.localize('qaap/diff/checkingChanges', 'Checking workspace changes…')}</p>
                </div>
            );
        }
        if (this.showsEmptyError()) {
            // The read failed (or timed out): never claim a clean workspace, offer the retry right here.
            return (
                <div className={`qaap-diff-review-empty qaap-diff-review-empty--error${agent ? ' qaap-diff-review-empty--agent' : ''}`} role='alert'>
                    <i className={codicon('warning')} aria-hidden='true' />
                    <p>{this.error}</p>
                    <button type='button' className='theia-button secondary' onClick={this.onRefresh}>
                        {nls.localize('qaap/diff/tryAgain', 'Try again')}
                    </button>
                </div>
            );
        }
        if (!this.rootFsPath) {
            return (
                <div className={`qaap-diff-review-empty${agent ? ' qaap-diff-review-empty--agent' : ''}`}>
                    <i className={codicon('folder-opened')} aria-hidden='true' />
                    <p>{nls.localize('qaap/diff/noWorkspace', 'Open a project to view its changes.')}</p>
                </div>
            );
        }
        return (
            <div className={`qaap-diff-review-empty${agent ? ' qaap-diff-review-empty--agent' : ''}`}>
                <i className={codicon(agent ? 'diff' : 'check-all')} aria-hidden='true' />
                <p>{nls.localize('qaap/diff/noChanges', 'No changes to review.')}</p>
                <span>
                    {agent
                        ? nls.localize(
                            'qaap/mobileProjects/changesEmptyHint',
                            'When the agent edits files in this workspace, diffs will appear here.',
                        )
                        : nls.localize('qaap/diff/noChangesHint', 'Edits made by you or an agent will show up here.')}
                </span>
            </div>
        );
    }

    /**
     * Agent Changes keeps its header while a scope has no changes, so the user can switch back to a
     * scope that has some; a single-scope view shows the plain empty state instead.
     */
    protected showAgentChanges(): boolean {
        return this.files.length > 0 || (!!this.rootFsPath && this.availableScopes().length > 1);
    }

    protected renderAgentChangesContent(totals: { adds: number; dels: number }): React.ReactNode {
        const count = this.files.length;
        // Hunk staging indexes against HEAD and the index, so it only applies to the uncommitted scope.
        const onStageHunk = this.bulkActionsEnabled && !this.activeBaseCommit() ? this.onStageAgentHunk : undefined;
        return (
            <div className='qaap-agent-changes'>
                {this.renderAgentToolbar(totals, count)}
                <div className='qaap-agent-changes-scroll'>
                    {count === 0 && this.renderEmpty()}
                    {this.agentExpandAllCapped && this.expandedAgentFiles.size < count && (
                        <div className='qaap-diff-review-note qaap-agent-changes-expand-cap' role='status'>
                            {nls.localize(
                                'qaap/diff/expandAllBudgetNote',
                                'Showing {0} of {1} files to keep the view responsive. Click any collapsed file to load its diff.',
                                String(this.expandedAgentFiles.size),
                                String(count),
                            )}
                        </div>
                    )}
                    {this.files.map(file => (
                        <QaapAgentFileSection
                            key={file.path}
                            file={file}
                            diff={this.agentFileDiffs.get(file.path)}
                            expanded={this.isAgentFileExpanded(file.path)}
                            loading={this.loadingAgentDiffPaths.has(file.path)}
                            errorDetail={this.agentFileDiffErrors.get(file.path)?.detail}
                            errorStale={this.agentFileDiffErrors.get(file.path)?.stale ?? false}
                            viewMode={this.diffViewMode}
                            wrapLines={this.wrapLines}
                            fileActionsEnabled={this.bulkActionsEnabled}
                            fileActionRunning={this.runningFileAction}
                            expandedContextBlocks={this.expandedContextBlocks.get(file.path)}
                            onToggleFile={this.onToggleAgentFile}
                            onDiscardFile={this.onRejectFile}
                            onStageFile={this.onAcceptFile}
                            onRetryDiff={this.onRetryAgentFileDiff}
                            onStageHunk={onStageHunk}
                            onToggleContextBlock={this.onToggleContextBlock}
                        />
                    ))}
                </div>
            </div>
        );
    }

    /**
     * Agent Changes header: one dense row (scope picker, base, totals, view tools), then a slim action
     * row (branch and staging state, readiness chips, bulk actions and the commit button).
     */
    protected renderAgentToolbar(totals: { adds: number; dels: number }, count: number): React.ReactNode {
        return (
            <header className='qaap-agent-changes-toolbar'>
                {this.renderAgentHeaderRow(totals)}
                {count > 0 && this.renderAgentActionRow(count)}
            </header>
        );
    }

    protected scopeLabel(scope: QaapDiffReviewScope): string {
        return scope === 'task'
            ? nls.localize('qaap/diff/scopeTask', 'Task changes')
            : nls.localize('qaap/diff/scopeUncommitted', 'Uncommitted');
    }

    protected scopeDescription(scope: QaapDiffReviewScope): string {
        return scope === 'task'
            ? nls.localize('qaap/diff/scopeTaskDescription', 'Everything this task changed')
            : nls.localize('qaap/diff/scopeUncommittedDescription', 'All uncommitted changes in the repository');
    }

    protected renderAgentHeaderRow(totals: { adds: number; dels: number }): React.ReactNode {
        const scope = this.activeScope();
        const base = this.activeBaseCommit();
        const baseLabel = base
            ? nls.localize('qaap/diff/vsCommit', 'vs {0}', QaapDiffReviewScope.shortCommit(base))
            : nls.localize('qaap/diff/vsHead', 'vs HEAD');
        const baseTitle = base
            ? nls.localize('qaap/diff/vsTaskStartTitle', 'Compared with the snapshot taken when this task started ({0})', QaapDiffReviewScope.shortCommit(base))
            : nls.localize('qaap/diff/vsHeadTitle', 'Compared with the last commit (HEAD)');
        const allExpanded = this.files.length > 0 && this.files.every(file => this.expandedAgentFiles.has(file.path));
        const shouldCollapseAll = allExpanded || (this.agentExpandAllCapped && this.expandedAgentFiles.size > 0);
        const expandLabel = shouldCollapseAll
            ? nls.localize('qaap/diff/collapseAll', 'Collapse all files')
            : nls.localize('qaap/diff/expandAll', 'Expand all files');
        const totalsLabel = nls.localizeByDefault('{0} lines added, {1} lines removed', String(totals.adds), String(totals.dels));
        return (
            <div
                className='qaap-agent-changes-header'
                role='toolbar'
                aria-label={nls.localize('qaap/diff/changesToolbar', 'Changes view')}
            >
                {this.renderScopePicker(scope)}
                <span className='qaap-agent-changes-base' title={baseTitle}>{baseLabel}</span>
                <span className='qaap-agent-changes-totals' role='img' aria-label={totalsLabel} title={totalsLabel}>
                    <span className='qaap-diff-add'>+{totals.adds}</span>
                    <span className='qaap-diff-del'>−{totals.dels}</span>
                </span>
                <span className='qaap-agent-changes-toolbar-spacer' />
                <span className='qaap-agent-changes-tools'>
                    <button
                        type='button'
                        className='qaap-diff-review-icon-btn'
                        title={nls.localize('qaap/diff/refresh', 'Refresh')}
                        aria-label={nls.localize('qaap/diff/refresh', 'Refresh')}
                        aria-busy={this.loadingChanges}
                        onClick={this.onRefresh}
                    >
                        <i className={`${codicon('refresh')}${this.loadingChanges ? ' qaap-mod-spinning' : ''}`} aria-hidden='true' />
                    </button>
                    <button
                        type='button'
                        className='qaap-diff-review-icon-btn'
                        title={expandLabel}
                        aria-label={expandLabel}
                        onClick={shouldCollapseAll ? this.onCollapseAllFiles : this.onExpandAllFiles}
                    >
                        <i className={codicon(shouldCollapseAll ? 'collapse-all' : 'expand-all')} aria-hidden='true' />
                    </button>
                    <span
                        className='qaap-agent-changes-segmented qaap-agent-changes-wide-only'
                        role='group'
                        aria-label={nls.localize('qaap/diff/diffLayout', 'Diff layout')}
                    >
                        <button
                            type='button'
                            className={`qaap-diff-review-icon-btn${this.diffViewMode === 'unified' ? ' qaap-mod-active' : ''}`}
                            title={nls.localize('qaap/diff/unifiedView', 'Unified')}
                            aria-label={nls.localize('qaap/diff/unifiedView', 'Unified')}
                            aria-pressed={this.diffViewMode === 'unified'}
                            onClick={this.onUnifiedView}
                        >
                            <i className={codicon('diff-single')} aria-hidden='true' />
                        </button>
                        <button
                            type='button'
                            className={`qaap-diff-review-icon-btn${this.diffViewMode === 'split' ? ' qaap-mod-active' : ''}`}
                            title={nls.localize('qaap/diff/splitView', 'Side by side')}
                            aria-label={nls.localize('qaap/diff/splitView', 'Side by side')}
                            aria-pressed={this.diffViewMode === 'split'}
                            onClick={this.onSplitView}
                        >
                            <i className={codicon('diff-sidebyside')} aria-hidden='true' />
                        </button>
                    </span>
                    <button
                        type='button'
                        className={`qaap-diff-review-icon-btn qaap-agent-changes-wide-only${this.wrapLines ? ' qaap-mod-active' : ''}`}
                        title={nls.localize('qaap/diff/wrapLines', 'Wrap lines')}
                        aria-label={nls.localize('qaap/diff/wrapLines', 'Wrap lines')}
                        aria-pressed={this.wrapLines}
                        onClick={this.onToggleWrapLines}
                    >
                        <i className={codicon('word-wrap')} aria-hidden='true' />
                    </button>
                    {this.renderViewOverflow()}
                </span>
            </div>
        );
    }

    /** Scope picker; a plain label when only one scope applies (no task baseline). */
    protected renderScopePicker(scope: QaapDiffReviewScope): React.ReactNode {
        const scopes = this.availableScopes();
        if (scopes.length < 2) {
            return <span className='qaap-agent-changes-scope-label' title={this.scopeDescription(scope)}>{this.scopeLabel(scope)}</span>;
        }
        const open = this.openMenu === 'scope';
        return (
            <div className='qaap-agent-changes-menu-wrap'>
                <button
                    type='button'
                    className={`qaap-agent-changes-scope-btn${open ? ' qaap-mod-open' : ''}`}
                    title={nls.localize('qaap/diff/chooseScope', 'Choose which changes to show')}
                    aria-haspopup='menu'
                    aria-expanded={open}
                    data-qaap-menu-trigger='scope'
                    onClick={this.onToggleScopeMenu}
                >
                    <span className='qaap-agent-changes-scope-btn-label'>{this.scopeLabel(scope)}</span>
                    <i className={codicon('chevron-down')} aria-hidden='true' />
                </button>
                {open && (
                    <div
                        className='qaap-agent-changes-menu qaap-mod-start'
                        role='menu'
                        aria-label={nls.localize('qaap/diff/scopeMenu', 'Changes to show')}
                        onKeyDown={this.onMenuKeyDown}
                    >
                        {scopes.map(candidate => (
                            <ScopeMenuItem
                                key={candidate}
                                scope={candidate}
                                label={this.scopeLabel(candidate)}
                                description={this.scopeDescription(candidate)}
                                checked={candidate === scope}
                                onSelect={this.onSelectScope}
                            />
                        ))}
                    </div>
                )}
            </div>
        );
    }

    /** Narrow panels: layout and wrap options move into one overflow menu. */
    protected renderViewOverflow(): React.ReactNode {
        const open = this.openMenu === 'view';
        return (
            <div className='qaap-agent-changes-menu-wrap qaap-agent-changes-narrow-only'>
                <button
                    type='button'
                    className={`qaap-diff-review-icon-btn${open ? ' qaap-mod-active' : ''}`}
                    title={nls.localize('qaap/diff/viewOptions', 'View options')}
                    aria-label={nls.localize('qaap/diff/viewOptions', 'View options')}
                    aria-haspopup='menu'
                    aria-expanded={open}
                    data-qaap-menu-trigger='view'
                    onClick={this.onToggleViewMenu}
                >
                    <i className={codicon('ellipsis')} aria-hidden='true' />
                </button>
                {open && (
                    <div
                        className='qaap-agent-changes-menu'
                        role='menu'
                        aria-label={nls.localize('qaap/diff/viewOptions', 'View options')}
                        onKeyDown={this.onMenuKeyDown}
                    >
                        <button
                            type='button'
                            role='menuitemradio'
                            aria-checked={this.diffViewMode === 'unified'}
                            className='qaap-agent-changes-menu-item'
                            onClick={this.onUnifiedView}
                        >
                            <i className={codicon(this.diffViewMode === 'unified' ? 'check' : 'blank')} aria-hidden='true' />
                            <span>{nls.localize('qaap/diff/unifiedView', 'Unified')}</span>
                        </button>
                        <button
                            type='button'
                            role='menuitemradio'
                            aria-checked={this.diffViewMode === 'split'}
                            className='qaap-agent-changes-menu-item'
                            onClick={this.onSplitView}
                        >
                            <i className={codicon(this.diffViewMode === 'split' ? 'check' : 'blank')} aria-hidden='true' />
                            <span>{nls.localize('qaap/diff/splitView', 'Side by side')}</span>
                        </button>
                        <div className='qaap-agent-changes-menu-separator' role='separator' />
                        <button
                            type='button'
                            role='menuitemcheckbox'
                            aria-checked={this.wrapLines}
                            className='qaap-agent-changes-menu-item'
                            onClick={this.onToggleWrapLines}
                        >
                            <i className={codicon(this.wrapLines ? 'check' : 'blank')} aria-hidden='true' />
                            <span>{nls.localize('qaap/diff/wrapLines', 'Wrap lines')}</span>
                        </button>
                    </div>
                )}
            </div>
        );
    }

    protected renderAgentActionRow(count: number): React.ReactNode {
        const readiness = this.readCommitReadiness();
        const checksBlockCommit = readiness?.blocksCommit === true;
        const bulkDisabled = !this.bulkActionsEnabled || this.runningBulkAction || count === 0 || checksBlockCommit;
        // Committing goes through the backend with the reviewed repository's own path, so it does not need that
        // repository to be the open workspace (the composer commits the same way). Discard and stage still do.
        const commitDisabled = !this.rootFsPath || this.runningBulkAction || count === 0 || checksBlockCommit
            || this.uncommittedTaskFileCount === 0;
        const staged = this.files.filter(file => file.staged).length;
        const filesLabel = count === 1
            ? nls.localize('qaap/diff/oneFile', '1 file')
            : nls.localize('qaap/diff/nFiles', '{0} files', count);
        return (
            <div className='qaap-agent-changes-actionbar'>
                <span className='qaap-agent-changes-meta'>
                    {this.branchName && (
                        <span className='qaap-agent-changes-branch' title={this.branchName}>
                            <i className={codicon('git-branch')} aria-hidden='true' />
                            <span>{this.branchName}</span>
                        </span>
                    )}
                    <span className='qaap-agent-changes-meta-text'>
                        {staged > 0
                            ? nls.localize('qaap/diff/filesStaged', '{0} · {1} staged', filesLabel, String(staged))
                            : filesLabel}
                    </span>
                </span>
                {readiness && readiness.level !== 'not_configured' && (
                    <span
                        className={`qaap-agent-changes-verify-status qaap-mod-${readiness.level}`}
                        title={localizeVerifyCommitReadiness(readiness.level)}
                    >
                        {localizeVerifyCommitReadiness(readiness.level)}
                    </span>
                )}
                {this.gitIdentity && !this.gitIdentity.configured && (
                    // Plain muted note, not a pill: it states who authors the commit, it is not an action.
                    <span
                        className='qaap-agent-changes-meta-text'
                        title={nls.localize(
                            'qaap/mobileProjects/gitIdentityFallbackHint',
                            'No Git author is set for this repository, so Qaap commits as "Qaap <qaap@local>". '
                            + 'To commit as yourself, run: git config --global user.name "Your Name" and '
                            + 'git config --global user.email you@example.com',
                        )}
                    >
                        {nls.localize('qaap/mobileProjects/gitIdentityFallback', 'Commits as Qaap')}
                    </span>
                )}
                <span className='qaap-agent-changes-toolbar-spacer' />
                {this.renderAgentBulkActions(bulkDisabled)}
                {this.renderAgentCommitControls(commitDisabled)}
            </div>
        );
    }

    /** Name of the reviewed repository folder, shown when it is not the open workspace. */
    protected reviewedRepositoryName(): string | undefined {
        return this.rootFsPath?.split(/[\\/]/).filter(Boolean).pop();
    }

    protected commitButtonLabel(): string {
        if (this.uncommittedTaskFileCount === 0 && this.files.length > 0) {
            return nls.localize('qaap/diff/allCommitted', 'All committed');
        }
        const repository = this.reviewedRepositoryName();
        return !this.bulkActionsEnabled && repository
            ? nls.localize('qaap/diff/commitToRepository', 'Commit to {0}', repository)
            : nls.localize('qaap/mobileProjects/approveAndCommit', 'Approve & Commit');
    }

    protected commitButtonTitle(): string | undefined {
        if (this.uncommittedTaskFileCount === 0 && this.files.length > 0) {
            return nls.localize('qaap/diff/allCommittedHint', 'Every change of this task is already committed.');
        }
        return !this.bulkActionsEnabled && this.rootFsPath
            ? nls.localize('qaap/diff/commitToRepositoryHint', 'Commits this task\'s changes in {0}, which is not the open workspace.', this.rootFsPath)
            : undefined;
    }

    protected renderAgentCommitControls(disabled: boolean): React.ReactNode {
        const publish = this.resolvePublish();
        if (publish) {
            const openPublish = this.openMenu === 'publish';
            return (
                <div className='qaap-agent-changes-commit-group'>
                    <button
                        type='button'
                        className='qaap-agent-changes-commit-btn qaap-mod-publish'
                        disabled={this.runningBulkAction}
                        title={this.commitButtonTitle()}
                        onClick={this.onPublish}
                    >
                        {publish.label}
                    </button>
                    {publish.runDraft && (
                        <div className='qaap-agent-changes-menu-wrap qaap-agent-changes-commit-menu-wrap'>
                            <button
                                type='button'
                                className={`qaap-agent-changes-commit-menu${openPublish ? ' qaap-mod-open' : ''}`}
                                disabled={this.runningBulkAction}
                                title={nls.localize('qaap/mobileProjects/pullRequestOptions', 'Pull request options')}
                                aria-label={nls.localize('qaap/mobileProjects/pullRequestOptions', 'Pull request options')}
                                aria-expanded={openPublish}
                                aria-haspopup='menu'
                                data-qaap-menu-trigger='publish'
                                onClick={this.onTogglePublishMenu}
                            >
                                <i className={codicon('chevron-down')} aria-hidden='true' />
                            </button>
                            {openPublish && (
                                <div
                                    className='qaap-agent-changes-menu qaap-agent-changes-commit-dropdown'
                                    ref={this.keepMenuInsidePanel}
                                    role='menu'
                                    aria-label={nls.localize('qaap/mobileProjects/pullRequestOptions', 'Pull request options')}
                                    onKeyDown={this.onMenuKeyDown}
                                >
                                    <button
                                        type='button'
                                        role='menuitem'
                                        className='qaap-agent-changes-menu-item'
                                        onClick={this.onPublishDraft}
                                    >
                                        {nls.localize('qaap/mobileProjects/createDraftPullRequest', 'Create draft PR')}
                                    </button>
                                </div>
                            )}
                        </div>
                    )}
                </div>
            );
        }
        const open = this.openMenu === 'commit';
        return (
            <div className='qaap-agent-changes-commit-group'>
                <button
                    type='button'
                    className='qaap-agent-changes-commit-btn'
                    disabled={disabled}
                    title={this.commitButtonTitle()}
                    onClick={() => { void this.runCommitAction('commit'); }}
                >
                    {this.commitButtonLabel()}
                </button>
                <div className='qaap-agent-changes-menu-wrap qaap-agent-changes-commit-menu-wrap'>
                    <button
                        type='button'
                        className={`qaap-agent-changes-commit-menu${open ? ' qaap-mod-open' : ''}`}
                        disabled={disabled}
                        title={nls.localize('qaap/mobileProjects/commitOptions', 'Commit options')}
                        aria-label={nls.localize('qaap/mobileProjects/commitOptions', 'Commit options')}
                        aria-expanded={open}
                        aria-haspopup='menu'
                        data-qaap-menu-trigger='commit'
                        onClick={this.onToggleCommitMenu}
                    >
                        <i className={codicon('chevron-down')} aria-hidden='true' />
                    </button>
                    {open && (
                        <div
                            className='qaap-agent-changes-menu qaap-agent-changes-commit-dropdown'
                            ref={this.keepMenuInsidePanel}
                            role='menu'
                            aria-label={nls.localize('qaap/mobileProjects/commitOptions', 'Commit options')}
                            onKeyDown={this.onMenuKeyDown}
                        >
                            {GIT_COMMIT_MENU_OPTIONS.map(option => (
                                <button
                                    key={option.action}
                                    type='button'
                                    role='menuitem'
                                    className='qaap-agent-changes-menu-item'
                                    onClick={() => { void this.runCommitAction(option.action); }}
                                >
                                    {option.label}
                                </button>
                            ))}
                        </div>
                    )}
                </div>
            </div>
        );
    }

    protected readonly onToggleCommitMenu = (event: React.MouseEvent): void => {
        event.stopPropagation();
        this.toggleMenu('commit');
    };

    protected readonly onToggleScopeMenu = (event: React.MouseEvent): void => {
        event.stopPropagation();
        this.toggleMenu('scope');
    };

    protected readonly onToggleViewMenu = (event: React.MouseEvent): void => {
        event.stopPropagation();
        this.toggleMenu('view');
    };

    protected readonly onSelectScope = (scope: QaapDiffReviewScope): void => {
        this.setScope(scope);
    };

    protected readonly onUnifiedView = (): void => {
        this.setDiffViewMode('unified');
    };

    protected readonly onSplitView = (): void => {
        this.setDiffViewMode('split');
    };

    protected setDiffViewMode(mode: QaapDiffViewMode): void {
        this.openMenu = this.openMenu === 'view' ? undefined : this.openMenu;
        this.detachMenuListenerIfClosed();
        this.diffViewMode = mode;
        this.update();
    }

    protected readonly onToggleWrapLines = (): void => {
        this.openMenu = this.openMenu === 'view' ? undefined : this.openMenu;
        this.detachMenuListenerIfClosed();
        this.wrapLines = !this.wrapLines;
        this.update();
    };

    protected readonly onExpandAllFiles = (): void => {
        this.agentFilesCollapsedByUser = false;
        const budgeted = selectFilesWithinExpansionBudget(this.files);
        const budgetedSet = new Set(budgeted);
        this.agentExpandAllCapped = budgeted.length < this.files.length;
        for (const path of budgeted) {
            this.expandedAgentFiles.add(path);
        }
        this.update();
        void this.loadAgentFileDiffs(this.files
            .map(file => file.path)
            .filter(path => budgetedSet.has(path) && !this.agentFileDiffs.has(path) && !this.loadingAgentDiffPaths.has(path)));
    };

    protected readonly onCollapseAllFiles = (): void => {
        this.agentFilesCollapsedByUser = true;
        this.agentExpandAllCapped = false;
        this.expandedAgentFiles.clear();
        this.update();
    };

    protected toggleMenu(menu: QaapAgentChangesMenu): void {
        if (this.openMenu === menu) {
            this.closeMenu();
            return;
        }
        this.openMenu = menu;
        this.attachMenuListener();
        this.update();
        // Menu pattern: focus moves to the checked (or first) item so arrow keys work at once.
        window.requestAnimationFrame(() => {
            const items = this.menuItems();
            (items.find(item => item.getAttribute('aria-checked') === 'true') ?? items[0])?.focus();
        });
    }

    protected closeMenu(options?: { restoreFocus?: boolean }): void {
        const menu = this.openMenu;
        if (!menu) {
            return;
        }
        this.openMenu = undefined;
        this.detachMenuListener();
        this.update();
        if (options?.restoreFocus) {
            this.node.querySelector<HTMLElement>(`[data-qaap-menu-trigger="${menu}"]`)?.focus();
        }
    }

    protected menuItems(): HTMLElement[] {
        return Array.from(this.node.querySelectorAll<HTMLElement>(
            '.qaap-agent-changes-menu [role^="menuitem"]:not(:disabled)',
        ));
    }

    /**
     * Keep a split-button dropdown inside the Changes panel and viewport.
     *
     * A narrow panel wraps a wider split button (e.g. "Commit to <branch>") near the middle of the
     * panel: right-aligning overflows the left edge, and flipping to left-aligning overflows the
     * right edge. Clamping the horizontal shift keeps every option readable in both cases.
     */
    protected readonly keepMenuInsidePanel = (menu: HTMLElement | null): void => { // eslint-disable-line no-null/no-null
        const panel = menu?.closest('.qaap-agent-changes');
        if (!menu || !panel) {
            return;
        }
        menu.style.transform = '';
        const shiftX = clampChangesMenuShiftX(
            menu.getBoundingClientRect(),
            panel.getBoundingClientRect(),
            window.innerWidth,
        );
        if (shiftX !== 0) {
            menu.style.transform = `translateX(${shiftX}px)`;
        }
    };

    /** Arrow keys, Home/End move between items; Escape and Tab close the menu. */

    protected readonly onMenuKeyDown = (event: React.KeyboardEvent): void => {
        const items = this.menuItems();
        const index = items.indexOf(document.activeElement as HTMLElement);
        let next: number | undefined;
        switch (event.key) {
            case 'ArrowDown':
                next = (index + 1) % items.length;
                break;
            case 'ArrowUp':
                next = (index - 1 + items.length) % items.length;
                break;
            case 'Home':
                next = 0;
                break;
            case 'End':
                next = items.length - 1;
                break;
            case 'Escape':
                event.preventDefault();
                event.stopPropagation();
                this.closeMenu({ restoreFocus: true });
                return;
            case 'Tab':
                this.closeMenu();
                return;
            default:
                return;
        }
        event.preventDefault();
        items[next]?.focus();
    };

    protected menuListener: ((event: MouseEvent) => void) | undefined;

    /** Close the open menu on a press outside of its trigger and popup. */
    protected attachMenuListener(): void {
        this.detachMenuListener();
        this.menuListener = (event: MouseEvent) => {
            const target = event.target;
            if (target instanceof Element && target.closest('.qaap-agent-changes-menu-wrap') && this.node.contains(target)) {
                return;
            }
            this.closeMenu();
        };
        window.setTimeout(() => {
            if (this.menuListener) {
                document.addEventListener('mousedown', this.menuListener);
            }
        }, 0);
    }

    protected detachMenuListener(): void {
        if (this.menuListener) {
            document.removeEventListener('mousedown', this.menuListener);
            this.menuListener = undefined;
        }
    }

    protected detachMenuListenerIfClosed(): void {
        if (!this.openMenu) {
            this.detachMenuListener();
        }
    }

    /**
     * Records a finished commit workflow as a Commit card in the conversation this view belongs to. Fire-and-forget:
     * the commit has already happened, so a failed record only logs.
     */
    protected recordCommitInConversation(conversationId: string | undefined, action: QaapGitCommitWorkflowAction, result: QaapGitCommitActionFacts & { readonly baseCommit?: string }): void {
        const recordable = buildRecordableGitCommitAction({
            action,
            conversationId,
            result: { ...result, baselineCommit: result.baseCommit },
        });
        if (!recordable) {
            return;
        }
        void recordConversationGitAction(recordable.conversationId, recordable.metadata, { baselineCommit: recordable.baselineCommit })
            .catch((error: unknown) => console.warn('[qaap-diff-review] could not record the commit in its conversation:', error));
    }

    protected async runCommitAction(action: QaapGitCommitWorkflowAction): Promise<void> {
        this.closeMenu();
        if (this.runningBulkAction || this.files.length === 0 || !this.rootFsPath) {
            return;
        }
        // One snapshot for the whole workflow: the shared view may be re-pointed at another conversation (another
        // repository and baseline) while the message is generated or a dialog is open, and the commit, its baseline
        // and the Commit card must all stay with the conversation the user started from.
        const root = this.rootFsPath;
        const baseCommit = this.activeBaseCommit();
        const conversationId = this.repositoryContext?.conversationId;
        const readiness = this.readCommitReadiness();
        if (readiness) {
            const allowed = await confirmVerifyCommitReadiness(readiness, {
                onBlocked: message => {
                    this.error = message;
                    this.update();
                },
            });
            if (!allowed) {
                return;
            }
        }
        this.runningBulkAction = true;
        this.error = undefined;
        this.update();
        try {
            // The AI writes the commit message automatically from the diff (Cursor-agents style).
            const generated = await this.commitMessageAi?.generate(root);
            let message = generated?.message;
            // A plain commit without a message opens the git extension's own input, when it runs on this page.
            // Only the open workspace's repository can use the git extension; another one always commits through the backend.
            if (!message && (action !== 'commit' || !this.bulkActionsEnabled || !this.commandRegistry.getCommand(GIT_COMMIT))) {
                message = (await showWorkHubInputDialog({
                    title: nls.localize('qaap/mobileProjects/commitMessageTitle', 'Commit message'),
                    placeholder: nls.localize('qaap/mobileProjects/commitMessagePlaceholder', 'Describe your changes'),
                    prompt: nls.localize('qaap/mobileProjects/commitMessagePrompt', 'Message for this commit'),
                    confirmLabel: nls.localize('qaap/mobileProjects/commitConfirm', 'Commit'),
                }))?.trim();
                if (!message) {
                    return;
                }
            }
            const needsBranch = action === 'create-branch-commit' || action === 'create-branch-commit-push';
            let branchName: string | undefined;
            if (needsBranch) {
                branchName = (await showWorkHubInputDialog({
                    title: nls.localize('qaap/mobileProjects/newBranchTitle', 'Create branch'),
                    value: generated?.branchName,
                    placeholder: nls.localize('qaap/mobileProjects/newBranchPlaceholder', 'feature/my-change'),
                    prompt: nls.localize('qaap/mobileProjects/newBranchPrompt', 'Name for the new branch'),
                    confirmLabel: nls.localize('qaap/mobileProjects/newBranchConfirm', 'Create branch'),
                }))?.trim();
                if (!branchName) {
                    return;
                }
            }
            if (action === 'commit' && !message && baseCommit) {
                // Theia's stage-all would stage the uncommitted changes that were there before the task.
                throw new Error(nls.localize('qaap/diff/commitNeedsMessage', 'Write a commit message to commit only this task\'s changes.'));
            }
            if (action === 'commit' && !message) {
                if (this.rootFsPath !== root || !this.bulkActionsEnabled) {
                    // The git extension commits the workspace repository: never stage another one than the one reviewed.
                    return;
                }
                await this.commands.executeCommand(GIT_STAGE_ALL);
                await this.commands.executeCommand(GIT_COMMIT);
            } else {
                const response = await fetch(`${QAAP_GIT_REVIEW_API_PATH}/commit-workflow`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'include',
                    body: JSON.stringify({
                        root,
                        action,
                        branchName,
                        message,
                        ...(baseCommit ? { baseCommit } : {}),
                    }),
                });
                if (!response.ok) {
                    throw await QaapUserFacingErrors.fromResponse(response, `commit workflow failed (${response.status})`);
                }
                const result = await response.json().catch(() => ({})) as QaapGitCommitActionFacts & {
                    pushedTo?: QaapGitPushDestination;
                    baseCommit?: string;
                };
                this.recordCommitInConversation(conversationId, action, result);
                if (result.pushedTo) {
                    MobileSnackbar.show(
                        formatCommitFeedback(nls.localize('qaap/diffReview/commitDone', 'Changes committed'), result.branch, undefined, result.pushedTo),
                        { kind: 'success', duration: 3200 },
                    );
                }
                if (action === 'commit-create-pr') {
                    await this.openCreatePullRequest(root, conversationId);
                }
            }
            this.commitReadinessOnCommitted?.();
            await this.refresh();
        } catch (error) {
            this.error = error instanceof Error ? error.message : String(error);
            this.update();
        } finally {
            this.runningBulkAction = false;
            this.update();
        }
    }

    /** Recorded on the conversation, so its pull request shows there and is not offered again. */
    protected async openCreatePullRequest(repoPath: string, conversationId: string | undefined): Promise<void> {
        await pushAndCreateQaapPullRequest(repoPath, conversationId);
    }

    protected renderAgentBulkActions(disabled: boolean): React.ReactNode {
        if (!this.bulkActionsEnabled) {
            return undefined;
        }
        return (
            <span className='qaap-agent-changes-bulk-actions'>
                <button
                    type='button'
                    className='qaap-diff-review-icon-btn'
                    title={nls.localize('qaap/diff/discardAll', 'Discard all')}
                    aria-label={nls.localize('qaap/diff/discardAll', 'Discard all')}
                    disabled={disabled}
                    onClick={this.onDiscardAll}
                >
                    <i className={codicon('discard')} aria-hidden='true' />
                </button>
                <button
                    type='button'
                    className='qaap-diff-review-icon-btn'
                    title={nls.localize('qaap/diff/stageAll', 'Stage all')}
                    aria-label={nls.localize('qaap/diff/stageAll', 'Stage all')}
                    disabled={disabled}
                    onClick={this.onAcceptAll}
                >
                    <i className={codicon('add')} aria-hidden='true' />
                </button>
            </span>
        );
    }

    protected renderContent(totals: { adds: number; dels: number }): React.ReactNode {
        const collapsed = this.filesPanelCollapsed;
        return (
            <div className={`qaap-diff-review-layout${collapsed ? ' qaap-diff-review-layout--files-collapsed' : ''}`}>
                <div className='qaap-diff-review-main'>
                    {this.renderDiffToolbar(totals)}
                    {this.renderDiff()}
                </div>
                <aside
                    className='qaap-diff-review-sidebar'
                    aria-label={nls.localize('qaap/diff/changesSidebar', 'Changed files')}
                    aria-hidden={collapsed}
                >
                    {!this.workHubEmbed && this.renderSidebarHeader()}
                    <div className='qaap-diff-review-files'>
                        {this.files.map(file => (
                            <FileRow
                                key={file.path}
                                file={file}
                                selected={file.path === this.selectedPath}
                                iconClass={this.iconFor(file.path)}
                                compact={this.workHubEmbed}
                                onSelect={this.onSelectFile}
                                onOpenEditor={this.onOpenInEditor}
                            />
                        ))}
                    </div>
                </aside>
                {this.renderFooter()}
            </div>
        );
    }

    protected renderSidebarHeader(): React.ReactNode {
        const count = this.files.length;
        return (
            <header className='qaap-diff-review-sidebar-head'>
                <div className='qaap-diff-review-sidebar-titles'>
                    <span className='qaap-diff-review-title'>
                        {nls.localize('qaap/diff/changes', 'Changes')}
                    </span>
                    <span className='qaap-diff-review-sub'>
                        {count === 1
                            ? nls.localize('qaap/diff/oneFile', '1 file')
                            : nls.localize('qaap/diff/nFiles', '{0} files', count)}
                    </span>
                </div>
                <span className='qaap-diff-review-spacer' />
                <button
                    type='button'
                    className='qaap-diff-review-icon-btn'
                    title={nls.localize('qaap/diff/refresh', 'Refresh')}
                    aria-label={nls.localize('qaap/diff/refresh', 'Refresh')}
                    onClick={this.onRefresh}
                >
                    <i className={codicon('refresh')} />
                </button>
                {count > 0 && this.bulkActionsEnabled && (
                    <button
                        type='button'
                        className='qaap-diff-review-icon-btn'
                        title={nls.localize('qaap/diff/discardAll', 'Discard all')}
                        onClick={this.onDiscardAll}
                    >
                        <i className={codicon('discard')} />
                    </button>
                )}
            </header>
        );
    }

    protected renderDiffToolbar(totals: { adds: number; dels: number }): React.ReactNode {
        const count = this.files.length;
        const index = this.files.findIndex(f => f.path === this.selectedPath);
        const canPrev = index > 0;
        const canNext = index >= 0 && index < this.files.length - 1;
        const selected = index >= 0 ? this.files[index] : undefined;
        const selectedParts = selected ? splitRepoRelativePath(selected.path) : undefined;
        const toolbarClass = this.workHubEmbed
            ? 'qaap-diff-review-toolbar qaap-diff-review-toolbar--work-hub'
            : 'qaap-diff-review-toolbar';
        return (
            <header className={toolbarClass}>
                <div className='qaap-diff-review-toolbar-row'>
                    <button
                        type='button'
                        className='qaap-diff-review-icon-btn qaap-diff-review-files-toggle'
                        title={this.filesPanelCollapsed
                            ? nls.localize('qaap/diff/showFiles', 'Show changed files')
                            : nls.localize('qaap/diff/hideFiles', 'Hide changed files')}
                        aria-expanded={!this.filesPanelCollapsed}
                        onClick={this.onToggleFilesPanel}
                    >
                        <i className={codicon(this.filesPanelCollapsed ? 'list-tree' : 'chevron-down')} />
                    </button>
                    <span className='qaap-diff-review-toolbar-summary'>
                        {count === 1
                            ? nls.localize('qaap/diff/oneFile', '1 file')
                            : nls.localize('qaap/diff/nFiles', '{0} files', count)}
                        {' · '}
                        <span className='qaap-diff-add'>+{totals.adds}</span>
                        {' '}
                        <span className='qaap-diff-del'>−{totals.dels}</span>
                    </span>
                    <span className='qaap-diff-review-spacer' />
                    {this.workHubEmbed && this.renderToolbarActions(count)}
                    {!this.workHubEmbed && (
                        <span className='qaap-diff-review-view-label' aria-hidden='true'>
                            {nls.localize('qaap/diff/unifiedView', 'Unified')}
                        </span>
                    )}
                    <button
                        type='button'
                        className='qaap-diff-review-icon-btn'
                        title={nls.localize('qaap/diff/previousFile', 'Previous file')}
                        disabled={!canPrev}
                        onClick={this.onPreviousFile}
                    >
                        <i className={codicon('chevron-up')} />
                    </button>
                    <button
                        type='button'
                        className='qaap-diff-review-icon-btn'
                        title={nls.localize('qaap/diff/nextFile', 'Next file')}
                        disabled={!canNext}
                        onClick={this.onNextFile}
                    >
                        <i className={codicon('chevron-down')} />
                    </button>
                </div>
                {this.workHubEmbed && this.filesPanelCollapsed && selected && selectedParts && (
                    <div className='qaap-diff-review-toolbar-file'>
                        <i className={this.iconFor(selected.path)} />
                        <span className='qaap-diff-review-toolbar-file-ident'>
                            <span className='qaap-diff-review-toolbar-file-base'>{selectedParts.base}</span>
                            {selectedParts.dir && (
                                <span className='qaap-diff-review-toolbar-file-dir'>{selectedParts.dir}</span>
                            )}
                        </span>
                        <span className='qaap-diff-review-stats'>
                            <span className='qaap-diff-add'>+{selected.adds}</span>
                            <span className='qaap-diff-del'>−{selected.dels}</span>
                        </span>
                        {!matchesMobileOneColumnLayout() && (
                            <button
                                type='button'
                                className='qaap-diff-review-icon-btn'
                                title={nls.localize('qaap/diff/openInEditor', 'Open in editor')}
                                onClick={() => this.onOpenInEditor(selected.path)}
                            >
                                <i className={codicon('go-to-file')} />
                            </button>
                        )}
                    </div>
                )}
            </header>
        );
    }

    protected renderToolbarActions(fileCount: number): React.ReactNode {
        return (
            <>
                <button
                    type='button'
                    className='qaap-diff-review-icon-btn'
                    title={nls.localize('qaap/diff/refresh', 'Refresh')}
                    aria-label={nls.localize('qaap/diff/refresh', 'Refresh')}
                    onClick={this.onRefresh}
                >
                    <i className={codicon('refresh')} />
                </button>
                {fileCount > 0 && this.bulkActionsEnabled && (
                    <button
                        type='button'
                        className='qaap-diff-review-icon-btn'
                        title={nls.localize('qaap/diff/discardAll', 'Discard all')}
                        aria-label={nls.localize('qaap/diff/discardAll', 'Discard all')}
                        onClick={this.onDiscardAll}
                    >
                        <i className={codicon('discard')} />
                    </button>
                )}
            </>
        );
    }

    protected renderDiff(): React.ReactNode {
        const file = this.files.find(f => f.path === this.selectedPath);
        const parts = file ? splitRepoRelativePath(file.path) : undefined;
        const showPaneHead = file && parts && (!this.workHubEmbed || !this.filesPanelCollapsed);
        return (
            <div className='qaap-diff-review-pane'>
                {showPaneHead && (
                    <div className='qaap-diff-review-pane-head'>
                        <i className={this.iconFor(file.path)} />
                        <div className='qaap-diff-review-pane-ident'>
                            <span className='qaap-diff-review-pane-base'>{parts.base}</span>
                            {parts.dir && (
                                <span className='qaap-diff-review-pane-dir'>{parts.dir}</span>
                            )}
                        </div>
                        <span className='qaap-diff-review-spacer' />
                        <span className='qaap-diff-review-stats'>
                            <span className='qaap-diff-add'>+{file.adds}</span>
                            <span className='qaap-diff-del'>−{file.dels}</span>
                        </span>
                        {!matchesMobileOneColumnLayout() && (
                            <button
                                type='button'
                                className='qaap-diff-review-icon-btn'
                                title={nls.localize('qaap/diff/openInEditor', 'Open in editor')}
                                onClick={() => this.onOpenInEditor(file.path)}
                            >
                                <i className={codicon('go-to-file')} />
                            </button>
                        )}
                    </div>
                )}
                <div className='qaap-diff-review-hunks'>
                    {this.renderHunkBody()}
                </div>
            </div>
        );
    }

    protected renderHunkBody(): React.ReactNode {
        if (this.loadingDiff) {
            return <div className='qaap-diff-review-note'>{nls.localize('qaap/diff/loading', 'Loading diff…')}</div>;
        }
        if (!this.diff) {
            return undefined;
        }
        if (this.diff.binary) {
            return <div className='qaap-diff-review-note'>{nls.localize('qaap/diff/binary', 'Binary file — open in the editor to inspect.')}</div>;
        }
        if (this.diff.hunks.length === 0) {
            return <div className='qaap-diff-review-note'>{nls.localize('qaap/diff/noHunks', 'No textual changes.')}</div>;
        }
        const selectedFile = this.selectedPath;
        const hunkActionsEnabled = this.bulkActionsEnabled && !!selectedFile && !this.runningFileAction;
        return this.diff.hunks.map((hunk, hunkIndex) => (
            <div key={hunkIndex} className='qaap-diff-review-hunk'>
                <div className='qaap-diff-review-hunk-header'>
                    <span className='qaap-diff-review-hunk-header-text'>{hunk.header}</span>
                    {hunkActionsEnabled && (
                        <span className='qaap-diff-review-hunk-actions'>
                            <button
                                type='button'
                                className='qaap-diff-review-hunk-btn qaap-mod-stage'
                                title={nls.localize('qaap/diff/stageHunk', 'Stage this hunk')}
                                aria-label={nls.localize('qaap/diff/stageHunk', 'Stage this hunk')}
                                disabled={!!this.activeBaseCommit()}
                                onClick={() => void this.runHunkAction(`${QAAP_GIT_REVIEW_API_PATH}/stage-hunk`, selectedFile!, hunkIndex)}
                            >
                                <i className={codicon('add')} aria-hidden='true' />
                            </button>
                            <button
                                type='button'
                                className='qaap-diff-review-hunk-btn qaap-mod-discard'
                                title={nls.localize('qaap/diff/discardHunk', 'Discard this hunk')}
                                aria-label={nls.localize('qaap/diff/discardHunk', 'Discard this hunk')}
                                disabled={!!this.activeBaseCommit()}
                                onClick={() => void this.runHunkAction(`${QAAP_GIT_REVIEW_API_PATH}/discard-hunk`, selectedFile!, hunkIndex)}
                            >
                                <i className={codicon('discard')} aria-hidden='true' />
                            </button>
                        </span>
                    )}
                </div>
                {hunk.lines.map((line, lineIndex) => (
                    <QaapDiffLine key={diffLineKey(line, lineIndex)} line={line} path={selectedFile} />
                ))}
            </div>
        ));
    }

    protected renderFooter(): React.ReactNode {
        if (!this.bulkActionsEnabled) {
            return undefined;
        }
        const disabled = this.runningBulkAction || this.files.length === 0;
        return (
            <div className='qaap-diff-review-footer'>
                <button
                    type='button'
                    className='qaap-diff-review-btn qaap-diff-review-btn--reject'
                    onClick={this.onDiscardAll}
                    disabled={disabled}
                >
                    {nls.localize('qaap/diff/reject', 'Reject')}
                </button>
                <button
                    type='button'
                    className='qaap-diff-review-btn qaap-diff-review-btn--accept'
                    onClick={this.onAcceptAll}
                    disabled={disabled}
                >
                    {nls.localize('qaap/diff/acceptAll', 'Accept all hunks')}
                </button>
            </div>
        );
    }

    protected iconFor(path: string): string {
        const uri = this.fileUri(path);
        return uri ? this.labelProvider.getIcon(uri) + ' qaap-diff-review-glyph' : codicon('file');
    }

    protected readonly onSelectFile = (path: string): void => {
        if (path !== this.selectedPath) {
            if (this.workHubEmbed && !this.transcriptEmbed) {
                this.filesPanelCollapsed = true;
            }
            void this.selectFile(path);
        }
    };

    protected readonly onOpenInEditor = (path: string): void => {
        // Mobile mode never opens the IDE editor (the buttons are hidden; this is the hard guard).
        if (matchesMobileOneColumnLayout()) {
            return;
        }
        const uri = this.fileUri(path);
        if (uri) {
            void open(this.openerService, uri);
        }
    };

    protected readonly onRefresh = (): void => {
        void this.refresh();
    };

    protected readonly onToggleFilesPanel = (): void => {
        this.filesPanelCollapsed = !this.filesPanelCollapsed;
        this.update();
    };

    protected readonly onPreviousFile = (): void => {
        this.navigateFile(-1);
    };

    protected readonly onNextFile = (): void => {
        this.navigateFile(1);
    };

    protected navigateFile(delta: number): void {
        const index = this.files.findIndex(f => f.path === this.selectedPath);
        if (index < 0) {
            return;
        }
        const next = this.files[index + delta];
        if (next) {
            void this.selectFile(next.path);
        }
    }

    protected readonly onToggleContextBlock = (path: string, blockKey: string): void => {
        const next = new Set(this.expandedContextBlocks.get(path));
        if (!next.delete(blockKey)) {
            next.add(blockKey);
        }
        this.expandedContextBlocks.set(path, next);
        this.update();
    };

    protected readonly onAcceptFile = (path: string): void => {
        void this.acceptFile(path);
    };

    protected readonly onRejectFile = (path: string): void => {
        void this.rejectFile(path);
    };

    protected readonly onRetryAgentFileDiff = (path: string): void => {
        void this.retryAgentFileDiff(path);
    };

    protected readonly onStageAgentHunk = (path: string, hunkIndex: number): void => {
        void this.runHunkAction(`${QAAP_GIT_REVIEW_API_PATH}/stage-hunk`, path, hunkIndex);
    };

    protected readonly onToggleAgentFile = (path: string): void => {
        if (this.expandedAgentFiles.has(path)) {
            this.expandedAgentFiles.delete(path);
        } else {
            this.expandedAgentFiles.add(path);
            this.agentFilesCollapsedByUser = false;
            if (this.files.every(file => this.expandedAgentFiles.has(file.path))) {
                this.agentExpandAllCapped = false;
            }
            if (!this.agentFileDiffs.has(path) && !this.loadingAgentDiffPaths.has(path)) {
                void this.loadAgentFileDiff(path);
            }
        }
        this.update();
    };

    protected async acceptFile(path: string): Promise<void> {
        await this.runFileAction(`${QAAP_GIT_REVIEW_API_PATH}/stage`, path);
    }

    protected async rejectFile(path: string): Promise<void> {
        await this.runFileAction(`${QAAP_GIT_REVIEW_API_PATH}/discard`, path);
    }

    protected async runHunkAction(endpoint: string, file: string, hunkIndex: number): Promise<void> {
        if (this.activeBaseCommit()) {
            // Hunk indexes come from the baseline diff; the hunk endpoints index against HEAD and the index.
            return;
        }
        if (this.runningFileAction || !this.rootFsPath || !this.bulkActionsEnabled) {
            return;
        }
        this.runningFileAction = true;
        this.error = undefined;
        this.update();
        try {
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ root: this.rootFsPath, file, hunkIndex }),
            });
            if (!response.ok) {
                throw await QaapUserFacingErrors.fromResponse(response, `request failed (${response.status})`);
            }
            await this.refresh();
        } catch (error) {
            this.error = error instanceof Error ? error.message : String(error);
            this.update();
        } finally {
            this.runningFileAction = false;
            this.update();
        }
    }

    protected async runFileAction(endpoint: string, file: string): Promise<void> {
        if (this.runningFileAction || !this.rootFsPath || !this.bulkActionsEnabled) {
            return;
        }
        this.runningFileAction = true;
        this.error = undefined;
        this.update();
        try {
            await this.postFileAction(endpoint, file);
            await this.refresh();
        } catch (error) {
            this.error = error instanceof Error ? error.message : String(error);
            this.update();
        } finally {
            this.runningFileAction = false;
            this.update();
        }
    }

    protected async postFileAction(endpoint: string, file: string): Promise<void> {
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ root: this.rootFsPath, file, ...(this.activeBaseCommit() ? { baseCommit: this.activeBaseCommit() } : {}) }),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response, `request failed (${response.status})`);
        }
    }

    protected async postBulkFileAction(endpoint: string, files: readonly string[]): Promise<void> {
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ root: this.rootFsPath, files, ...(this.activeBaseCommit() ? { baseCommit: this.activeBaseCommit() } : {}) }),
        });
        if (!response.ok) {
            throw await QaapUserFacingErrors.fromResponse(response, `request failed (${response.status})`);
        }
    }

    protected readonly onAcceptAll = (): void => {
        void this.runBulkAction('stage');
    };

    protected readonly onDiscardAll = (): void => {
        void this.runBulkAction('discard');
    };

    protected async runBulkAction(action: QaapBulkReviewAction): Promise<void> {
        if (this.runningBulkAction || !this.bulkActionsEnabled) {
            return;
        }
        this.runningBulkAction = true;
        this.error = undefined;
        this.update();
        try {
            await runQaapBulkReviewAction(action, this.files.map(file => file.path), {
                hasCommand: commandId => !!this.commandRegistry.getCommand(commandId),
                executeCommand: commandId => this.commands.executeCommand(commandId),
                runFileAction: (fileAction, file) => this.postFileAction(`${QAAP_GIT_REVIEW_API_PATH}/${fileAction}`, file),
                runBulkFileAction: (fileAction, files) => this.postBulkFileAction(`${QAAP_GIT_REVIEW_API_PATH}/${fileAction}`, files),
                confirmDiscardAll: fileCount => this.confirmDiscardAll(fileCount),
            });
            await this.refresh();
        } catch (error) {
            this.error = error instanceof Error ? error.message : String(error);
        } finally {
            this.runningBulkAction = false;
            this.update();
        }
    }

    protected async confirmDiscardAll(fileCount: number): Promise<boolean> {
        const confirmed = await new ConfirmDialog({
            title: nls.localize('qaap/diffReview/discardAllTitle', 'Discard all changes'),
            msg: nls.localize('qaap/diffReview/discardAllMessage', 'Discard the changes in {0} files? This cannot be undone.', fileCount),
            ok: nls.localize('qaap/diffReview/discardAllConfirm', 'Discard all'),
        }).open();
        return confirmed === true;
    }
}

function FileRow(props: {
    file: QaapGitChangedFile;
    selected: boolean;
    iconClass: string;
    compact?: boolean;
    onSelect: (path: string) => void;
    onOpenEditor: (path: string) => void;
}): React.ReactElement {
    const { file } = props;
    const { base, dir } = splitRepoRelativePath(file.path);
    const onSelect = React.useCallback(() => props.onSelect(file.path), [props, file.path]);
    const onOpen = React.useCallback((event: React.MouseEvent) => {
        event.stopPropagation();
        props.onOpenEditor(file.path);
    }, [props, file.path]);
    const rowClass = [
        'qaap-diff-review-row',
        props.selected ? 'qaap-diff-review-row--selected' : '',
        props.compact ? 'qaap-diff-review-row--compact' : '',
    ].filter(Boolean).join(' ');
    return (
        <div
            className={rowClass}
            onClick={onSelect}
            role='button'
            tabIndex={0}
            title={file.path}
            onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onSelect();
                }
            }}
        >
            <i className={props.iconClass} />
            <span className='qaap-diff-review-name'>
                <span className='qaap-diff-review-name-base'>{base}</span>
                {dir && <span className='qaap-diff-review-name-dir'>{dir}</span>}
            </span>
            <span className='qaap-diff-review-stats'>
                <span className='qaap-diff-add'>+{file.adds}</span>
                <span className='qaap-diff-del'>−{file.dels}</span>
            </span>
            {file.staged && (
                <span className='qaap-diff-review-approved' title='Staged'>
                    <i className={codicon('check')} />
                </span>
            )}
            {!matchesMobileOneColumnLayout() && (
                <button
                    type='button'
                    className='qaap-diff-review-open'
                    title={nls.localize('qaap/diff/openInEditor', 'Open in editor')}
                    onClick={onOpen}
                >
                    <i className={codicon('go-to-file')} />
                </button>
            )}
        </div>
    );
}

/** One scope option of the Changes header picker. */
function ScopeMenuItem(props: {
    scope: QaapDiffReviewScope;
    label: string;
    description: string;
    checked: boolean;
    onSelect: (scope: QaapDiffReviewScope) => void;
}): React.ReactElement {
    const { scope, onSelect } = props;
    const onClick = React.useCallback(() => onSelect(scope), [onSelect, scope]);
    return (
        <button
            type='button'
            role='menuitemradio'
            aria-checked={props.checked}
            className='qaap-agent-changes-menu-item qaap-mod-two-line'
            onClick={onClick}
        >
            <i className={codicon(props.checked ? 'check' : 'blank')} aria-hidden='true' />
            <span className='qaap-agent-changes-menu-item-text'>
                <span>{props.label}</span>
                <span className='qaap-agent-changes-menu-item-description'>{props.description}</span>
            </span>
        </button>
    );
}

/**
 * Horizontal pixel shift needed to keep a Changes dropdown inside both its panel and the viewport.
 * Returns `0` when the menu already fits within `[minLeft, maxRight]`.
 */
export function clampChangesMenuShiftX(
    menuRect: Pick<DOMRectReadOnly, 'left' | 'right'>,
    panelRect: Pick<DOMRectReadOnly, 'left' | 'right'>,
    viewportWidth: number,
    margin = 8,
): number {
    const minLeft = Math.max(margin, panelRect.left + margin);
    const maxRight = Math.min(viewportWidth - margin, panelRect.right - margin);
    let shiftX = 0;
    if (menuRect.left < minLeft) {
        shiftX = minLeft - menuRect.left;
    }
    if (menuRect.right + shiftX > maxRight) {
        shiftX -= (menuRect.right + shiftX) - maxRight;
    }
    if (menuRect.left + shiftX < minLeft) {
        shiftX = minLeft - menuRect.left;
    }
    return Math.round(shiftX);
}
