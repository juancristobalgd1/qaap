// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { FrontendApplicationStateService } from '@theia/core/lib/browser/frontend-application-state';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import {
    QAAP_DEFAULT_BRANCH_SYNC_INTERVAL_MS,
    QAAP_DEFAULT_BRANCH_SYNC_SNOOZE_MS,
    effectiveDefaultBranchAutoSync,
    shouldOfferDefaultBranchSyncNotice,
    type QaapDefaultBranchSyncStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import { QaapWorkHubComposerPromptService } from './qaap-work-hub-composer-prompt-service';
import { QaapDefaultBranchSyncClient } from './qaap-default-branch-sync-client';
import {
    showDefaultBranchSyncNotice,
    type QaapDefaultBranchSyncNoticeController,
} from './qaap-default-branch-sync-notice';

/** Coalesces the burst of project/workspace events that one project switch fires. */
const PROJECT_CHANGE_DEBOUNCE_MS = 1_500;
/** Long enough to read a project name and a count. */
const SYNCED_TOAST_MS = 8_000;

/** What a status result asks the frontend to do. */
export type QaapDefaultBranchSyncDecision = 'sync' | 'offer' | 'none';

/**
 * - `sync`: auto-sync is effectively on (project override, else the global switch) and the branch is behind and safe to fast-forward.
 * - `offer`: auto-sync is effectively off, the user never decided for this project, the branch is behind and the 24h snooze is not running: show the card.
 * - `none`: everything else. Dirty / diverged / busy under auto-sync are deliberately silent (retried on the next
 *   tick), so a background sync never nags.
 */
export function decideDefaultBranchSyncAction(status: QaapDefaultBranchSyncStatus | undefined, now: number): QaapDefaultBranchSyncDecision {
    if (!status) {
        return 'none';
    }
    if (effectiveDefaultBranchAutoSync(status.preference, status.autoSyncAll)) {
        return status.state === 'behind' ? 'sync' : 'none';
    }
    return shouldOfferDefaultBranchSyncNotice(status, now) ? 'offer' : 'none';
}

/**
 * Keeps the local default branch of the current Work Hub project fast-forwarded.
 *
 * On project open/change and every {@link QAAP_DEFAULT_BRANCH_SYNC_INTERVAL_MS} while the page is visible it asks the
 * backend for the status. With auto-sync on it syncs without asking and shows a short toast only when commits arrived;
 * otherwise it offers the "Keep <branch> up to date?" card (once per snooze). The backend owns the preference and the
 * snooze, so both follow the user across devices.
 * Every failure is swallowed: no project, no backend (browser-only) or a rejected cwd just means no card.
 */
@injectable()
export class QaapDefaultBranchSyncContribution implements FrontendApplicationContribution {

    @inject(FrontendApplicationStateService)
    protected readonly stateService: FrontendApplicationStateService;

    @inject(QaapDefaultBranchSyncClient)
    protected readonly client: QaapDefaultBranchSyncClient;

    @inject(QaapProjectBootstrapService) @optional()
    protected readonly bootstrap: QaapProjectBootstrapService | undefined;

    @inject(QaapWorkHubComposerPromptService) @optional()
    protected readonly hubPanels: QaapWorkHubComposerPromptService | undefined;

    @inject(WorkspaceService) @optional()
    protected readonly workspace: WorkspaceService | undefined;

    @inject(MessageService) @optional()
    protected readonly messages: MessageService | undefined;

    protected readonly toDispose = new DisposableCollection();
    protected pendingSyncMessage: string | undefined;
    protected notice: QaapDefaultBranchSyncNoticeController | undefined;
    /** Project the card on screen belongs to. */
    protected noticeCwd: string | undefined;
    /**
     * Projects whose card was dismissed in this page, with the time (covers a failed snooze request). It only keeps the
     * card from reappearing for the snooze window; status checks and automatic syncs are never skipped because of it.
     */
    protected readonly dismissedCwds = new Map<string, number>();
    protected checking = false;
    /** The accepted card is saving the choice and syncing: checks wait. */
    protected accepting = false;
    protected lastCheckAt = 0;
    protected changeTimer: number | undefined;
    protected disposed = false;

    onStart(): void {
        void this.stateService.reachedState('ready').then(() => {
            if (this.disposed) {
                return;
            }
            this.start();
        });
    }

    onStop(): void {
        this.disposed = true;
        this.toDispose.dispose();
        this.pendingSyncMessage = undefined;
        this.hideNotice();
    }

