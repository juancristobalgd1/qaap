// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapEnvVarsClient } from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-client';
import {
    QAAP_ENV_VARS_ALL_PROJECTS_SCOPE,
    QAAP_ENV_VARS_IMPORT_MAX_BYTES,
    QAAP_ENV_VARS_MAX_PER_SCOPE,
    QAAP_ENV_VARS_VALUE_MAX_BYTES,
    QaapEnvVarImportEntry,
    QaapEnvVarImportResult,
    QaapEnvVarSummary,
    checkQaapEnvVarName,
    qaapEnvVarProjectScope,
} from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import { qaapProjectCloneIdentities, type QaapCloneIdentityProject } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';

/** One entry of the "Applies to" selector. */
export interface MobileWorkHubEnvVarsProject {
    /** Canonical identity (`github:owner/repo`). */
    readonly scope: string;
    readonly label: string;
}

export interface MobileWorkHubEnvVarsSectionOptions {
    readonly client: Pick<QaapEnvVarsClient, 'list' | 'upsert' | 'remove' | 'importDotEnv'>;
    /** The projects the selector offers (one per repository); loaded when the section opens. */
    readonly loadProjects: () => Promise<readonly MobileWorkHubEnvVarsProject[]>;
}

/** The variables list shows a search box beyond this many entries. */
export const MOBILE_WORK_HUB_ENV_VARS_SEARCH_THRESHOLD = 8;

/**
 * One option per repository from the Work Hub project cards: the canonical identity the sessions sidebar uses
 * (`qaapProjectCloneIdentities`), so a desktop clone, a prod clone and a task worktree card of one repository are one
 * entry. Cards without a repository identity (a local folder) have no project scope and are not offered.
 */
export function toMobileWorkHubEnvVarsProjects(projects: readonly (QaapCloneIdentityProject & { readonly name: string })[]): MobileWorkHubEnvVarsProject[] {
    const byScope = new Map<string, MobileWorkHubEnvVarsProject>();
    for (const project of projects) {
        const identity = qaapProjectCloneIdentities(project)[0]?.replace(/^github:/, '');
        const [owner, repo] = identity?.split('/') ?? [];
        const scope = owner && repo ? qaapEnvVarProjectScope(owner, repo) : undefined;
        if (scope && !byScope.has(scope)) {
            byScope.set(scope, { scope, label: project.name || `${owner}/${repo}` });
        }
    }
    return [...byScope.values()].sort((a, b) => a.label.localeCompare(b.label));
}

type ImportStep = 'closed' | 'input' | 'preview';

/**
 * Settings → Environment variables. A scope selector ("Applies to: All projects | <project>"), the variables of that
 * scope (names only: a stored value is never sent to the browser, so a row shows `••••••` and an edit offers
 * "Replace value"), Add / Edit / Delete (with confirmation) and Import .env (file or pasted text, with a preview of
 * the new and overwritten names before anything is stored).
 *
 * Every text that comes from the backend or from a file is inserted with `textContent`.
 */
export class MobileWorkHubEnvVarsSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly scopeSelect: HTMLSelectElement;
    protected readonly overrideNote: HTMLElement;
    protected readonly title: HTMLElement;
    protected readonly addButton: HTMLButtonElement;
    protected readonly importButton: HTMLButtonElement;
    protected readonly searchInput: HTMLInputElement;
    protected readonly list: HTMLElement;

    protected readonly form: HTMLFormElement;
    protected readonly nameInput: HTMLInputElement;
    protected readonly valueInput: HTMLInputElement;
    protected readonly revealButton: HTMLButtonElement;
    protected readonly valueLabel: HTMLLabelElement;
    protected readonly formStatus: HTMLElement;
    protected readonly submitButton: HTMLButtonElement;

    protected readonly importPanel: HTMLElement;
    protected readonly importText: HTMLTextAreaElement;
    protected readonly importFile: HTMLInputElement;
    protected readonly importPreview: HTMLElement;
    protected readonly importStatus: HTMLElement;
    protected readonly importPrimary: HTMLButtonElement;

    protected scope = QAAP_ENV_VARS_ALL_PROJECTS_SCOPE;
    protected variables: readonly QaapEnvVarSummary[] = [];
    protected limit = QAAP_ENV_VARS_MAX_PER_SCOPE;
    protected loaded = false;
    protected loadFailed: string | undefined;
    protected search = '';
    protected editing: string | undefined;
    protected deleting: string | undefined;
    protected deleteError: string | undefined;
    protected importStep: ImportStep = 'closed';
    protected previewEntries: readonly QaapEnvVarImportEntry[] | undefined;
    /** Bumped whenever the import text, scope or panel changes: a response for an older request is discarded. */
    protected importGeneration = 0;
    protected busy = false;
    protected disposed = false;
    protected loadToken = 0;

    constructor(protected readonly options: MobileWorkHubEnvVarsSectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-env-vars';

        const scopeRow = document.createElement('div');
        scopeRow.className = 'qaap-env-vars-scope';
        const scopeLabel = document.createElement('label');
        scopeLabel.className = 'qaap-env-vars-scope-label';
        scopeLabel.textContent = nls.localize('qaap/envVars/appliesTo', 'Applies to');
        this.scopeSelect = document.createElement('select');
        this.scopeSelect.className = 'qaap-env-vars-scope-select';
        this.scopeSelect.id = 'qaap-env-vars-scope-select';
        scopeLabel.htmlFor = this.scopeSelect.id;
        this.scopeSelect.append(this.createScopeOption(QAAP_ENV_VARS_ALL_PROJECTS_SCOPE, nls.localize('qaap/envVars/allProjects', 'All projects')));
        this.scopeSelect.addEventListener('change', () => this.onScopeChange());
        scopeRow.append(scopeLabel, this.scopeSelect);
        this.overrideNote = document.createElement('p');
        this.overrideNote.className = 'qaap-env-vars-note';
        this.overrideNote.hidden = true;
        this.overrideNote.textContent = nls.localize('qaap/envVars/overrideNote',
            'Variables set here override the All projects ones with the same name.');

        const header = document.createElement('div');
        header.className = 'qaap-env-vars-header';
        this.title = document.createElement('h3');
        this.title.className = 'qaap-env-vars-title';
        const actions = document.createElement('div');
        actions.className = 'qaap-env-vars-header-actions';
        this.importButton = document.createElement('button');
        this.importButton.type = 'button';
        this.importButton.className = 'theia-button secondary qaap-env-vars-import';
        this.importButton.textContent = nls.localize('qaap/envVars/importButton', 'Import .env');
        this.importButton.addEventListener('click', () => this.openImport());
        this.addButton = document.createElement('button');
        this.addButton.type = 'button';
        this.addButton.className = 'theia-button secondary qaap-env-vars-add';
        this.addButton.textContent = nls.localize('qaap/envVars/addButton', '+ Add variable');
        this.addButton.addEventListener('click', () => this.openForm(undefined));
        actions.append(this.importButton, this.addButton);
        header.append(this.title, actions);

        this.searchInput = document.createElement('input');
        this.searchInput.type = 'search';
        this.searchInput.className = 'theia-input qaap-env-vars-search';
        this.searchInput.placeholder = nls.localize('qaap/envVars/search', 'Filter variables');
        this.searchInput.setAttribute('aria-label', this.searchInput.placeholder);
        this.searchInput.hidden = true;
        this.searchInput.addEventListener('input', () => {
            this.search = this.searchInput.value.trim().toLowerCase();
            this.renderList();
        });

        this.nameInput = this.createInput('text', 'qaap-env-vars-name-input');
        this.nameInput.placeholder = 'API_KEY';
        this.nameInput.autocomplete = 'off';
        this.nameInput.spellcheck = false;
        this.nameInput.setAttribute('autocapitalize', 'off');
        this.valueInput = this.createInput('password', 'qaap-env-vars-value-input');
        this.valueInput.autocomplete = 'new-password';
        this.valueInput.spellcheck = false;
        this.revealButton = document.createElement('button');
        this.revealButton.type = 'button';
        this.revealButton.className = 'theia-button secondary qaap-env-vars-reveal';
        this.revealButton.addEventListener('click', () => this.toggleReveal());
        this.valueLabel = document.createElement('label');
        this.valueLabel.className = 'qaap-env-vars-field-label';
        this.form = document.createElement('form');
        this.form.className = 'qaap-env-vars-form';
        this.form.hidden = true;
        this.form.noValidate = true;
        const nameLabel = document.createElement('label');
        nameLabel.className = 'qaap-env-vars-field-label';
        nameLabel.textContent = nls.localize('qaap/envVars/name', 'Name');
        nameLabel.htmlFor = this.nameInput.id;
        this.valueLabel.htmlFor = this.valueInput.id;
        const valueRow = document.createElement('div');
        valueRow.className = 'qaap-env-vars-value-row';
        valueRow.append(this.valueInput, this.revealButton);
        this.formStatus = document.createElement('div');
        this.formStatus.className = 'qaap-env-vars-form-status';
        this.formStatus.setAttribute('role', 'alert');
        const formActions = document.createElement('div');
        formActions.className = 'qaap-env-vars-form-actions';
        this.submitButton = document.createElement('button');
        this.submitButton.type = 'submit';
        this.submitButton.className = 'theia-button main';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'theia-button secondary';
        cancel.textContent = nls.localizeByDefault('Cancel');
        cancel.addEventListener('click', () => this.closeForm());
        formActions.append(this.submitButton, cancel);
        this.form.append(nameLabel, this.nameInput, this.valueLabel, valueRow, this.formStatus, formActions);
        this.form.addEventListener('submit', ev => {
            ev.preventDefault();
            void this.submitForm();
        });

        this.importPanel = document.createElement('div');
        this.importPanel.className = 'qaap-env-vars-import-panel';
        this.importPanel.hidden = true;
        this.importText = document.createElement('textarea');
        this.importText.className = 'theia-input qaap-env-vars-import-text';
        this.importText.rows = 6;
        this.importText.spellcheck = false;
        this.importText.placeholder = nls.localize('qaap/envVars/importPlaceholder', 'API_KEY=…\nexport DATABASE_URL="…"\n# comments are ignored');
        this.importText.setAttribute('aria-label', nls.localize('qaap/envVars/importTextLabel', 'Contents of a .env file'));
        this.importText.addEventListener('input', () => {
            this.importGeneration++;
            // Edited after a preview: the preview no longer describes the text.
            if (this.importStep === 'preview') {
                this.importStep = 'input';
                this.previewEntries = undefined;
                this.importPreview.replaceChildren();
                this.updateImportButtons();
            }
        });
        this.importFile = document.createElement('input');
        this.importFile.type = 'file';
        this.importFile.accept = '.env,text/plain,application/octet-stream';
        this.importFile.hidden = true;
        this.importFile.addEventListener('change', () => void this.readImportFile());
        const chooseFile = document.createElement('button');
        chooseFile.type = 'button';
        chooseFile.className = 'theia-button secondary qaap-env-vars-choose-file';
        chooseFile.textContent = nls.localize('qaap/envVars/chooseFile', 'Choose .env file');
        chooseFile.addEventListener('click', () => this.importFile.click());
        this.importPreview = document.createElement('div');
        this.importPreview.className = 'qaap-env-vars-import-preview';
        this.importStatus = document.createElement('div');
        this.importStatus.className = 'qaap-env-vars-form-status';
        this.importStatus.setAttribute('role', 'alert');
        const importActions = document.createElement('div');
        importActions.className = 'qaap-env-vars-form-actions';
        this.importPrimary = document.createElement('button');
        this.importPrimary.type = 'button';
        this.importPrimary.className = 'theia-button main qaap-env-vars-import-primary';
        this.importPrimary.addEventListener('click', () => void this.onImportPrimary());
        const importCancel = document.createElement('button');
        importCancel.type = 'button';
        importCancel.className = 'theia-button secondary';
        importCancel.textContent = nls.localizeByDefault('Cancel');
        importCancel.addEventListener('click', () => this.closeImport());
        importActions.append(this.importPrimary, importCancel);
        this.importPanel.append(this.importText, chooseFile, this.importFile, this.importPreview, this.importStatus, importActions);

        this.list = document.createElement('div');
        this.list.className = 'qaap-env-vars-list';

        this.node.append(scopeRow, this.overrideNote, header, this.searchInput, this.form, this.importPanel, this.list);
        this.updateRevealButton();
        this.renderHeader();
    }

    /** Loads the project selector and the variables of the current scope. */
    async show(): Promise<void> {
        this.renderList();
        await Promise.all([this.loadProjectOptions(), this.refresh()]);
    }

    dispose(): void {
        this.disposed = true;
        this.node.remove();
    }

    /** The variables the section lists now (a copy). */
    getVariables(): readonly QaapEnvVarSummary[] {
        return [...this.variables];
    }

    async refresh(): Promise<void> {
        const token = ++this.loadToken;
        const scope = this.scope;
        try {
            const result = await this.options.client.list(scope);
            if (this.disposed || token !== this.loadToken) {
                return;
            }
            this.variables = [...result.variables].sort((a, b) => a.name.localeCompare(b.name));
            this.limit = result.limit;
            this.loadFailed = undefined;
        } catch (error) {
            if (this.disposed || token !== this.loadToken) {
                return;
            }
            this.variables = [];
            this.loadFailed = this.messageOf(error, nls.localize('qaap/envVars/loadFailed', 'Environment variables are not available right now.'));
        }
        this.loaded = true;
        this.renderHeader();
        this.renderList();
    }

    protected async loadProjectOptions(): Promise<void> {
        let projects: readonly MobileWorkHubEnvVarsProject[] = [];
        try {
            projects = await this.options.loadProjects();
        } catch {
            // The selector keeps "All projects"; the list itself does not depend on the projects.
        }
        if (this.disposed) {
            return;
        }
        for (const project of projects) {
            if (!this.hasScopeOption(project.scope)) {
                this.scopeSelect.append(this.createScopeOption(project.scope, project.label));
            }
        }
        this.scopeSelect.value = this.scope;
    }

    protected hasScopeOption(scope: string): boolean {
        return Array.from(this.scopeSelect.options).some(option => option.value === scope);
    }

    protected createScopeOption(value: string, label: string): HTMLOptionElement {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        return option;
    }

    protected createInput(type: string, className: string): HTMLInputElement {
        const input = document.createElement('input');
        input.type = type;
        input.className = `theia-input ${className}`;
        input.id = `${className}-${Math.random().toString(36).slice(2, 8)}`;
        return input;
    }

    protected onScopeChange(): void {
        this.scope = this.scopeSelect.value;
        this.closeForm();
        this.closeImport();
        this.deleting = undefined;
        this.loaded = false;
        this.variables = [];
        this.search = '';
        this.searchInput.value = '';
        this.renderHeader();
        this.renderList();
        void this.refresh();
    }

    // ---- rendering -------------------------------------------------------------------------------------------

    protected renderHeader(): void {
        this.title.textContent = nls.localize('qaap/envVars/title', 'Variables · {0}', this.variables.length);
        this.overrideNote.hidden = this.scope === QAAP_ENV_VARS_ALL_PROJECTS_SCOPE;
        this.searchInput.hidden = this.variables.length <= MOBILE_WORK_HUB_ENV_VARS_SEARCH_THRESHOLD;
        this.addButton.disabled = this.loadFailed !== undefined;
        this.importButton.disabled = this.loadFailed !== undefined;
        // Nothing can be added from here (the message says why): no dead buttons above it.
        this.addButton.hidden = this.loadFailed !== undefined;
        this.importButton.hidden = this.loadFailed !== undefined;
    }

    protected renderList(): void {
        this.list.replaceChildren();
        if (!this.loaded) {
            const skeleton = document.createElement('div');
            skeleton.className = 'q-skeleton qaap-env-vars-skeleton';
            skeleton.setAttribute('aria-hidden', 'true');
            this.list.append(skeleton);
            return;
        }
        if (this.loadFailed) {
            const failed = document.createElement('div');
            failed.className = 'q-empty qaap-env-vars-load-failed';
            failed.setAttribute('role', 'alert');
            failed.textContent = this.loadFailed;
            this.list.append(failed);
            return;
        }
        if (this.variables.length === 0) {
            if (this.form.hidden && this.importPanel.hidden) {
                this.list.append(this.createEmptyState());
            }
            return;
        }
        const visible = this.variables.filter(variable => !this.search || variable.name.toLowerCase().includes(this.search));
        const rows = document.createElement('div');
        rows.className = 'qaap-env-vars-rows';
        for (const variable of visible) {
            rows.append(this.createRow(variable));
        }
        if (visible.length === 0) {
            const none = document.createElement('div');
            none.className = 'qaap-env-vars-no-match';
            none.textContent = nls.localize('qaap/envVars/noMatch', 'No variable matches the filter.');
            rows.append(none);
        }
        this.list.append(rows);
    }

    protected createEmptyState(): HTMLElement {
        const card = document.createElement('div');
        card.className = 'qaap-env-vars-empty';
        const icon = document.createElement('div');
        icon.className = 'qaap-env-vars-empty-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = '{}';
        const title = document.createElement('div');
        title.className = 'qaap-env-vars-empty-title';
        title.textContent = nls.localize('qaap/envVars/emptyTitle', 'No variables yet');
        const text = document.createElement('div');
        text.className = 'qaap-env-vars-empty-text';
        text.textContent = nls.localize('qaap/envVars/emptyText', 'Add a key and value, or import a .env file to add several at once.');
        card.append(icon, title, text);
        return card;
    }

    protected createRow(variable: QaapEnvVarSummary): HTMLElement {
        const row = document.createElement('article');
        row.className = 'qaap-env-vars-row';
        row.dataset.name = variable.name;
        const top = document.createElement('div');
        top.className = 'qaap-env-vars-row-top';
        const name = document.createElement('span');
        name.className = 'qaap-env-vars-row-name';
        name.textContent = variable.name;
        const mask = document.createElement('span');
        mask.className = 'qaap-env-vars-row-mask';
        mask.textContent = '••••••';
        mask.setAttribute('aria-label', nls.localize('qaap/envVars/valueHidden', 'Value hidden'));
        top.append(name, mask);
        row.append(top);
        if (this.deleting === variable.name) {
            row.append(this.createDeletePrompt(variable));
            return row;
        }
        const actions = document.createElement('div');
        actions.className = 'qaap-env-vars-row-actions';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'theia-button secondary';
        edit.dataset.action = 'edit';
        edit.textContent = nls.localizeByDefault('Edit');
        edit.addEventListener('click', () => this.openForm(variable.name));
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'theia-button secondary qaap-env-vars-danger';
        remove.dataset.action = 'delete';
        remove.textContent = nls.localizeByDefault('Delete');
        remove.addEventListener('click', () => {
            this.deleting = variable.name;
            this.deleteError = undefined;
            this.renderList();
        });
        actions.append(edit, remove);
        row.append(actions);
        return row;
    }

    protected createDeletePrompt(variable: QaapEnvVarSummary): HTMLElement {
        const box = document.createElement('div');
        box.className = 'qaap-env-vars-prompt';
        box.setAttribute('role', 'alertdialog');
        const message = document.createElement('p');
        message.className = 'qaap-env-vars-prompt-text';
        message.textContent = nls.localize('qaap/envVars/deletePrompt',
            'Delete {0}? Agents, terminals and previews will no longer receive it.', variable.name);
        box.append(message);
        if (this.deleteError) {
            const error = document.createElement('div');
            error.className = 'qaap-env-vars-form-status';
            error.setAttribute('role', 'alert');
            error.textContent = this.deleteError;
            box.append(error);
        }
        const actions = document.createElement('div');
        actions.className = 'qaap-env-vars-row-actions';
        const confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = 'theia-button main qaap-env-vars-danger';
        confirm.dataset.action = 'confirm-delete';
        confirm.textContent = nls.localizeByDefault('Delete');
        confirm.addEventListener('click', () => void this.confirmDelete(variable.name));
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'theia-button secondary';
        cancel.dataset.action = 'cancel-delete';
        cancel.textContent = nls.localizeByDefault('Cancel');
        cancel.addEventListener('click', () => {
            this.deleting = undefined;
            this.renderList();
        });
        actions.append(confirm, cancel);
        box.append(actions);
        return box;
    }

    // ---- add / edit ------------------------------------------------------------------------------------------

    protected openForm(name: string | undefined): void {
        this.closeImport();
        this.editing = name;
        this.deleting = undefined;
        this.nameInput.value = name ?? '';
        this.valueInput.value = '';
        this.valueInput.type = 'password';
        this.updateRevealButton();
        this.valueInput.placeholder = name === undefined ? '' : '••••••';
        this.valueLabel.textContent = name === undefined
            ? nls.localize('qaap/envVars/value', 'Value')
            : nls.localize('qaap/envVars/replaceValue', 'Replace value (leave empty to keep the current one)');
        this.submitButton.textContent = name === undefined ? nls.localize('qaap/envVars/add', 'Add') : nls.localizeByDefault('Save');
        this.formStatus.textContent = '';
        this.form.hidden = false;
        this.renderList();
        this.nameInput.focus();
    }

    protected closeForm(): void {
        this.form.hidden = true;
        this.editing = undefined;
        this.valueInput.value = '';
        this.formStatus.textContent = '';
        this.renderList();
    }

    protected toggleReveal(): void {
        this.valueInput.type = this.valueInput.type === 'password' ? 'text' : 'password';
        this.updateRevealButton();
    }

    protected updateRevealButton(): void {
        const hidden = this.valueInput.type === 'password';
        this.revealButton.textContent = hidden ? nls.localize('qaap/envVars/show', 'Show') : nls.localize('qaap/envVars/hide', 'Hide');
        this.revealButton.setAttribute('aria-pressed', String(!hidden));
        this.revealButton.setAttribute('aria-label', hidden ? nls.localize('qaap/envVars/showValue', 'Show value') : nls.localize('qaap/envVars/hideValue', 'Hide value'));
    }

    /** The reason the form cannot be sent, or `undefined`. */
    protected validateForm(): string | undefined {
        const name = this.nameInput.value;
        const issue = checkQaapEnvVarName(name);
        if (!name) {
            return nls.localize('qaap/envVars/error/nameRequired', 'Enter a name.');
        }
        if (issue === 'invalid') {
            return nls.localize('qaap/envVars/error/invalidName', 'A name starts with a letter or underscore and has only letters, digits and underscores.');
        }
        if (issue === 'reserved') {
            return nls.localize('qaap/envVars/error/reservedName',
                'This name is reserved by the system (for example PATH, HOME, NODE_OPTIONS, LD_*, DYLD_*, QAAP_* or an AI provider key).');
        }
        if (name !== this.editing && this.variables.some(variable => variable.name === name)) {
            return nls.localize('qaap/envVars/error/nameTaken', 'A variable with this name already exists.');
        }
        const value = this.valueInput.value;
        if (this.editing === undefined && !value) {
            return nls.localize('qaap/envVars/error/valueRequired', 'Enter a value.');
        }
        if (this.editing === undefined && this.variables.length >= this.limit) {
            return nls.localize('qaap/envVars/error/limit', 'At most {0} variables per scope.', this.limit);
        }
        if (new TextEncoder().encode(value).length > QAAP_ENV_VARS_VALUE_MAX_BYTES) {
            return nls.localize('qaap/envVars/error/valueTooLarge', 'The value is too large (limit: {0} KB).', QAAP_ENV_VARS_VALUE_MAX_BYTES / 1024);
        }
        return undefined;
    }

    protected async submitForm(): Promise<void> {
        if (this.busy) {
            return;
        }
        const problem = this.validateForm();
        if (problem) {
            this.formStatus.textContent = problem;
            return;
        }
        const editing = this.editing;
        const name = this.nameInput.value;
        const value = this.valueInput.value;
        this.setBusy(true);
        try {
            await this.options.client.upsert({
                scope: this.scope,
                name,
                ...(value ? { value } : {}),
                ...(editing !== undefined ? { renameFrom: editing } : {}),
            });
            this.valueInput.value = '';
            this.form.hidden = true;
            this.editing = undefined;
            await this.refresh();
        } catch (error) {
            this.formStatus.textContent = this.messageOf(error, nls.localize('qaap/envVars/error/saveFailed', 'The variable could not be saved.'));
        } finally {
            this.setBusy(false);
        }
    }

    protected async confirmDelete(name: string): Promise<void> {
        if (this.busy) {
            return;
        }
        this.setBusy(true);
        try {
            await this.options.client.remove(this.scope, name);
            this.deleting = undefined;
            this.deleteError = undefined;
            await this.refresh();
        } catch (error) {
            this.deleteError = this.messageOf(error, nls.localize('qaap/envVars/error/deleteFailed', 'The variable could not be deleted.'));
            this.renderList();
        } finally {
            this.setBusy(false);
        }
    }

    // ---- import ----------------------------------------------------------------------------------------------

    protected openImport(): void {
        this.closeForm();
        this.importGeneration++;
        this.importStep = 'input';
        this.previewEntries = undefined;
        this.importText.value = '';
        this.importText.disabled = false;
        this.importPreview.replaceChildren();
        this.importStatus.textContent = '';
        this.importPanel.hidden = false;
        this.updateImportButtons();
        this.renderList();
        this.importText.focus();
    }

    protected closeImport(): void {
        this.importGeneration++;
        this.importStep = 'closed';
        this.previewEntries = undefined;
        this.importPanel.hidden = true;
        this.importText.value = '';
        this.importFile.value = '';
        this.importPreview.replaceChildren();
        this.importStatus.textContent = '';
        this.renderList();
    }

    protected updateImportButtons(entries?: readonly QaapEnvVarImportEntry[]): void {
        if (this.importStep === 'preview') {
            const importable = entries?.filter(entry => entry.status === 'new' || entry.status === 'overwrite').length ?? 0;
            this.importPrimary.textContent = nls.localize('qaap/envVars/importApply', 'Import {0}', importable);
            this.importPrimary.disabled = importable === 0;
        } else {
            this.importPrimary.textContent = nls.localize('qaap/envVars/importPreviewButton', 'Preview');
            this.importPrimary.disabled = false;
        }
    }

    protected async readImportFile(): Promise<void> {
        const file = this.importFile.files?.[0];
        if (!file) {
            return;
        }
        if (file.size > QAAP_ENV_VARS_IMPORT_MAX_BYTES) {
            this.importStatus.textContent = nls.localize('qaap/envVars/error/importTooLarge', 'The file is too large (limit: 512 KB).');
            return;
        }
        try {
            this.importText.value = await file.text();
            this.importStep = 'input';
            this.previewEntries = undefined;
            this.importPreview.replaceChildren();
            this.importStatus.textContent = '';
            this.updateImportButtons();
        } catch {
            this.importStatus.textContent = nls.localize('qaap/envVars/error/fileUnreadable', 'The file could not be read.');
        }
    }

    protected async onImportPrimary(): Promise<void> {
        if (this.busy) {
            return;
        }
        const apply = this.importStep === 'preview';
        const content = this.importText.value;
        if (!content.trim()) {
            this.importStatus.textContent = nls.localize('qaap/envVars/error/importEmpty', 'Paste the contents of a .env file or choose one.');
            return;
        }
        const generation = ++this.importGeneration;
        this.setBusy(true);
        try {
            const result = await this.options.client.importDotEnv({ scope: this.scope, content, apply });
            if (generation !== this.importGeneration) {
                // The text, scope or panel changed while the request was pending: it describes something else now.
                return;
            }
            if (apply) {
                this.closeImport();
                await this.refresh();
                return;
            }
            this.importStep = 'preview';
            this.previewEntries = result.entries;
            this.importStatus.textContent = '';
            this.renderImportPreview(result);
        } catch (error) {
            if (generation !== this.importGeneration) {
                return;
            }
            this.importStatus.textContent = this.messageOf(error, nls.localize('qaap/envVars/error/importFailed', 'The .env text could not be imported.'));
        } finally {
            this.setBusy(false);
        }
    }

    protected renderImportPreview(result: QaapEnvVarImportResult): void {
        this.importPreview.replaceChildren();
        if (result.entries.length === 0) {
            const none = document.createElement('p');
            none.className = 'qaap-env-vars-note';
            none.textContent = nls.localize('qaap/envVars/importNothing', 'No variables were found in this text.');
            this.importPreview.append(none);
        }
        for (const entry of result.entries) {
            const line = document.createElement('div');
            line.className = `qaap-env-vars-import-entry theia-mod-${entry.status}`;
            line.dataset.status = entry.status;
            const name = document.createElement('span');
            name.className = 'qaap-env-vars-row-name';
            name.textContent = entry.name;
            const badge = document.createElement('span');
            badge.className = 'qaap-env-vars-import-badge';
            badge.textContent = this.importStatusLabel(entry.status);
            line.append(name, badge);
            this.importPreview.append(line);
        }
        if (result.skippedLines.length > 0) {
            const skipped = document.createElement('p');
            skipped.className = 'qaap-env-vars-note';
            skipped.textContent = nls.localize('qaap/envVars/importSkipped', 'Ignored lines that are not KEY=VALUE: {0}', result.skippedLines.join(', '));
            this.importPreview.append(skipped);
        }
    }

    protected importStatusLabel(status: QaapEnvVarImportEntry['status']): string {
        switch (status) {
            case 'new':
                return nls.localize('qaap/envVars/importStatus/new', 'New');
            case 'overwrite':
                return nls.localize('qaap/envVars/importStatus/overwrite', 'Overwrites');
            case 'reserved':
                return nls.localize('qaap/envVars/importStatus/reserved', 'Reserved name');
            case 'too-large':
                return nls.localize('qaap/envVars/importStatus/tooLarge', 'Value too large');
            case 'over-limit':
                return nls.localize('qaap/envVars/importStatus/overLimit', 'Over the limit');
            case 'invalid':
            default:
                return nls.localize('qaap/envVars/importStatus/invalid', 'Invalid name');
        }
    }

    // ---- shared ----------------------------------------------------------------------------------------------

    protected setBusy(busy: boolean): void {
        this.busy = busy;
        this.submitButton.disabled = busy;
        if (this.importStep === 'closed') {
            return;
        }
        if (busy) {
            this.importPrimary.disabled = true;
        } else {
            this.updateImportButtons(this.previewEntries);
        }
    }

    protected messageOf(error: unknown, fallback: string): string {
        return error instanceof Error && error.message ? error.message : fallback;
    }
}
