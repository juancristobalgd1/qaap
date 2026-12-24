// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import { QAAP_PR_AUTOFIX_DEFAULT_MAX_ATTEMPTS } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-watch';
import {
    applyQaapGitPreferencesPatch,
    QAAP_GIT_AUTOFIX_MAX_ATTEMPTS,
    qaapWorktreeRetentionChoices,
    type QaapGitPreferences,
    type QaapGitPreferencesCapabilities,
    type QaapGitPreferencesPatch,
    type QaapGitPreferencesResponse,
    type QaapGitWorktreeRetentionDays,
} from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';
import { MobileWorkHubDefaultBranchSection, type MobileWorkHubDefaultBranchSectionOptions } from './mobile-work-hub-default-branch-section';

export interface MobileWorkHubGitPreferencesApi {
    get(): Promise<QaapGitPreferencesResponse>;
    update(patch: QaapGitPreferencesPatch): Promise<QaapGitPreferencesResponse>;
}

export interface MobileWorkHubGitSectionOptions {
    readonly client: MobileWorkHubGitPreferencesApi;
    /** The Sync group is the default-branch section; its own switch and project list stay as they are. */
    readonly sync: MobileWorkHubDefaultBranchSectionOptions;
}

/** The author name and email are both set or both empty; checked here so the rule shows before a request is sent. */
export function checkQaapCommitAuthorPair(name: string, email: string): string | undefined {
    return !!name !== !!email
        ? nls.localize('theia/qaap-work-hub/gitSettings/authorPair', 'Enter both an author name and an email, or clear both.')
        : undefined;
}

/**
 * Settings → Git: the Sync group (the default-branch section), then Pull requests, Commits and Worktrees. Every change
 * shows at once and is reverted with a visible message when the server refuses it. Until the preferences load, the
 * groups show a skeleton; if they cannot load, only the Sync group keeps working.
 */