    protected start(): void {
        const scheduleCheck = (): void => this.scheduleProjectCheck();
        if (this.bootstrap) {
            this.toDispose.push(this.bootstrap.onDidChangeHubProjectRoot(scheduleCheck));
        }
        if (this.hubPanels) {
            this.toDispose.push(this.hubPanels.onDidChangeSelectedProjectCwd(scheduleCheck));
        }
        if (this.workspace) {
            this.toDispose.push(this.workspace.onWorkspaceChanged(scheduleCheck));
        }
        this.toDispose.push(this.client.onDidChangePreferences?.(scheduleCheck) ?? Disposable.NULL);
        const interval = window.setInterval(() => {
            if (window.document.visibilityState === 'visible') {
                void this.check();
            }
        }, QAAP_DEFAULT_BRANCH_SYNC_INTERVAL_MS);
        this.toDispose.push(Disposable.create(() => window.clearInterval(interval)));
        const onVisible = (): void => {
            if (window.document.visibilityState !== 'visible') {
                return;
            }
            this.showPendingSyncMessage();
            if (Date.now() - this.lastCheckAt >= QAAP_DEFAULT_BRANCH_SYNC_INTERVAL_MS) {
                void this.check();
            }
        };
        window.document.addEventListener('visibilitychange', onVisible);
        this.toDispose.push(Disposable.create(() => window.document.removeEventListener('visibilitychange', onVisible)));
        this.toDispose.push(Disposable.create(() => {
            if (this.changeTimer !== undefined) {
                window.clearTimeout(this.changeTimer);
                this.changeTimer = undefined;
            }
        }));
        void this.check();
    }

    protected scheduleProjectCheck(): void {
        if (this.disposed) {
            return;
        }
        if (this.changeTimer !== undefined) {
            window.clearTimeout(this.changeTimer);
        }
        this.changeTimer = window.setTimeout(() => {
            this.changeTimer = undefined;
            void this.check();
        }, PROJECT_CHANGE_DEBOUNCE_MS);
    }

    /**
     * The project the Work Hub shows: the one its header / composer chip names (the cwd agent turns from the landing
     * run in), else the root it pinned (`hubPinnedWorkspaceRoot`, set when a project card is
     * opened, task worktrees included: the backend resolves those to the source repository), else the bootstrap
     * service's active root, else the first root of the open workspace. `undefined` while no project is open.
     */
    protected resolveProjectCwd(): string | undefined {
        const selected = this.hubPanels?.resolveSelectedProjectCwd();
        if (selected) {
            return selected;
        }
        const root = this.bootstrap?.hubPinnedWorkspaceRoot
            ?? this.bootstrap?.activeWorkspaceRoot
            ?? this.workspace?.tryGetRoots()[0]?.resource;
        return root?.path.toString() || undefined;
    }

    /** One status round for the current project; never throws. */
    async check(): Promise<void> {
        if (this.disposed || this.checking || this.accepting) {
            return;
        }
        const cwd = this.resolveProjectCwd();
        if (this.noticeCwd !== undefined && this.noticeCwd !== cwd) {
            this.hideNotice();
        }
        if (!cwd) {
            return;
        }
        this.checking = true;
        this.lastCheckAt = Date.now();
        try {
            const status = await this.client.status(cwd);
            // The project may have changed while the request ran.
            if (this.disposed || this.resolveProjectCwd() !== cwd) {
                return;
            }
            const decision = decideDefaultBranchSyncAction(status, this.now());
            if (decision !== 'offer' && this.noticeCwd === cwd) {
                // Settings turned auto-sync on (or the branch caught up) while the card was open.
                this.hideNotice();
            }
            if (decision === 'sync') {
                this.announceSync(cwd, await this.client.sync(cwd));
            } else if (decision === 'offer' && this.noticeCwd !== cwd && !this.isDismissed(cwd)) {
                this.offer(cwd, status);
            }
        } catch (error) {
            console.debug('[qaap] default-branch sync check skipped', error);
        } finally {
            this.checking = false;
        }
    }

    protected now(): number {
        return Date.now();
    }

    /** Dismissed in this page less than one snooze window ago. */
    protected isDismissed(cwd: string): boolean {
        const at = this.dismissedCwds.get(cwd);
        if (at === undefined) {
            return false;
        }
        if (this.now() - at < QAAP_DEFAULT_BRANCH_SYNC_SNOOZE_MS) {
            return true;
        }
        this.dismissedCwds.delete(cwd);
        return false;
    }

