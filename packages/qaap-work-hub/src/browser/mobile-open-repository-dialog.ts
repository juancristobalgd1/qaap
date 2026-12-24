// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isQaapNewProjectDialogOpen } from '@theia/qaap-shared-core/lib/browser/qaap-new-project-dialog';
import { qaapAddProjectActions } from '@theia/qaap-shared-core/lib/browser/qaap-add-project-actions';
import { QaapUserFacingErrors } from '@theia/qaap-adapters/lib/common/qaap-user-facing-error';
import { nls } from '@theia/core/lib/common/nls';
import { QaapPlanLimit } from '@theia/qaap-adapters/lib/common/qaap-plan-limit';
import { parseQaapGithubRepositoryInput } from '@theia/qaap-adapters/lib/common/qaap-github-repository-input';
import {
    fetchQaapBilling,
    fetchQaapProjectResources,
    QaapApiRequestError,
    readQaapDesktopGithubCredential,
    saveQaapProjectResources,
    syncQaapAuthSessionFromServer,
    type QaapBillingApiResponse,
    signOutQaapAuth,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { readQaapSignedIn } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { environment } from '@theia/core/lib/common';
import { QAAP_GITHUB_SIGN_IN_REQUIRED_CODE } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    pollQaapGithubDeviceFlow,
    signOutQaapGithubDesktop,
    startQaapGithubDeviceFlow,
} from '@theia/qaap-adapters/lib/browser/qaap-github-device-client';
import { QaapGithubDeviceSignInDialog } from './qaap-github-device-sign-in-dialog';
import { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';
import type { Disposable } from '@theia/core/lib/common/disposable';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type {
    QaapGithubOpenRepositoryResponse,
    QaapGithubWorkspaceJobRequest,
    QaapProjectResourcesResponse,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    describeRepositoryImportPhase,
    QaapRepositoryImport,
} from '@theia/qaap-shared-core/lib/browser/qaap-repository-import-tracker';

export interface MobileOpenRepositoryDialogDelegate {
    /** Refresh the projects panel after a successful open / create. */
    onProjectsChanged?(nextProjects: MobileProjectEntry[]): void;
    /** Open / clone / create finished and the IDE workspace was switched. */
    onWorkspaceOpened?(): void;
    /** Opens the billing sheet; offered as the call to action when the plan's repository cap blocks a clone. */
    openBillingSheet?(): Promise<void>;
}

/**
 * Centered modal that mirrors the vscode.dev "Open repository" picker.
 * Lists the signed-in user's GitHub repositories, supports filtering by
 * name, and accepts a public `owner/repo` or github.com URL.
 */
/** One repository's memory choice: the sizes its plan offers, the size saved, and the size the user picked. */
interface MemoryChoiceState {
    readonly repo: string;
    readonly options: readonly number[];
    savedGb: number;
    memoryGb: number;
}

export class MobileOpenRepositoryDialog {

    protected readonly root: HTMLElement;
    protected readonly repositoriesTab: HTMLButtonElement;
    protected readonly cloneTab: HTMLButtonElement;
    protected readonly repositoriesPanel: HTMLElement;
    protected readonly clonePanel: HTMLElement;
    protected readonly statusRow: HTMLElement;
    protected readonly statusIcon: HTMLElement;
    protected readonly statusText: HTMLElement;
    protected readonly busyRow: HTMLElement;
    protected readonly busyText: HTMLElement;
    protected readonly filterInput: HTMLInputElement;
    protected readonly list: HTMLElement;
    protected readonly emptyState: HTMLElement;
    protected readonly footer: HTMLElement;
    protected readonly createButton: HTMLButtonElement;
    protected readonly createLocalButton: HTMLButtonElement;
    protected publicInput!: HTMLInputElement;
    protected publicSubmit!: HTMLButtonElement;
    protected publicError!: HTMLElement;
    protected readonly panels: HTMLElement;
    protected readonly tabs: HTMLElement;
    protected progressView!: HTMLElement;
    protected progressTitle!: HTMLElement;
    protected progressPhase!: HTMLElement;
    protected progressPercent!: HTMLElement;
    protected progressBar!: HTMLElement;
    protected progressFill!: HTMLElement;
    protected progressDetail!: HTMLElement;
    protected progressError!: HTMLElement;
    protected progressUpgrade!: HTMLButtonElement;
    protected progressSignIn!: HTMLButtonElement;
    protected progressHint!: HTMLElement;
    protected progressCancel!: HTMLButtonElement;
    protected progressRetry!: HTMLButtonElement;
    protected progressBack!: HTMLButtonElement;

    /** Import shown by the progress view; it keeps running when the dialog is closed. */
    /** Starter: the single memory size is shown as muted info; Pro picks memory per repository. */
    protected memoryInfoRow!: HTMLElement;
    protected memoryInfoValue!: HTMLElement;
    /** Memory sizes of the signed-in plan, once the billing snapshot answered. */
    protected planMemoryOptions: readonly number[] | undefined;
    /** Pro: the repository picked from the list, waiting for its memory choice before it opens. */
    protected memoryPrompt!: HTMLElement;
    protected memoryPromptState: MemoryChoiceState | undefined;
    /** Pro: memory choice for the repository typed into the clone field. */
    protected publicMemory!: HTMLElement;
    protected publicMemoryState: MemoryChoiceState | undefined;
    protected publicMemoryToken = 0;
    protected publicMemoryTimer: number | undefined;
    protected activeImport: QaapRepositoryImport | undefined;
    protected activeImportListener: Disposable | undefined;
    /** Element focused before the dialog opened, restored on close. */
    protected previousFocus: HTMLElement | undefined;

    protected visible = false;
    protected loading = false;
    protected busy = false;
    protected repositories: MobileProjectEntry[] = [];
    protected loadError: string | undefined;
    /** Code of the last list failure (desktop: `github_sign_in_required`), kept beside the message. */
    protected loadErrorCode: string | undefined;
    protected signInDialog: QaapGithubDeviceSignInDialog | undefined;
    protected desktopSignOutButton: HTMLButtonElement | undefined;
    protected query = '';
    protected activeTab: 'repositories' | 'clone' = 'repositories';
    protected readonly onKeyDown = (ev: KeyboardEvent): void => {
        if (ev.key === 'Escape' && this.visible) {
            // Leave Escape to the nested "New project" dialog while it is on top.
            if (this.busy || isQaapNewProjectDialogOpen()) {
                return;
            }
            ev.stopPropagation();
            this.hide();
        }
    };

    constructor(
        protected readonly service: MobileProjectsService,
        protected readonly delegate: MobileOpenRepositoryDialogDelegate = {},
    ) {
        this.root = document.createElement('div');
        this.root.className = 'theia-mobile-open-repo';
        this.root.setAttribute('role', 'dialog');
        this.root.setAttribute('aria-modal', 'true');
        this.root.setAttribute('aria-hidden', 'true');
        this.root.hidden = true;

        const backdrop = document.createElement('div');
        backdrop.className = 'theia-mobile-open-repo-backdrop';
        backdrop.addEventListener('click', () => this.hide());

        const sheet = document.createElement('section');
        sheet.className = 'theia-mobile-open-repo-sheet';

        sheet.append(this.createHeader());
        sheet.append(this.createDescription());
        this.memoryInfoRow = this.createMemoryInfoRow();
        sheet.append(this.memoryInfoRow);

        const tabs = this.tabs = document.createElement('div');
        tabs.className = 'theia-mobile-open-repo-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', nls.localize('qaap/mobileOpenRepo/tabsLabel', 'Repository source'));

        this.repositoriesTab = this.createTabButton(
            'theia-mobile-open-repo-tab-repositories',
            'theia-mobile-open-repo-panel-repositories',
            'repositories',
            nls.localize('qaap/mobileOpenRepo/myRepositories', 'My repositories'),
            'codicon-github-inverted'
        );
        this.cloneTab = this.createTabButton(
            'theia-mobile-open-repo-tab-clone',
            'theia-mobile-open-repo-panel-clone',
            'clone',
            nls.localize('qaap/mobileOpenRepo/cloneRepository', 'Clone repository'),
            'codicon-repo-clone'
        );
        tabs.append(this.repositoriesTab, this.cloneTab);
        sheet.append(tabs);

        this.repositoriesPanel = document.createElement('section');
        this.repositoriesPanel.id = 'theia-mobile-open-repo-panel-repositories';
        this.repositoriesPanel.className = 'theia-mobile-open-repo-panel theia-mod-repositories';
        this.repositoriesPanel.setAttribute('role', 'tabpanel');
        this.repositoriesPanel.setAttribute('aria-labelledby', this.repositoriesTab.id);

        this.statusRow = document.createElement('div');
        this.statusRow.className = 'theia-mobile-open-repo-status';
        this.statusIcon = document.createElement('span');
        this.statusIcon.className = 'theia-mobile-open-repo-status-icon codicon codicon-github-inverted';
        this.statusIcon.setAttribute('aria-hidden', 'true');
        this.statusText = document.createElement('span');
        this.statusText.className = 'theia-mobile-open-repo-status-text';
        this.statusRow.append(this.statusIcon, this.statusText);
        this.repositoriesPanel.append(this.statusRow);

        this.busyRow = document.createElement('div');
        this.busyRow.className = 'theia-mobile-open-repo-busy';
        this.busyRow.hidden = true;
        const busyIcon = document.createElement('span');
        busyIcon.className = 'codicon codicon-loading codicon-modifier-spin';
        busyIcon.setAttribute('aria-hidden', 'true');
        this.busyText = document.createElement('span');
        this.busyText.className = 'theia-mobile-open-repo-busy-text';
        this.busyText.textContent = '';
        this.busyRow.append(busyIcon, this.busyText);
        this.repositoriesPanel.append(this.busyRow);

        const filterWrap = document.createElement('div');
        filterWrap.className = 'theia-mobile-open-repo-filter';
        const filterIcon = document.createElement('span');
        filterIcon.className = 'codicon codicon-search';
        filterIcon.setAttribute('aria-hidden', 'true');
        this.filterInput = document.createElement('input');
        this.filterInput.type = 'search';
        this.filterInput.className = 'theia-mobile-open-repo-filter-input';
        this.filterInput.placeholder = nls.localize(
            'qaap/mobileOpenRepo/filterPlaceholder',
            'Filter repos by name...'
        );
        this.filterInput.addEventListener('input', () => {
            this.query = this.filterInput.value.trim().toLowerCase();
            this.renderList();
        });
        filterWrap.append(filterIcon, this.filterInput);
        this.repositoriesPanel.append(filterWrap);
        this.memoryPrompt = document.createElement('section');
        this.memoryPrompt.className = 'theia-mobile-open-repo-memory-prompt';
        this.memoryPrompt.hidden = true;
        this.repositoriesPanel.append(this.memoryPrompt);

        this.list = document.createElement('div');
        this.list.className = 'theia-mobile-open-repo-list';
        this.list.setAttribute('role', 'listbox');
        this.repositoriesPanel.append(this.list);

        this.emptyState = document.createElement('div');
        this.emptyState.className = 'theia-mobile-open-repo-empty';
        this.emptyState.hidden = true;
        this.repositoriesPanel.append(this.emptyState);

        this.footer = document.createElement('div');
        this.footer.className = 'theia-mobile-open-repo-footer';
        this.createLocalButton = document.createElement('button');
        this.createLocalButton.type = 'button';
        this.createLocalButton.className = 'theia-mobile-open-repo-create';
        this.createLocalButton.innerHTML = '<span class="codicon codicon-new-folder" aria-hidden="true"></span> ' +
            nls.localize('qaap/newProject/menuLocal', 'New local project');
        this.createLocalButton.addEventListener('click', () => { void this.onCreateNew('local'); });
        this.createButton = document.createElement('button');
        this.createButton.type = 'button';
        this.createButton.className = 'theia-mobile-open-repo-create';
        this.createButton.innerHTML = '<span class="codicon codicon-github" aria-hidden="true"></span> ' +
            nls.localize('qaap/newProject/menuGithub', 'New GitHub repository');
        this.createButton.addEventListener('click', () => { void this.onCreateNew('github'); });
        this.footer.append(this.createLocalButton, this.createButton);
        if (this.service.isDesktop()) {
            const openLocalButton = document.createElement('button');
            openLocalButton.type = 'button';
            openLocalButton.className = 'theia-mobile-open-repo-create';
            openLocalButton.innerHTML = '<span class="codicon codicon-folder-opened" aria-hidden="true"></span> ' +
                nls.localize('theia/qaap-work-hub/openLocalProject', 'Open local project');
            openLocalButton.addEventListener('click', () => { void this.onOpenLocal(); });
            this.footer.append(openLocalButton);
        }
        // Entries other packages add (the desktop app's "Open SSH server…"); none in the browser app.
        for (const action of qaapAddProjectActions.getActions()) {
            const actionButton = document.createElement('button');
            actionButton.type = 'button';
            actionButton.className = 'theia-mobile-open-repo-create';
            const actionIcon = document.createElement('span');
            actionIcon.className = `codicon ${action.iconClass}`;
            actionIcon.setAttribute('aria-hidden', 'true');
            actionButton.append(actionIcon, ` ${action.label}`);
            actionButton.addEventListener('click', () => {
                this.hide();
                void Promise.resolve().then(() => action.run()).catch(error => console.error(`Project action '${action.id}' failed`, error));
            });
            this.footer.append(actionButton);
        }
        this.repositoriesPanel.append(this.footer);

        this.clonePanel = this.createClonePanel();

        const panels = this.panels = document.createElement('div');
        panels.className = 'theia-mobile-open-repo-panels';
        panels.append(this.repositoriesPanel, this.clonePanel);
        sheet.append(panels);
        sheet.append(this.createProgressView());
        this.setActiveTab('repositories');

        this.root.append(backdrop, sheet);
    }

    get node(): HTMLElement {
        return this.root;
    }

    isVisible(): boolean {
        return this.visible;
    }

    async show(): Promise<void> {
        if (this.visible) {
            return;
        }
        this.visible = true;
        const focused = typeof document !== 'undefined' ? document.activeElement : undefined;
        this.previousFocus = focused instanceof HTMLElement && !this.root.contains(focused) ? focused : undefined;
        this.root.hidden = false;
        this.root.setAttribute('aria-hidden', 'false');
        // Reflow before adding the visible class so the open transition runs.
        void this.root.offsetWidth;
        this.root.classList.add('theia-mod-visible');
        document.addEventListener('keydown', this.onKeyDown, true);
        if (this.activeImport && !this.activeImport.running) {
            // Its outcome was already reported in the background.
            this.detachImport();
        }
        if (this.activeImport) {
            // Reopened while the import keeps running: take it back from the snackbar.
            this.activeImport.presenter = 'foreground';
            MobileSnackbar.dismiss();
            this.attachImport(this.activeImport);
        } else {
            this.setActiveTab('repositories');
        }
        this.renderConnectedStatus();
        void this.refreshPlanMemoryInfo();
        await this.reloadRepositories();
    }

    hide(): void {
        if (!this.visible) {
            return;
        }
        this.visible = false;
        this.root.classList.remove('theia-mod-visible');
        // Hiding a subtree that still holds focus (its Close button) is blocked by the browser and leaves assistive
        // technology on a hidden control: release the focus first.
        const focused = this.root.ownerDocument.activeElement;
        if (focused instanceof HTMLElement && this.root.contains(focused)) {
            focused.blur();
        }
        this.root.setAttribute('aria-hidden', 'true');
        document.removeEventListener('keydown', this.onKeyDown, true);
        window.setTimeout(() => {
            if (!this.visible) {
                this.root.hidden = true;
            }
        }, 280);
        this.clearPublicError();
        this.hideMemoryPrompt();
        const repositoryImport = this.activeImport;
        if (repositoryImport?.running) {
            // Closing never stops the import: the snackbar keeps showing progress and the project
            // appears in the list when it is done (without switching the workspace under the user).
            this.service.watchGithubRepositoryImportInBackground(repositoryImport, next => this.delegate.onProjectsChanged?.(next));
        } else if (repositoryImport) {
            // A failed or cancelled import is not shown again on the next open.
            this.detachImport();
        }
        const previousFocus = this.previousFocus;
        this.previousFocus = undefined;
        if (previousFocus && previousFocus.isConnected) {
            previousFocus.focus();
        }
    }

    protected createHeader(): HTMLElement {
        const header = document.createElement('header');
        header.className = 'theia-mobile-open-repo-header';

        const titleWrap = document.createElement('div');
        titleWrap.className = 'theia-mobile-open-repo-title-wrap';
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-repo';
        icon.setAttribute('aria-hidden', 'true');
        const title = document.createElement('h2');
        title.className = 'theia-mobile-open-repo-title';
        title.textContent = nls.localize('qaap/mobileOpenRepo/title', 'Open or Add Project');
        titleWrap.append(icon, title);

        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'theia-mobile-open-repo-close';
        closeBtn.setAttribute('aria-label', nls.localize('qaap/mobileOpenRepo/close', 'Close'));
        const closeIcon = document.createElement('span');
        closeIcon.className = 'codicon codicon-close';
        closeIcon.setAttribute('aria-hidden', 'true');
        closeBtn.append(closeIcon);
        closeBtn.addEventListener('click', () => this.hide());

        header.append(titleWrap, closeBtn);
        return header;
    }

    protected createTabButton(id: string, panelId: string, tab: 'repositories' | 'clone', label: string, iconClass: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.id = id;
        button.type = 'button';
        button.className = 'theia-mobile-open-repo-tab';
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-controls', panelId);
        button.addEventListener('click', () => this.setActiveTab(tab));
        const icon = document.createElement('span');
        icon.className = `codicon ${iconClass}`;
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.textContent = label;
        button.append(icon, text);
        return button;
    }

    protected setActiveTab(tab: 'repositories' | 'clone'): void {
        this.activeTab = tab;
        const repositoriesActive = tab === 'repositories';
        this.repositoriesTab.classList.toggle('theia-mod-active', repositoriesActive);
        this.cloneTab.classList.toggle('theia-mod-active', !repositoriesActive);
        this.repositoriesTab.setAttribute('aria-selected', String(repositoriesActive));
        this.cloneTab.setAttribute('aria-selected', String(!repositoriesActive));
        this.repositoriesTab.tabIndex = repositoriesActive ? 0 : -1;
        this.cloneTab.tabIndex = repositoriesActive ? -1 : 0;
        this.repositoriesPanel.hidden = !repositoriesActive;
        this.clonePanel.hidden = repositoriesActive;
        if (!repositoriesActive) {
            window.setTimeout(() => this.publicInput.focus(), 0);
        }
    }

    protected createProgressView(): HTMLElement {
        const view = this.progressView = document.createElement('section');
        view.className = 'theia-mobile-open-repo-progress';
        view.hidden = true;
        view.setAttribute('aria-live', 'polite');

        this.progressTitle = document.createElement('div');
        this.progressTitle.className = 'theia-mobile-open-repo-progress-title';

        const phaseRow = document.createElement('div');
        phaseRow.className = 'theia-mobile-open-repo-progress-phase-row';
        this.progressPhase = document.createElement('span');
        this.progressPhase.className = 'theia-mobile-open-repo-progress-phase';
        this.progressPercent = document.createElement('span');
        this.progressPercent.className = 'theia-mobile-open-repo-progress-percent';
        phaseRow.append(this.progressPhase, this.progressPercent);

        this.progressBar = document.createElement('div');
        this.progressBar.className = 'theia-mobile-open-repo-progress-bar';
        this.progressBar.setAttribute('role', 'progressbar');
        this.progressBar.setAttribute('aria-valuemin', '0');
        this.progressBar.setAttribute('aria-valuemax', '100');
        this.progressFill = document.createElement('div');
        this.progressFill.className = 'theia-mobile-open-repo-progress-fill';
        this.progressBar.append(this.progressFill);

        this.progressDetail = document.createElement('div');
        this.progressDetail.className = 'theia-mobile-open-repo-progress-detail';

        this.progressError = document.createElement('p');
        this.progressError.className = 'theia-mobile-open-repo-progress-error';
        this.progressError.setAttribute('role', 'alert');
        this.progressError.hidden = true;

        this.progressUpgrade = document.createElement('button');
        this.progressUpgrade.type = 'button';
        this.progressUpgrade.hidden = true;
        this.progressUpgrade.className = 'theia-mobile-open-repo-progress-action theia-mod-primary theia-mobile-open-repo-progress-upgrade';
        this.progressUpgrade.textContent = QaapPlanLimit.ctaLabel('repo_limit');
        this.progressUpgrade.addEventListener('click', () => {
            // Close the picker first so the billing sheet is not stacked under it.
            this.hide();
            void this.delegate.openBillingSheet?.();
        });

        // GitHub refused the stored token during the import: the same reconnect action the list offers.
        this.progressSignIn = document.createElement('button');
        this.progressSignIn.type = 'button';
        this.progressSignIn.hidden = true;
        this.progressSignIn.className = 'theia-mobile-open-repo-progress-action theia-mod-primary theia-mobile-open-repo-progress-signin';
        this.progressSignIn.textContent = nls.localize('qaap/mobileOpenRepo/githubSignInAgain', 'Sign in with GitHub again');
        this.progressSignIn.addEventListener('click', () => void this.signInToGithubAgain());

        this.progressHint = document.createElement('p');
        this.progressHint.className = 'theia-mobile-open-repo-progress-hint';
        this.progressHint.textContent = nls.localize(
            'qaap/mobileOpenRepo/progressHint',
            'You can close this window: the import keeps running and the project will appear in your list.'
        );

        const actions = document.createElement('div');
        actions.className = 'theia-mobile-open-repo-progress-actions';
        this.progressBack = this.createProgressButton(
            nls.localize('qaap/mobileOpenRepo/progressBack', 'Back'), 'theia-mod-secondary', () => this.onProgressBack());
        this.progressCancel = this.createProgressButton(
            nls.localize('qaap/mobileOpenRepo/progressCancel', 'Cancel import'), 'theia-mod-secondary', () => { void this.onProgressCancel(); });
        this.progressRetry = this.createProgressButton(
            nls.localize('qaap/mobileOpenRepo/progressRetry', 'Retry'), 'theia-mod-primary', () => this.onProgressRetry());
        actions.append(this.progressBack, this.progressCancel, this.progressRetry);

        view.append(this.progressTitle, phaseRow, this.progressBar, this.progressDetail, this.progressError, this.progressUpgrade, this.progressSignIn, this.progressHint, actions);
        return view;
    }

    protected createProgressButton(label: string, modifier: string, onClick: () => void): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `theia-mobile-open-repo-progress-action ${modifier}`;
        button.textContent = label;
        button.addEventListener('click', onClick);
        return button;
    }

    /** Start (or join) an import and show its progress instead of the tabs. */
    protected startImport(request: QaapGithubWorkspaceJobRequest, label: string): QaapRepositoryImport {
        const repositoryImport = this.service.startGithubRepositoryImport(request, label);
        repositoryImport.presenter = 'foreground';
        this.attachImport(repositoryImport);
        return repositoryImport;
    }

    protected attachImport(repositoryImport: QaapRepositoryImport): void {
        if (this.activeImport !== repositoryImport) {
            this.detachImport();
            this.activeImport = repositoryImport;
            repositoryImport.result.then(
                result => this.onImportSucceeded(repositoryImport, result),
                () => undefined,
            );
        }
        this.activeImportListener?.dispose();
        this.activeImportListener = repositoryImport.onDidChange(() => this.renderProgress());
        this.root.classList.add('theia-mod-importing');
        this.tabs.hidden = true;
        this.panels.hidden = true;
        this.progressView.hidden = false;
        this.renderProgress();
        window.setTimeout(() => {
            if (this.visible && this.activeImport === repositoryImport) {
                (repositoryImport.running ? this.progressCancel : this.progressRetry).focus();
            }
        }, 0);
    }

    protected detachImport(): void {
        this.activeImportListener?.dispose();
        this.activeImportListener = undefined;
        this.activeImport = undefined;
        this.root.classList.remove('theia-mod-importing');
        this.tabs.hidden = false;
        this.panels.hidden = false;
        this.progressView.hidden = true;
    }

    protected renderProgress(): void {
        const repositoryImport = this.activeImport;
        if (!repositoryImport) {
            return;
        }
        const job = repositoryImport.job;
        const running = job.state === 'running';
        const failed = job.state === 'failed' || job.state === 'cancelled';
        this.progressView.classList.toggle('theia-mod-failed', failed);
        this.progressTitle.textContent = job.kind === 'open'
            ? nls.localize('qaap/mobileOpenRepo/progressTitleOpen', 'Opening {0}', job.label)
            : nls.localize('qaap/mobileOpenRepo/progressTitleClone', 'Cloning {0}', job.label);
        this.progressPhase.textContent = failed
            ? (job.state === 'cancelled'
                ? nls.localize('qaap/mobileOpenRepo/progressCancelled', 'Import cancelled')
                : nls.localize('qaap/mobileOpenRepo/progressFailed', 'Import failed'))
            : describeRepositoryImportPhase(job.phase, job.kind);
        const percent = typeof job.percent === 'number' ? Math.max(0, Math.min(100, job.percent)) : undefined;
        this.progressPercent.textContent = running && percent !== undefined ? `${percent}%` : '';
        this.progressBar.hidden = failed;
        this.progressBar.classList.toggle('theia-mod-indeterminate', running && percent === undefined);
        if (percent !== undefined) {
            this.progressBar.setAttribute('aria-valuenow', String(percent));
            this.progressFill.style.width = `${percent}%`;
        } else {
            this.progressBar.removeAttribute('aria-valuenow');
            this.progressFill.style.width = '';
        }
        this.progressDetail.textContent = running ? job.detail ?? '' : '';
        this.progressDetail.hidden = !this.progressDetail.textContent;
        const planLimited = job.state === 'failed' && QaapPlanLimit.isPlanLimitCode(job.errorCode);
        // `github_sign_in_required` is the desktop app's code (no stored GitHub credential); on the web only an
        // expired session gets the reconnect action, as in the repository list.
        const signInAgain = job.state === 'failed'
            && (job.errorCode === 'session_expired' || (environment.electron.is() && job.errorCode === QAAP_GITHUB_SIGN_IN_REQUIRED_CODE));
        this.progressError.textContent = planLimited
            ? QaapPlanLimit.describe(job.limitReason ?? 'repo_limit', { limit: job.limit, activeRepositories: job.activeRepositories })
            : signInAgain
                ? nls.localize('qaap/mobileOpenRepo/githubImportSessionExpired', 'Your GitHub access expired. Sign in with GitHub again to import this repository.')
                : job.state === 'failed' ? job.error ?? '' : '';
        this.progressError.hidden = !this.progressError.textContent;
        this.progressUpgrade.hidden = !(planLimited && this.delegate.openBillingSheet);
        this.progressSignIn.hidden = !signInAgain;
        this.progressHint.hidden = !running;
        this.progressCancel.hidden = !running;
        this.progressRetry.hidden = !failed;
        this.progressBack.hidden = running;
    }

    protected async onImportSucceeded(repositoryImport: QaapRepositoryImport, result: QaapGithubOpenRepositoryResponse): Promise<void> {
        // Closed dialog: the background watcher lists the project without switching workspaces.
        if (this.activeImport !== repositoryImport || repositoryImport.presenter !== 'foreground' || !this.visible) {
            return;
        }
        let next: MobileProjectEntry[] | undefined;
        try {
            next = await this.service.finishGithubRepositoryImport(result, true);
        } catch (err) {
            this.progressError.textContent = QaapUserFacingErrors.toMessageAndLog(err);
            this.progressError.hidden = false;
            return;
        }
        if (this.activeImport === repositoryImport) {
            this.detachImport();
        }
        if (next) {
            this.repositories = next;
            this.renderList();
            this.delegate.onProjectsChanged?.(next);
            this.delegate.onWorkspaceOpened?.();
        }
        this.hide();
    }

    protected async onProgressCancel(): Promise<void> {
        const repositoryImport = this.activeImport;
        if (!repositoryImport?.running) {
            return;
        }
        this.progressCancel.disabled = true;
        try {
            await repositoryImport.cancel();
        } finally {
            this.progressCancel.disabled = false;
        }
    }

    protected onProgressRetry(): void {
        const repositoryImport = this.activeImport;
        if (!repositoryImport || repositoryImport.running) {
            return;
        }
        this.startImport(repositoryImport.request, repositoryImport.job.label);
    }

    protected onProgressBack(): void {
        const repositoryImport = this.activeImport;
        if (repositoryImport?.running) {
            return;
        }
        const tab = repositoryImport?.request.kind === 'clone' ? 'clone' : 'repositories';
        this.detachImport();
        this.setActiveTab(tab);
    }

    protected createDescription(): HTMLElement {
        const description = document.createElement('p');
        description.className = 'theia-mobile-open-repo-description';
        description.textContent = nls.localize(
            'qaap/mobileOpenRepo/description',
            'Choose one of your GitHub repositories, or clone another repository by URL.'
        );
        return description;
    }

    protected createClonePanel(): HTMLElement {
        const section = document.createElement('section');
        section.id = 'theia-mobile-open-repo-panel-clone';
        section.className = 'theia-mobile-open-repo-panel theia-mod-clone';
        section.setAttribute('role', 'tabpanel');
        section.setAttribute('aria-labelledby', this.cloneTab.id);

        const label = document.createElement('div');
        label.className = 'theia-mobile-open-repo-section-label';
        label.textContent = nls.localize('qaap/mobileOpenRepo/publicLabel', 'Repository URL');

        const hint = document.createElement('p');
        hint.className = 'theia-mobile-open-repo-section-hint';
        hint.textContent = nls.localize(
            'qaap/mobileOpenRepo/publicHint',
            'Paste owner/repo or a github.com link. Public repositories work without signing in.'
        );

        const inputRow = document.createElement('div');
        inputRow.className = 'theia-mobile-open-repo-public-row';
        this.publicInput = document.createElement('input');
        this.publicInput.type = 'text';
        this.publicInput.className = 'theia-mobile-open-repo-public-input';
        this.publicInput.placeholder = nls.localize(
            'qaap/mobileOpenRepo/publicPlaceholder',
            'facebook/react or https://github.com/microsoft/vscode'
        );
        this.publicInput.spellcheck = false;
        this.publicInput.autocomplete = 'off';
        this.publicInput.addEventListener('input', () => {
            this.clearPublicError();
            this.schedulePublicMemoryRefresh();
        });
        this.publicInput.addEventListener('keydown', ev => {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                void this.onSubmitPublic();
            }
        });

        this.publicSubmit = document.createElement('button');
        this.publicSubmit.type = 'button';
        this.publicSubmit.className = 'theia-mobile-open-repo-public-submit';
        this.publicSubmit.textContent = nls.localize('qaap/mobileOpenRepo/cloneAction', 'Clone');
        this.publicSubmit.addEventListener('click', () => { void this.onSubmitPublic(); });

        this.publicError = document.createElement('p');
        this.publicError.className = 'theia-mobile-open-repo-public-error';
        this.publicError.hidden = true;

        inputRow.append(this.publicInput, this.publicSubmit);
        this.publicMemory = document.createElement('div');
        this.publicMemory.className = 'theia-mobile-open-repo-memory-public';
        this.publicMemory.hidden = true;
        section.append(label, hint, inputRow, this.publicMemory, this.publicError);
        return section;
    }

    protected renderConnectedStatus(): void {
        // Desktop runs in local mode with a placeholder user (provider `gitlab`): only a GitHub user counts.
        const connected = this.service.getConnectedUser();
        const user = environment.electron.is() ? (connected?.provider === 'github' ? connected : undefined) : connected;
        // Desktop without a Qaap session: the user's own credential (gh, GH_TOKEN) still lists their repositories.
        const credential = !user && environment.electron.is() ? readQaapDesktopGithubCredential() : undefined;
        this.statusRow.classList.toggle('theia-mod-signed-in', !!user || !!credential);
        this.statusRow.classList.toggle('theia-mod-signed-out', !user && !credential);
        if (!user && credential) {
            this.statusText.textContent = credential.source === 'gh-cli'
                ? nls.localize('qaap/mobileOpenRepo/connectedViaGh', 'Connected as {0} through the GitHub CLI', credential.user.login)
                : nls.localize('qaap/mobileOpenRepo/connectedViaCredential', 'Connected as {0} with your GitHub credential', credential.user.login);
        } else if (user && this.loadErrorCode === 'session_expired') {
            // The Qaap session is valid but GitHub refused its token: "Connected as" above "access expired" read as a
            // contradiction (staging, 24 Nov 2026). The list below offers the new sign-in.
            this.statusRow.classList.remove('theia-mod-signed-in');
            this.statusRow.classList.add('theia-mod-signed-out');
            this.statusText.textContent = nls.localize(
                'qaap/mobileOpenRepo/githubAccessExpiredFor',
                'GitHub access for {0} expired',
                user.login || user.name
            );
        } else if (user) {
            this.statusText.textContent = nls.localize(
                'qaap/mobileOpenRepo/connectedAs',
                'Connected as {0}',
                user.login || user.name
            );
        } else {
            this.statusText.textContent = nls.localize(
                'qaap/mobileOpenRepo/notConnected',
                'Not signed in to GitHub. Public URLs still work.'
            );
        }
        if (environment.electron.is()) {
            this.renderDesktopSignOut(!!user);
        }
    }

    protected renderDesktopSignOut(connected: boolean): void {
        if (!this.desktopSignOutButton) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'theia-mobile-open-repo-progress-action theia-mod-secondary theia-mobile-open-repo-signout';
            button.textContent = nls.localize('qaap/mobileOpenRepo/signOutGithub', 'Sign out of GitHub');
            button.addEventListener('click', () => void this.signOutOfGithub());
            this.desktopSignOutButton = button;
        }
        this.desktopSignOutButton.hidden = !connected;
        if (connected && !this.desktopSignOutButton.isConnected) {
            this.statusRow.append(this.desktopSignOutButton);
        }
    }

    /** Desktop: the prompt that replaces "could not load" when GitHub is not signed in. */
    protected renderDesktopSignInPrompt(): void {
        const text = document.createElement('p');
        text.className = 'theia-mobile-open-repo-signin-text';
        text.textContent = nls.localize('qaap/githubDevice/importPrompt', 'Sign in with GitHub to import your repositories.');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-mobile-open-repo-progress-action theia-mod-primary theia-mobile-github-device-button';
        button.textContent = nls.localize('qaap/githubDevice/signInButton', 'Sign in with GitHub');
        button.addEventListener('click', () => this.openGithubSignIn());
        this.emptyState.replaceChildren(text, button);
    }

    /**
     * The stored GitHub token expired or was revoked: the Qaap session is still valid, so the header can say
     * "Connected as"; only GitHub needs a new sign-in. Desktop runs the device flow; the web signs out and back in,
     * which renews the token through the GitHub OAuth sign-in.
     */
    protected renderGithubSessionExpiredPrompt(): void {
        const text = document.createElement('p');
        text.className = 'theia-mobile-open-repo-signin-text';
        text.textContent = nls.localize(
            'qaap/mobileOpenRepo/githubSessionExpired',
            'Your GitHub access expired. Sign in with GitHub again to see your repositories.',
        );
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-mobile-open-repo-progress-action theia-mod-primary theia-mobile-github-device-button';
        button.textContent = nls.localize('qaap/mobileOpenRepo/githubSignInAgain', 'Sign in with GitHub again');
        button.addEventListener('click', () => void this.signInToGithubAgain());
        this.emptyState.replaceChildren(text, button);
    }

    protected async signInToGithubAgain(): Promise<void> {
        if (environment.electron.is()) {
            this.openGithubSignIn();
            return;
        }
        await signOutQaapAuth().catch(() => undefined);
        window.location.assign('/?signin=1');
    }

    protected openGithubSignIn(): void {
        if (!this.signInDialog) {
            this.signInDialog = new QaapGithubDeviceSignInDialog({
                api: { start: startQaapGithubDeviceFlow, poll: pollQaapGithubDeviceFlow },
                openExternal: url => this.service.windowService.openNewWindow(url, { external: true }),
                onSignedIn: () => void this.onGithubSignedIn(),
            });
            // An overlay of its own: the repository dialog itself has no size, so a child would be clipped.
            document.body.append(this.signInDialog.node);
        }
        void this.signInDialog.open();
    }

    protected async onGithubSignedIn(): Promise<void> {
        await syncQaapAuthSessionFromServer().catch(() => false);
        this.loadErrorCode = undefined;
        this.loadError = undefined;
        await this.reloadRepositories();
    }

    protected async signOutOfGithub(): Promise<void> {
        await signOutQaapGithubDesktop().catch(() => undefined);
        await this.reloadRepositories();
    }

    protected async reloadRepositories(): Promise<void> {
        this.loading = true;
        this.loadError = undefined;
        this.loadErrorCode = undefined;
        this.list.classList.add('theia-mod-loading');
        this.renderConnectedStatus();
        this.renderList();
        if (readQaapSignedIn()) {
            // A timed-out session read must not leave the list stuck in its loading state.
            await syncQaapAuthSessionFromServer().catch(() => false);
            this.renderConnectedStatus();
        }
        try {
            this.repositories = await this.service.listGithubRepositories();
        } catch (err) {
            this.repositories = [];
            this.loadErrorCode = err instanceof QaapApiRequestError
                ? err.code
                : (err as { code?: unknown } | undefined)?.code === 'session_expired' ? 'session_expired' : undefined;
            this.loadError = QaapUserFacingErrors.toMessageAndLog(err);
        }
        this.loading = false;
        this.renderConnectedStatus();
        this.list.classList.remove('theia-mod-loading');
        this.renderList();
    }

    protected renderList(): void {
        this.list.replaceChildren();
        if (this.loading && this.repositories.length === 0) {
            const placeholder = document.createElement('div');
            placeholder.className = 'theia-mobile-open-repo-placeholder';
            placeholder.textContent = nls.localize(
                'qaap/mobileOpenRepo/loading',
                'Loading repositories…'
            );
            this.list.append(placeholder);
            this.emptyState.hidden = true;
            return;
        }
        const filtered = this.applyFilter(this.repositories);
        if (filtered.length === 0) {
            this.emptyState.hidden = false;
            if (this.loadErrorCode === QAAP_GITHUB_SIGN_IN_REQUIRED_CODE && environment.electron.is()) {
                this.renderDesktopSignInPrompt();
                return;
            }
            if (this.loadErrorCode === 'session_expired') {
                this.renderGithubSessionExpiredPrompt();
                return;
            }
            if (this.loadError) {
                this.emptyState.textContent = nls.localize(
                    'qaap/mobileOpenRepo/loadFailed',
                    'Could not load repositories: {0}. Sign out and sign in again with GitHub.',
                    this.loadError
                );
            } else if (this.query) {
                this.emptyState.textContent = nls.localize(
                    'qaap/mobileOpenRepo/noFilterResults',
                    'No repositories match your filter.'
                );
            } else if (this.service.getConnectedUser() || (environment.electron.is() && readQaapDesktopGithubCredential())) {
                this.emptyState.textContent = nls.localize(
                    'qaap/mobileOpenRepo/noRepositories',
                    'No repositories yet. Use Clone repository to open a public GitHub URL.'
                );
            } else {
                this.emptyState.textContent = nls.localize(
                    'qaap/mobileOpenRepo/signInHint',
                    'Sign in with GitHub to see your repositories here.'
                );
            }
            return;
        }
        this.emptyState.hidden = true;
        for (const project of filtered) {
            this.list.append(this.createListItem(project));
        }
    }

    protected applyFilter(projects: MobileProjectEntry[]): MobileProjectEntry[] {
        if (!this.query) {
            return projects;
        }
        const q = this.query;
        return projects.filter(p =>
            p.name.toLowerCase().includes(q)
            || p.github?.fullName.toLowerCase().includes(q)
            || p.branch.toLowerCase().includes(q)
        );
    }

    protected createListItem(project: MobileProjectEntry): HTMLElement {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'theia-mobile-open-repo-item';
        item.setAttribute('role', 'option');
        if (project.isCurrent) {
            item.classList.add('theia-mod-current');
        }

        const avatar = document.createElement('span');
        avatar.className = 'theia-mobile-open-repo-avatar';
        avatar.style.background = project.color;
        avatar.textContent = this.service.getInitials(project.name);

        const meta = document.createElement('span');
        meta.className = 'theia-mobile-open-repo-meta';
        const nameRow = document.createElement('span');
        nameRow.className = 'theia-mobile-open-repo-name-row';
        const name = document.createElement('span');
        name.className = 'theia-mobile-open-repo-name';
        name.textContent = project.github?.fullName ?? project.name;
        nameRow.append(name);
        if (project.github?.private) {
            const tag = document.createElement('span');
            tag.className = 'theia-mobile-open-repo-tag';
            tag.textContent = nls.localize('qaap/mobileOpenRepo/private', 'PRIVATE');
            nameRow.append(tag);
        }
        meta.append(nameRow);
        if (project.task && project.task !== '—') {
            const desc = document.createElement('span');
            desc.className = 'theia-mobile-open-repo-desc';
            desc.textContent = project.task;
            meta.append(desc);
        }

        item.append(avatar, meta);
        item.addEventListener('click', () => { void this.onSelectRepository(project); });
        return item;
    }

    protected async onSubmitPublic(): Promise<void> {
        const value = this.publicInput.value.trim();
        if (!value) {
            this.showPublicError(nls.localize(
                'qaap/mobileOpenRepo/publicRequired',
                'Paste an owner/repo or github.com URL.'
            ));
            return;
        }
        if (!parseQaapGithubRepositoryInput(value)) {
            this.showPublicError(nls.localize(
                'qaap/mobileOpenRepo/publicInvalid',
                'Use the form owner/repo or a github.com URL.'
            ));
            return;
        }
        this.clearPublicError();
        const repo = parseQaapGithubRepositoryInput(value);
        const fullName = repo ? `${repo.owner}/${repo.name}` : undefined;
        const state = fullName && this.publicMemoryState?.repo === fullName ? this.publicMemoryState : undefined;
        if (!await this.applyMemoryChoice(state, this.publicError)) {
            return;
        }
        this.startImport({ kind: 'clone', repository: value }, this.service.formatRepositoryLabel(value));
    }

    protected async onSelectRepository(project: MobileProjectEntry): Promise<void> {
        if (!project.github) {
            return;
        }
        const { owner, name, fullName } = project.github;
        // Starter has one memory size: open straight away, the info row already says so.
        // Desktop has no workspace memory at all (local disk): open straight away as well.
        if (environment.electron.is() || this.planMemoryOptions?.length === 1) {
            this.startImport({ kind: 'open', owner, name }, fullName);
            return;
        }
        let resources: QaapProjectResourcesResponse | undefined;
        try {
            resources = await fetchQaapProjectResources(fullName);
        } catch {
            resources = undefined;
        }
        if (resources && resources.options.length > 1) {
            this.showMemoryPrompt(project, {
                repo: fullName,
                options: resources.options,
                savedGb: resources.memoryGb,
                memoryGb: resources.memoryGb,
            });
            return;
        }
        this.startImport({ kind: 'open', owner, name }, fullName);
    }

    /** Starter: "2 GB · Upgrade to Pro for 4 GB" as muted info. Hidden on Pro, where each repository picks its own. */
    protected createMemoryInfoRow(): HTMLElement {
        const row = document.createElement('div');
        row.className = 'theia-mobile-open-repo-memory theia-mod-info';
        row.hidden = true;
        const label = document.createElement('span');
        label.className = 'theia-mobile-open-repo-memory-label';
        label.textContent = nls.localize('qaap/mobileOpenRepo/memoryLabel', 'Workspace memory');
        this.memoryInfoValue = document.createElement('span');
        this.memoryInfoValue.className = 'theia-mobile-open-repo-memory-value';
        row.append(label, this.memoryInfoValue);
        return row;
    }

    protected async refreshPlanMemoryInfo(): Promise<void> {
        let billing: QaapBillingApiResponse | undefined;
        try {
            billing = await fetchQaapBilling();
        } catch {
            billing = undefined;
        }
        this.planMemoryOptions = billing?.entitlements.memoryOptionsGb;
        // Desktop keeps projects on this computer's disk: no workspace memory is shown.
        const starterOnly = !environment.electron.is() && this.planMemoryOptions?.length === 1;
        this.memoryInfoRow.hidden = !starterOnly;
        this.memoryInfoValue.replaceChildren();
        if (!starterOnly || !this.planMemoryOptions) {
            return;
        }
        const current = document.createElement('span');
        current.textContent = `${nls.localize('qaap/mobileOpenRepo/memoryGb', '{0} GB', String(this.planMemoryOptions[0]))} · `;
        const upgrade = document.createElement('button');
        upgrade.type = 'button';
        upgrade.className = 'theia-mobile-open-repo-memory-upgrade';
        upgrade.textContent = nls.localize('qaap/mobileOpenRepo/memoryUpgrade', 'Upgrade to Pro for {0} GB', '4');
        upgrade.hidden = !this.delegate.openBillingSheet;
        upgrade.addEventListener('click', () => {
            // Close the picker first so the billing sheet is not stacked under it.
            this.hide();
            void this.delegate.openBillingSheet?.();
        });
        this.memoryInfoValue.append(current, upgrade);
    }

    /** A segmented "2 GB | 4 GB" choice for one repository's memory; `state.memoryGb` follows the tap. */
    protected createMemoryPicker(state: MemoryChoiceState): HTMLElement {
        const row = document.createElement('div');
        row.className = 'theia-mobile-open-repo-memory';
        const label = document.createElement('span');
        label.className = 'theia-mobile-open-repo-memory-label';
        label.textContent = nls.localize('qaap/mobileOpenRepo/memoryLabel', 'Workspace memory');
        const group = document.createElement('div');
        group.className = 'theia-mobile-open-repo-memory-choices';
        group.setAttribute('role', 'radiogroup');
        group.setAttribute('aria-label', label.textContent ?? 'Workspace memory');
        const choices: HTMLButtonElement[] = [];
        const sync = (): void => {
            for (const choice of choices) {
                const active = Number(choice.dataset.memoryGb) === state.memoryGb;
                choice.classList.toggle('theia-mod-selected', active);
                choice.setAttribute('aria-checked', active ? 'true' : 'false');
            }
        };
        for (const gb of state.options) {
            const choice = document.createElement('button');
            choice.type = 'button';
            choice.className = 'theia-mobile-open-repo-memory-choice';
            choice.setAttribute('role', 'radio');
            choice.dataset.memoryGb = String(gb);
            choice.textContent = nls.localize('qaap/mobileOpenRepo/memoryGb', '{0} GB', String(gb));
            choice.addEventListener('click', () => {
                state.memoryGb = gb;
                sync();
            });
            choices.push(choice);
            group.append(choice);
        }
        sync();
        row.append(label, group);
        return row;
    }

    protected showMemoryPrompt(project: MobileProjectEntry, state: MemoryChoiceState): void {
        this.memoryPromptState = state;
        this.memoryPrompt.replaceChildren();
        const title = document.createElement('p');
        title.className = 'theia-mobile-open-repo-memory-title';
        title.textContent = nls.localize('qaap/mobileOpenRepo/memoryPromptTitle', 'Workspace memory for {0}', state.repo);
        const error = document.createElement('p');
        error.className = 'theia-mobile-open-repo-public-error';
        error.setAttribute('role', 'alert');
        error.hidden = true;
        const actions = document.createElement('div');
        actions.className = 'theia-mobile-open-repo-memory-actions';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'theia-mobile-open-repo-memory-cancel';
        cancel.textContent = nls.localize('qaap/mobileOpenRepo/memoryCancel', 'Cancel');
        cancel.addEventListener('click', () => this.hideMemoryPrompt());
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'theia-mobile-open-repo-memory-open';
        open.textContent = nls.localize('qaap/mobileOpenRepo/memoryOpen', 'Open repository');
        open.addEventListener('click', () => { void this.onConfirmMemoryPrompt(project, open, error); });
        actions.append(cancel, open);
        this.memoryPrompt.append(title, this.createMemoryPicker(state), error, actions);
        this.memoryPrompt.hidden = false;
    }

    protected hideMemoryPrompt(): void {
        this.memoryPromptState = undefined;
        this.memoryPrompt.hidden = true;
        this.memoryPrompt.replaceChildren();
    }

    protected async onConfirmMemoryPrompt(project: MobileProjectEntry, open: HTMLButtonElement, error: HTMLElement): Promise<void> {
        const state = this.memoryPromptState;
        if (!state || !project.github) {
            return;
        }
        open.disabled = true;
        const saved = await this.applyMemoryChoice(state, error);
        open.disabled = false;
        if (!saved) {
            return;
        }
        this.hideMemoryPrompt();
        this.startImport(
            { kind: 'open', owner: project.github.owner, name: project.github.name },
            project.github.fullName,
        );
    }

    /** POSTs the memory choice when it differs from the saved one; on failure the open is held back and the error shown. */
    protected async applyMemoryChoice(state: MemoryChoiceState | undefined, errorEl: HTMLElement): Promise<boolean> {
        if (!state || state.memoryGb === state.savedGb) {
            return true;
        }
        try {
            await saveQaapProjectResources({ repo: state.repo, memoryGb: state.memoryGb });
            state.savedGb = state.memoryGb;
            return true;
        } catch (error) {
            errorEl.textContent = QaapUserFacingErrors.toMessageAndLog(error as Error);
            errorEl.hidden = false;
            return false;
        }
    }

    protected schedulePublicMemoryRefresh(): void {
        window.clearTimeout(this.publicMemoryTimer);
        this.publicMemoryTimer = window.setTimeout(() => { void this.refreshPublicMemory(); }, 400);
    }

    /** Pro: once the typed URL is a valid repository, load its saved memory and show the choice. */
    protected async refreshPublicMemory(): Promise<void> {
        const token = ++this.publicMemoryToken;
        const repo = parseQaapGithubRepositoryInput(this.publicInput.value);
        const fullName = repo ? `${repo.owner}/${repo.name}` : undefined;
        if (!fullName || environment.electron.is() || this.planMemoryOptions?.length === 1) {
            this.publicMemoryState = undefined;
            this.publicMemory.replaceChildren();
            this.publicMemory.hidden = true;
            return;
        }
        if (this.publicMemoryState?.repo === fullName) {
            return;
        }
        let resources: QaapProjectResourcesResponse | undefined;
        try {
            resources = await fetchQaapProjectResources(fullName);
        } catch {
            resources = undefined;
        }
        if (token !== this.publicMemoryToken) {
            return;
        }
        if (!resources || resources.options.length < 2) {
            this.publicMemoryState = undefined;
            this.publicMemory.replaceChildren();
            this.publicMemory.hidden = true;
            return;
        }
        this.publicMemoryState = {
            repo: fullName,
            options: resources.options,
            savedGb: resources.memoryGb,
            memoryGb: resources.memoryGb,
        };
        this.publicMemory.replaceChildren(this.createMemoryPicker(this.publicMemoryState));
        this.publicMemory.hidden = false;
    }

    /**
     * Opens the naming dialog WITHOUT the busy state: the busy state disables the controls that
     * would close it (and made Escape a no-op). Success then closes this dialog as before.
     */
    protected async onCreateNew(kind: 'local' | 'github'): Promise<void> {
        const next = kind === 'local'
            ? await this.service.createLocalProject()
            : await this.service.createGithubProject();
        this.finishProjectsAction(next);
    }

    /** Desktop: opens a folder on this computer that the user picks with the native dialog. */
    protected async onOpenLocal(): Promise<void> {
        this.finishProjectsAction(await this.service.openLocalProject());
    }

    protected finishProjectsAction(next: MobileProjectEntry[] | undefined): void {
        if (next) {
            this.repositories = next;
            this.renderList();
            this.delegate.onProjectsChanged?.(next);
            this.delegate.onWorkspaceOpened?.();
            this.hide();
        }
    }

    protected async runWithBusy(action: () => Promise<MobileProjectEntry[] | undefined>, busyMessage: string): Promise<void> {
        this.setBusy(true, busyMessage);
        try {
            const next = await action();
            if (next) {
                this.repositories = next;
                this.renderList();
                this.delegate.onProjectsChanged?.(next);
                this.delegate.onWorkspaceOpened?.();
                this.hide();
            }
        } finally {
            this.setBusy(false);
        }
    }

    protected setBusy(busy: boolean, message?: string): void {
        this.busy = busy;
        this.root.classList.toggle('theia-mod-busy', busy);
        this.publicSubmit.disabled = busy;
        this.publicInput.disabled = busy;
        this.filterInput.disabled = busy;
        this.repositoriesTab.disabled = busy;
        this.cloneTab.disabled = busy;
        this.createButton.disabled = busy;
        this.createLocalButton.disabled = busy;
        this.busyRow.hidden = !busy;
        this.busyText.textContent = busy
            ? (message ?? nls.localize('qaap/mobileOpenRepo/busyDefault', 'Working…'))
            : '';
        this.updatePublicSubmitLabel();
    }

    protected updatePublicSubmitLabel(): void {
        if (this.busy) {
            this.publicSubmit.textContent = nls.localize('qaap/mobileOpenRepo/cloningAction', 'Cloning…');
            return;
        }
        this.publicSubmit.textContent = nls.localize('qaap/mobileOpenRepo/cloneAction', 'Clone');
    }

    protected showPublicError(message: string): void {
        this.publicError.textContent = message;
        this.publicError.hidden = false;
    }

    protected clearPublicError(): void {
        if (!this.publicError.hidden) {
            this.publicError.hidden = true;
            this.publicError.textContent = '';
        }
    }
}