export class MobileWorkHubGitSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly sync: MobileWorkHubDefaultBranchSection;
    protected readonly status: HTMLElement;
    protected readonly pullRequestGroup: HTMLElement;
    protected readonly commitsGroup: HTMLElement;
    protected readonly worktreesGroup: HTMLElement;
    protected readonly pullRequestBody: HTMLElement;
    protected readonly commitsBody: HTMLElement;
    protected readonly worktreesBody: HTMLElement;

    protected preferences: QaapGitPreferences = {};
    protected capabilities: QaapGitPreferencesCapabilities | undefined;
    protected loadFailed: string | undefined;
    protected disposed = false;

    protected modeSelect: HTMLSelectElement | undefined;
    protected autofixRow: HTMLElement | undefined;
    protected autofixToggle: HTMLButtonElement | undefined;
    protected attemptsRow: HTMLElement | undefined;
    protected attemptsSelect: HTMLSelectElement | undefined;
    protected nameInput: HTMLInputElement | undefined;
    protected emailInput: HTMLInputElement | undefined;
    protected commitError: HTMLElement | undefined;
    protected retentionSelect: HTMLSelectElement | undefined;

    constructor(protected readonly options: MobileWorkHubGitSectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-git-settings';

        const title = document.createElement('h3');
        title.className = 'qaap-git-settings-title';
        title.textContent = nls.localize('theia/qaap-work-hub/gitSettings/title', 'Git');
        this.status = document.createElement('p');
        this.status.className = 'qaap-git-settings-status';
        this.status.setAttribute('role', 'status');
        this.status.hidden = true;

        this.sync = new MobileWorkHubDefaultBranchSection({ ...options.sync, embedded: true });
        this.pullRequestBody = this.createBody();
        this.commitsBody = this.createBody();
        this.worktreesBody = this.createBody();
        this.pullRequestGroup = this.createGroup('qaap-git-settings-pull-requests-heading',
            nls.localize('theia/qaap-work-hub/gitSettings/groupPullRequests', 'Pull requests'), this.pullRequestBody);
        this.commitsGroup = this.createGroup('qaap-git-settings-commits-heading',
            nls.localize('theia/qaap-work-hub/gitSettings/groupCommits', 'Commits'), this.commitsBody);
        this.worktreesGroup = this.createGroup('qaap-git-settings-worktrees-heading',
            nls.localize('theia/qaap-work-hub/gitSettings/groupWorktrees', 'Worktrees'), this.worktreesBody);

        const groups = document.createElement('div');
        groups.className = 'qaap-git-settings-groups';
        groups.append(
            this.createGroup('qaap-git-settings-sync-heading', nls.localize('theia/qaap-work-hub/gitSettings/groupSync', 'Sync'), this.sync.node),
            this.pullRequestGroup,
            this.commitsGroup,
            this.worktreesGroup,
        );
        this.node.append(title, this.status, groups);
    }

    /** Loads the preferences and the Sync group. Safe to call again: the controls are rebuilt from the answer. */
    async show(): Promise<void> {
        const syncLoaded = this.sync.show();
        this.renderBodies();
        try {
            this.accept(await this.options.client.get());
            this.loadFailed = undefined;
        } catch (error) {
            this.loadFailed = error instanceof Error ? error.message : String(error);
        }
        if (this.disposed) {
            return;
        }
        this.renderBodies();
        await syncLoaded;
    }

    dispose(): void {
        this.disposed = true;
        this.sync.dispose();
        this.node.remove();
    }

    protected accept(response: QaapGitPreferencesResponse): void {
        this.preferences = response.preferences ?? {};
        this.capabilities = response.capabilities;
    }

    protected createBody(): HTMLElement {
        const body = document.createElement('div');
        body.className = 'qaap-git-settings-body';
        return body;
    }

    protected createGroup(headingId: string, heading: string, body: HTMLElement): HTMLElement {
        const group = document.createElement('section');
        group.className = 'qaap-git-settings-group';
        const title = document.createElement('h4');
        title.className = 'qaap-git-settings-group-title';
        title.id = headingId;
        title.textContent = heading;
        group.setAttribute('aria-labelledby', headingId);
        group.append(title, body);
        return group;
    }

    /** Skeletons while loading, the failure message when the preferences cannot load, else the controls. */
    protected renderBodies(): void {
        const bodies = [this.pullRequestBody, this.commitsBody, this.worktreesBody];
        if (this.loadFailed !== undefined || !this.capabilities) {
            const pending = this.loadFailed === undefined;
            for (const body of bodies) {
                body.replaceChildren();
                const element = document.createElement('div');
                if (pending) {
                    element.className = 'q-skeleton qaap-git-settings-skeleton';
                    element.setAttribute('aria-hidden', 'true');
                } else {
                    element.className = 'q-empty qaap-git-settings-error';
                    element.setAttribute('role', 'alert');
                    element.textContent = nls.localize('theia/qaap-work-hub/gitSettings/loadFailed',
                        'Could not load the Git settings: {0}', this.loadFailed);
                }
                body.append(element);
            }
            return;
        }
        this.buildPullRequestBody();
        this.buildCommitsBody();
        this.buildWorktreesBody();
        this.applyState();
    }

    protected buildPullRequestBody(): void {
        this.pullRequestBody.replaceChildren();
        const modeLabel = this.createLabel('qaap-git-settings-open-as-label', nls.localize('theia/qaap-work-hub/gitSettings/openAs', 'Open as'));
        const modeSelect = document.createElement('select');
        modeSelect.id = 'qaap-git-settings-open-as';
        modeSelect.className = 'theia-mobile-work-hub-settings-select qaap-git-settings-select';
        modeSelect.append(
            this.createOption('auto', nls.localize('theia/qaap-work-hub/gitSettings/modeReady', 'Ready for review')),
            this.createOption('draft', nls.localize('theia/qaap-work-hub/gitSettings/modeDraft', 'Draft')),
        );
        modeLabel.htmlFor = modeSelect.id;
        modeSelect.addEventListener('change', () => void this.changeMode(modeSelect));
        this.modeSelect = modeSelect;
        this.pullRequestBody.append(this.createRow(modeLabel, modeSelect));

        const autofixLabel = this.createLabel('qaap-git-settings-autofix-label',
            nls.localize('theia/qaap-work-hub/gitSettings/autofix', 'Fix CI and reviews automatically'));
        const toggle = this.createSwitch(autofixLabel.id);
        toggle.addEventListener('click', () => void this.toggleAutofix(toggle));
        this.autofixToggle = toggle;
        this.autofixRow = this.createRow(autofixLabel, toggle);
        // A switch keeps its label on the left and the switch at the right on a phone too (see qaap-default-branch-sync-settings.css).
        this.autofixRow.classList.add('qaap-git-settings-row-switch');
        this.pullRequestBody.append(this.autofixRow);

        const attemptsLabel = this.createLabel('qaap-git-settings-attempts-label',
            nls.localize('theia/qaap-work-hub/gitSettings/autofixAttempts', 'Attempts before asking you'));
        const attempts = document.createElement('select');
        attempts.id = 'qaap-git-settings-attempts';
        attempts.className = 'theia-mobile-work-hub-settings-select qaap-git-settings-select';
        for (let count = 1; count <= QAAP_GIT_AUTOFIX_MAX_ATTEMPTS; count++) {
            attempts.append(this.createOption(String(count), String(count)));
        }
        attemptsLabel.htmlFor = attempts.id;
        attempts.title = nls.localize('theia/qaap-work-hub/gitSettings/autofixAttemptsHint',
            'How many times in a row the agent tries to fix a pull request by itself. Each attempt uses tokens.');
        attempts.addEventListener('change', () => void this.changeAttempts(attempts));
        this.attemptsSelect = attempts;
        this.attemptsRow = this.createRow(attemptsLabel, attempts);
        this.pullRequestBody.append(this.attemptsRow);
    }

    protected buildCommitsBody(): void {
        this.commitsBody.replaceChildren();
        const caption = document.createElement('p');
        caption.className = 'qaap-git-settings-caption';
        caption.textContent = nls.localize('theia/qaap-work-hub/gitSettings/commitCaption',
            'Used for commits Qaaq creates. Commits you or an agent make with git keep your git configuration.');
        this.commitsBody.append(caption);

        const nameLabel = this.createLabel('qaap-git-settings-author-name-label', nls.localize('theia/qaap-work-hub/gitSettings/authorName', 'Author name'));
        this.nameInput = this.createTextInput('qaap-git-settings-author-name', 'text', nameLabel);
        const emailLabel = this.createLabel('qaap-git-settings-author-email-label', nls.localize('theia/qaap-work-hub/gitSettings/authorEmail', 'Author email'));
        this.emailInput = this.createTextInput('qaap-git-settings-author-email', 'email', emailLabel);
        this.commitsBody.append(this.createRow(nameLabel, this.nameInput), this.createRow(emailLabel, this.emailInput));

        this.commitError = document.createElement('p');
        this.commitError.className = 'qaap-git-settings-field-error';
        this.commitError.setAttribute('role', 'alert');
        this.commitError.hidden = true;
        this.commitsBody.append(this.commitError);
    }

    protected buildWorktreesBody(): void {
        this.worktreesBody.replaceChildren();
        const label = this.createLabel('qaap-git-settings-retention-label', nls.localize('theia/qaap-work-hub/gitSettings/retention', 'Delete unused worktrees after'));
        const select = document.createElement('select');
        select.id = 'qaap-git-settings-retention';
        select.className = 'theia-mobile-work-hub-settings-select qaap-git-settings-select';
        for (const days of qaapWorktreeRetentionChoices(this.capabilities?.worktreeRetentionDays ?? 0)) {
            select.append(this.createOption(String(days), this.retentionLabel(days)));
        }
        label.htmlFor = select.id;
        select.addEventListener('change', () => void this.changeRetention(select));
        this.retentionSelect = select;
        this.worktreesBody.append(this.createRow(label, select));
    }

    protected retentionLabel(days: number): string {
        return days === 0
            ? nls.localize('theia/qaap-work-hub/gitSettings/retentionNever', 'Never')
            : nls.localize('theia/qaap-work-hub/gitSettings/retentionDays', '{0} days', days);
    }

    /** Writes the stored values into the controls (the author fields only while they are not being typed in). */
    protected applyState(): void {
        const capabilities = this.capabilities;
        if (!capabilities || this.loadFailed !== undefined) {
            return;
        }
        const preferences = this.preferences;
        this.pullRequestGroup.hidden = !capabilities.taskPullRequests;
        if (this.modeSelect) {
            this.modeSelect.value = preferences.pullRequestMode ?? 'auto';
        }
        if (this.autofixRow) {
            this.autofixRow.hidden = !capabilities.autofix;
        }
        if (this.autofixToggle) {
            this.applySwitchState(this.autofixToggle, preferences.autofixByDefault ?? true);
        }
        if (this.attemptsRow) {
            this.attemptsRow.hidden = !capabilities.autofix || preferences.autofixByDefault === false;
        }
        if (this.attemptsSelect) {
            this.attemptsSelect.value = String(preferences.autofixMaxAttempts ?? capabilities.autofixMaxAttempts ?? QAAP_PR_AUTOFIX_DEFAULT_MAX_ATTEMPTS);
        }
        this.worktreesGroup.hidden = capabilities.worktreeRetentionDays === 0;
        if (this.retentionSelect) {
            this.retentionSelect.value = String(preferences.worktreeRetentionDays ?? capabilities.worktreeRetentionDays);
        }
        if (this.nameInput && this.nameInput !== document.activeElement) {
            this.nameInput.value = preferences.commitAuthorName ?? '';
        }
        if (this.emailInput && this.emailInput !== document.activeElement) {
            this.emailInput.value = preferences.commitAuthorEmail ?? '';
        }
    }

    /** Applies the patch at once, sends it, and restores `previous` when the server refuses it. Returns the error. */
    protected async save(patch: QaapGitPreferencesPatch, previous: QaapGitPreferences): Promise<string | undefined> {
        this.setStatus(undefined);
        this.preferences = applyQaapGitPreferencesPatch(previous, patch);
        this.applyState();
        try {
            this.accept(await this.options.client.update(patch));
            this.applyState();
            return undefined;
        } catch (error) {
            this.preferences = previous;
            this.applyState();
            return error instanceof Error ? error.message : String(error);
        }
    }

    protected async changeMode(select: HTMLSelectElement): Promise<void> {
        const mode = select.value === 'draft' ? 'draft' : 'auto';
        const message = await this.save({ pullRequestMode: mode }, this.preferences);
        this.setStatus(message);
    }

    protected async toggleAutofix(toggle: HTMLButtonElement): Promise<void> {
        const next = toggle.getAttribute('aria-checked') !== 'true';
        toggle.disabled = true;
        const message = await this.save({ autofixByDefault: next }, this.preferences);
        toggle.disabled = false;
        this.setStatus(message);
    }

    protected async changeAttempts(select: HTMLSelectElement): Promise<void> {
        this.setStatus(await this.save({ autofixMaxAttempts: Number(select.value) }, this.preferences));
    }

    protected async changeRetention(select: HTMLSelectElement): Promise<void> {
        const days = Number(select.value);
        // The server default (QAAP_WORKTREE_GC_DAYS, possibly not a standard option) is the unset preference: clear it, so the
        // server keeps the value it chooses and never receives a number it would refuse.
        const serverDefault = this.capabilities?.worktreeRetentionDays;
        const patch = days === serverDefault ? null : days as QaapGitWorktreeRetentionDays;
        const message = await this.save({ worktreeRetentionDays: patch }, this.preferences);
        this.setStatus(message);
    }

    /** Saves the author pair on blur or Enter; a mismatch or a refusal is shown inline and the values stay as typed. */
    protected async saveAuthor(): Promise<void> {
        if (!this.nameInput || !this.emailInput) {
            return;
        }
        const name = this.nameInput.value.trim();
        const email = this.emailInput.value.trim();
        const current = this.preferences;
        if (name === (current.commitAuthorName ?? '') && email === (current.commitAuthorEmail ?? '')) {
            this.setCommitError(undefined);
            return;
        }
        const pairError = checkQaapCommitAuthorPair(name, email);
        if (pairError) {
            this.setCommitError(pairError);
            return;
        }
        this.setCommitError(undefined);
        const patch: QaapGitPreferencesPatch = name || email
            ? { commitAuthorName: name, commitAuthorEmail: email }
            : { commitAuthorName: null, commitAuthorEmail: null };
        const message = await this.save(patch, current);
        if (message) {
            this.nameInput.value = current.commitAuthorName ?? '';
            this.emailInput.value = current.commitAuthorEmail ?? '';
            this.setCommitError(message);
        }
    }

    protected createLabel(id: string, text: string): HTMLLabelElement {
        const label = document.createElement('label');
        label.id = id;
        label.className = 'qaap-git-settings-label';
        label.textContent = text;
        return label;
    }

    protected createRow(label: HTMLElement, control: HTMLElement): HTMLElement {
        const row = document.createElement('div');
        row.className = 'theia-mobile-work-hub-settings-row qaap-git-settings-row';
        row.append(label, control);
        return row;
    }

    protected createOption(value: string, text: string): HTMLOptionElement {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        return option;
    }

    protected createTextInput(id: string, type: 'text' | 'email', label: HTMLElement): HTMLInputElement {
        const input = document.createElement('input');
        input.id = id;
        input.type = type;
        input.className = 'qaap-git-settings-input';
        input.autocomplete = 'off';
        input.spellcheck = false;
        label.setAttribute('for', id);
        input.addEventListener('blur', () => void this.saveAuthor());
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                void this.saveAuthor();
            }
        });
        return input;
    }

    /** A switch in the Settings style (the Sync group's switch class), labelled by `labelId`. */
    protected createSwitch(labelId: string): HTMLButtonElement {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'qaap-default-branch-settings-switch';
        toggle.setAttribute('role', 'switch');
        toggle.setAttribute('aria-labelledby', labelId);
        this.applySwitchState(toggle, true);
        return toggle;
    }

    protected applySwitchState(toggle: HTMLButtonElement, on: boolean): void {
        toggle.setAttribute('aria-checked', String(on));
        toggle.classList.toggle('qaap-mod-on', on);
    }

    protected setCommitError(message: string | undefined): void {
        if (this.commitError) {
            this.commitError.hidden = !message;
            this.commitError.textContent = message ?? '';
        }
        for (const input of [this.nameInput, this.emailInput]) {
            input?.setAttribute('aria-invalid', String(!!message));
        }
    }

    protected setStatus(message: string | undefined): void {
        this.status.hidden = !message;
        this.status.textContent = message ?? '';
    }
}