    protected offer(cwd: string, status: QaapDefaultBranchSyncStatus): void {
        const branch = status.defaultBranch ?? '';
        if (!branch) {
            return;
        }
        this.hideNotice();
        this.noticeCwd = cwd;
        this.notice = showDefaultBranchSyncNotice(
            { branch, behind: status.behind },
            {
                onAccept: () => void this.accept(cwd, branch),
                onDismiss: () => this.dismiss(cwd),
            },
        );
    }

    /** "Not now", the close button and Escape: hide now, snooze for 24h server-side (shared across devices). */
    protected dismiss(cwd: string): void {
        this.dismissedCwds.set(cwd, this.now());
        this.hideNotice();
        this.client.updatePreference({ cwd, snooze: true }).catch(error => console.debug('[qaap] default-branch snooze failed', error));
    }

    /** "Keep it up to date": remember the choice, sync now, then report in one line. */
    protected async accept(cwd: string, branch: string): Promise<void> {
        const notice = this.notice;
        notice?.setBusy(true);
        this.accepting = true;
        try {
            await this.client.updatePreference({ cwd, autoSync: true });
            const result = await this.client.sync(cwd);
            this.accepting = false;
            this.hideNotice();
            this.report(branch, result);
        } catch (error) {
            notice?.setBusy(false);
            this.accepting = false;
            const reason = error instanceof Error ? error.message : String(error);
            this.messages?.warn(nls.localize(
                'theia/qaap-work-hub/defaultBranchSync/failed', 'Could not update local {0}: {1}', branch, reason));
        }
    }

    /** One short toast after an automatic sync that brought commits; every other outcome stays silent. */
    protected announceSync(cwd: string, result: QaapDefaultBranchSyncStatus): void {
        const commits = result.syncedCommits ?? 0;
        if (!result.synced || commits < 1 || this.disposed) {
            return;
        }
        // The backend names the source project: `cwd` or the checkout of the branch may be a linked worktree.
        const root = (result.projectLabel ?? cwd).replace(/\\/g, '/').replace(/\/+$/, '');
        const project = root.slice(root.lastIndexOf('/') + 1) || root;
        this.pendingSyncMessage = commits === 1
            ? nls.localize('theia/qaap-work-hub/defaultBranchSync/autoSyncedOne', '{0} updated: 1 new commit.', project)
            : nls.localize('theia/qaap-work-hub/defaultBranchSync/autoSyncedMany', '{0} updated: {1} new commits.', project, commits);
        if (window.document.visibilityState === 'visible') {
            this.showPendingSyncMessage();
        }
    }

    protected showPendingSyncMessage(): void {
        if (this.pendingSyncMessage) {
            MobileSnackbar.show(this.pendingSyncMessage, { kind: 'success', duration: SYNCED_TOAST_MS });
            this.pendingSyncMessage = undefined;
        }
    }

    protected report(branch: string, result: QaapDefaultBranchSyncStatus): void {
        const messages = this.messages;
        if (!messages) {
            return;
        }
        if (result.synced) {
            const commits = result.syncedCommits ?? 0;
            messages.info(commits === 1
                ? nls.localize('theia/qaap-work-hub/defaultBranchSync/syncedOne', 'Updated local {0} ({1} commit).', branch, commits)
                : nls.localize('theia/qaap-work-hub/defaultBranchSync/syncedMany', 'Updated local {0} ({1} commits).', branch, commits));
            return;
        }
        switch (result.state) {
            case 'up-to-date':
                messages.info(nls.localize('theia/qaap-work-hub/defaultBranchSync/upToDate', 'Local {0} is already up to date.', branch));
                break;
            case 'dirty':
                messages.warn(nls.localize('theia/qaap-work-hub/defaultBranchSync/dirty',
                    'Local {0} has uncommitted changes, so it was not updated. It stays on automatic sync.', branch));
                break;
            case 'diverged':
                messages.warn(nls.localize('theia/qaap-work-hub/defaultBranchSync/diverged',
                    'Local {0} has commits that are not on origin, so it was not updated.', branch));
                break;
            case 'busy':
                messages.info(nls.localize('theia/qaap-work-hub/defaultBranchSync/busy',
                    'An agent is working on {0}. It will be updated later.', branch));
                break;
            default:
                messages.warn(nls.localize('theia/qaap-work-hub/defaultBranchSync/notUpdated',
                    'Could not update local {0} right now.', branch));
        }
    }

    protected hideNotice(): void {
        this.notice?.dispose();
        this.notice = undefined;
        this.noticeCwd = undefined;
    }
}
