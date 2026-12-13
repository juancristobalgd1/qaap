// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_INTEGRATION_RESULT_PARAM,
    type QaapLinearIntegrationClient,
    type QaapLinearIntegrationStatus,
    type QaapLinearRepoMappingDto,
    type QaapLinearScopeKind,
    type QaapLinearScopesDto,
    type QaapLinearWorkspaceDto,
} from '@theia/qaap-shared-core/lib/common/qaap-linear-integration-client';

export interface MobileWorkHubIntegrationsSectionOptions {
    readonly client: Pick<QaapLinearIntegrationClient,
        'status' | 'start' | 'unlink' | 'uninstall' | 'scopes' | 'setMapping' | 'removeMapping'>;
    /** Sends the browser to the Linear consent page; replaced by tests. */
    readonly navigate?: (url: string) => void;
}

interface IntegrationNotice {
    readonly text: string;
    readonly error: boolean;
}

/** The OAuth result the callback left in the address bar, until the first Integrations section opens. */
let pendingLinearResult: string | undefined;

/**
 * Reads `?qaap_integration=linear&result=<code>` once and strips it from the address bar, so a reload does not show
 * the result again. The shell calls it at start (never at module load: specs import this file without a window).
 * Returns whether a result was waiting.
 */
export function captureLinearIntegrationResultFromLocation(): boolean {
    if (typeof window === 'undefined') {
        return false;
    }
    const url = new URL(window.location.href);
    if (url.searchParams.get(QAAP_INTEGRATION_RESULT_PARAM) !== 'linear') {
        return false;
    }
    pendingLinearResult = url.searchParams.get('result') ?? '';
    url.searchParams.delete(QAAP_INTEGRATION_RESULT_PARAM);
    url.searchParams.delete('result');
    window.history.replaceState(window.history.state, '', url.toString());
    return true;
}

/** Returns the captured OAuth result code once, then forgets it. */
export function takePendingLinearIntegrationResult(): string | undefined {
    const code = pendingLinearResult;
    pendingLinearResult = undefined;
    return code;
}

/** `owner/name`, as GitHub writes repositories. */
const REPOSITORY_PATTERN = /^[^/\s]+\/[^/\s]+$/;

function linearResultNotice(code: string): IntegrationNotice {
    switch (code) {
        case 'installed':
            return { text: nls.localize('qaap/workHubSettings/linearInstalled', 'Qaaq is installed in the Linear workspace.'), error: false };
        case 'linked':
            return { text: nls.localize('qaap/workHubSettings/linearLinked', 'Your Linear account is linked.'), error: false };
        case 'expired':
            return { text: nls.localize('qaap/workHubSettings/linearExpired', 'The link expired. Try again.'), error: true };
        case 'session-mismatch':
            return { text: nls.localize('qaap/workHubSettings/linearSessionMismatch', 'That link was started from another Qaaq account. Start it again from here.'), error: true };
        case 'denied':
            return { text: nls.localize('qaap/workHubSettings/linearDenied', 'Linear access was not granted.'), error: true };
        case 'not-installed':
            return { text: nls.localize('qaap/workHubSettings/linearNotInstalled', 'Qaaq is not installed in that Linear workspace yet. Ask an admin to install it first.'), error: true };
        case 'already-linked':
            return { text: nls.localize('qaap/workHubSettings/linearAlreadyLinked', 'That Linear account is linked to another Qaaq account. Unlink it there first.'), error: true };
        case 'sealing-unavailable':
        case 'not-configured':
        case 'failed':
        default:
            return { text: nls.localize('qaap/workHubSettings/linearFailed', 'Linear could not be connected. Try again later.'), error: true };
    }
}

/**
 * Settings → Integrations: Linear (tasks from Linear, `doc/qaap-external-task-linear.md`).
 *
 * The operator-side state comes from the control plane: when the feature is off the section stays hidden. Installing
 * the app in a workspace and linking a personal account both go through Linear's consent page, so the browser is sent
 * there; the result comes back to the app as a query parameter (see {@link captureLinearIntegrationResultFromLocation}).
 * Removing an installation asks first, inline, like the Servers section. Every text the server returns is inserted with
 * `textContent`.
 */
export class MobileWorkHubIntegrationsSection implements Disposable {

    readonly node: HTMLElement;

    protected readonly noticeHost: HTMLElement;
    protected readonly setupHost: HTMLElement;
    protected readonly listHost: HTMLElement;
    protected readonly notices = new Map<string, IntegrationNotice>();
    protected readonly busy = new Set<string>();
    protected readonly uninstallPrompts = new Set<string>();
    protected readonly mappingFormOpen = new Set<string>();
    protected readonly scopes = new Map<string, QaapLinearScopesDto>();
    protected readonly scopesLoading = new Set<string>();
    /** The unsent team/project choice and repository of the open form, by workspace id. */
    protected readonly scopeDrafts = new Map<string, string>();
    protected readonly repositoryDrafts = new Map<string, string>();
    protected status: QaapLinearIntegrationStatus | undefined;
    protected resultNotice: IntegrationNotice | undefined;
    protected disposed = false;

    protected readonly navigate: (url: string) => void;

    constructor(protected readonly options: MobileWorkHubIntegrationsSectionOptions) {
        this.navigate = options.navigate ?? (url => window.location.assign(url));

        this.node = document.createElement('section');
        this.node.className = 'qaap-user-mcp qaap-integrations';
        // Hidden until the server says Linear is on; `.qaap-user-mcp` sets a display, so the hidden rule is explicit.
        this.node.hidden = true;

        const header = document.createElement('div');
        header.className = 'qaap-user-mcp-header';
        const title = document.createElement('h3');
        title.className = 'qaap-user-mcp-title';
        title.textContent = nls.localize('qaap/workHubSettings/linearTitle', 'Integrations');
        header.append(title);

        const intro = document.createElement('p');
        intro.className = 'qaap-integrations-intro';
        intro.textContent = nls.localize('qaap/workHubSettings/linearIntro',
            'Create Qaaq tasks from Linear issues. Each person links their own Linear account; a workspace admin installs Qaaq in it.');

        this.noticeHost = document.createElement('div');
        this.setupHost = document.createElement('div');
        this.setupHost.className = 'qaap-integrations-setup-host';
        this.listHost = document.createElement('div');
        this.listHost.className = 'qaap-user-mcp-list';

        this.node.append(header, intro, this.noticeHost, this.setupHost, this.listHost);
    }

    /** Loads the state and renders it. Also takes the OAuth result left by the last Linear page, once. */
    async show(): Promise<void> {
        const code = takePendingLinearIntegrationResult();
        if (code !== undefined) {
            this.resultNotice = linearResultNotice(code);
        }
        await this.refresh();
    }

    /** `true` once the server said Linear is available; `undefined` before the first answer. */
    get available(): boolean | undefined {
        return this.status ? this.status.available : undefined;
    }

    async refresh(): Promise<void> {
        try {
            this.status = await this.options.client.status();
        } catch {
            this.status = { available: false };
        }
        this.render();
    }

    dispose(): void {
        this.disposed = true;
        this.node.remove();
    }

    // ---- rendering -------------------------------------------------------------------------------------------

    render(): void {
        if (this.disposed) {
            return;
        }
        const available = this.status?.available === true;
        this.node.hidden = !available;
        this.noticeHost.replaceChildren();
        this.setupHost.replaceChildren();
        this.listHost.replaceChildren();
        if (!available) {
            return;
        }
        this.renderResultNotice();
        if (this.status?.configured === false) {
            this.setupHost.append(this.createNote(nls.localize('qaap/workHubSettings/linearNotConfigured', 'Linear is not set up on this server yet.')));
            return;
        }
        this.setupHost.append(this.createSetup());
        const workspaces = this.status?.workspaces ?? [];
        if (workspaces.length === 0) {
            this.listHost.append(this.createEmpty(nls.localize('qaap/workHubSettings/linearNoWorkspaces', 'Qaaq is not installed in any Linear workspace yet.')));
            return;
        }
        for (const workspace of workspaces) {
            this.listHost.append(this.createWorkspaceRow(workspace));
        }
    }

    protected renderResultNotice(): void {
        if (!this.resultNotice) {
            return;
        }
        this.noticeHost.append(this.createNoticeLine(this.resultNotice));
    }

    protected createNoticeLine(notice: IntegrationNotice): HTMLElement {
        const line = document.createElement('div');
        line.className = 'qaap-user-mcp-notice';
        line.classList.add(notice.error ? 'theia-mod-error' : 'theia-mod-ok');
        line.setAttribute('role', 'status');
        line.textContent = notice.text;
        return line;
    }

    protected createEmpty(text: string): HTMLElement {
        const empty = document.createElement('div');
        empty.className = 'q-empty qaap-user-mcp-empty';
        empty.textContent = text;
        return empty;
    }

    protected createNote(text: string): HTMLElement {
        const note = document.createElement('p');
        note.className = 'qaap-integrations-note';
        note.textContent = text;
        return note;
    }

    protected createSetup(): HTMLElement {
        const block = document.createElement('div');
        block.className = 'qaap-integrations-setup';
        block.append(this.createNote(nls.localize('qaap/workHubSettings/linearSetupHelp',
            'Installing needs admin rights in that Linear workspace. Each person links their own Linear account.')));
        const busy = this.busy.has('setup');
        const bar = document.createElement('div');
        bar.className = 'qaap-user-mcp-actions';
        bar.append(
            this.createButton('install', nls.localize('qaap/workHubSettings/linearInstall', 'Install Qaaq in a Linear workspace'),
                'theia-button main', busy, () => void this.startLink('install')),
            this.createButton('link', nls.localize('qaap/workHubSettings/linearLink', 'Link my Linear account'),
                'theia-button secondary', busy, () => void this.startLink('link')),
        );
        block.append(bar);
        return block;
    }

    protected createWorkspaceRow(workspace: QaapLinearWorkspaceDto): HTMLElement {
        const id = workspace.workspaceId;
        const row = document.createElement('article');
        row.className = 'qaap-user-mcp-row qaap-integrations-row';
        row.dataset.workspaceId = id;
        row.dataset.broken = String(workspace.broken);

        const top = document.createElement('div');
        top.className = 'qaap-user-mcp-row-top';
        const identity = document.createElement('div');
        identity.className = 'qaap-user-mcp-identity';
        const name = document.createElement('span');
        name.className = 'qaap-user-mcp-name';
        name.textContent = workspace.name;
        const linked = document.createElement('span');
        linked.className = 'qaap-user-mcp-host';
        linked.textContent = workspace.linkedAs
            ? nls.localize('qaap/workHubSettings/linearLinkedAs', 'Linked as {0}', workspace.linkedAs)
            : nls.localize('qaap/workHubSettings/linearNotLinked', 'Not linked');
        identity.append(name, linked);
        top.append(identity);
        row.append(top);

        if (workspace.broken) {
            const broken = document.createElement('div');
            broken.className = 'qaap-user-mcp-detail theia-mod-error';
            broken.setAttribute('role', 'status');
            broken.textContent = nls.localize('qaap/workHubSettings/linearBroken',
                'The connection stopped working: an admin has to install Qaaq again.');
            row.append(broken);
        }

        row.append(this.uninstallPrompts.has(id) ? this.createUninstallPrompt(workspace) : this.createWorkspaceActions(workspace));

        if (workspace.linkedAs) {
            row.append(this.createMappings(workspace));
        }

        const notice = this.notices.get(id);
        if (notice) {
            row.append(this.createNoticeLine(notice));
        }
        return row;
    }

    protected createWorkspaceActions(workspace: QaapLinearWorkspaceDto): HTMLElement {
        const id = workspace.workspaceId;
        const bar = document.createElement('div');
        bar.className = 'qaap-user-mcp-actions';
        const busy = this.busy.has(id);
        if (workspace.linkedAs) {
            bar.append(this.createButton('unlink', nls.localize('qaap/workHubSettings/linearUnlink', 'Unlink'),
                'theia-button secondary', busy, () => void this.unlink(workspace)));
        }
        if (workspace.installedByMe) {
            bar.append(this.createButton('uninstall', nls.localize('qaap/workHubSettings/linearUninstall', 'Remove from workspace'),
                'theia-button secondary qaap-user-mcp-danger', busy, () => {
                    this.uninstallPrompts.add(id);
                    this.notices.delete(id);
                    this.render();
                }));
        }
        return bar;
    }

    protected createUninstallPrompt(workspace: QaapLinearWorkspaceDto): HTMLElement {
        const box = document.createElement('div');
        box.className = 'qaap-user-mcp-prompt';
        box.setAttribute('role', 'alertdialog');
        const message = document.createElement('p');
        message.className = 'qaap-user-mcp-prompt-text';
        message.textContent = nls.localize('qaap/workHubSettings/linearRemovePrompt',
            'Remove Qaaq from the Linear workspace {0}? Tasks from that workspace stop reaching Qaaq.', workspace.name);
        const actions = document.createElement('div');
        actions.className = 'qaap-user-mcp-actions';
        const confirm = this.createButton('confirm-uninstall', nls.localizeByDefault('Remove'),
            'theia-button main qaap-user-mcp-danger', this.busy.has(workspace.workspaceId), () => void this.uninstall(workspace));
        const cancel = this.createButton('cancel-uninstall', nls.localizeByDefault('Cancel'), 'theia-button secondary', false, () => {
            this.uninstallPrompts.delete(workspace.workspaceId);
            this.render();
        });
        actions.append(confirm, cancel);
        box.append(message, actions);
        return box;
    }

    protected createMappings(workspace: QaapLinearWorkspaceDto): HTMLElement {
        const id = workspace.workspaceId;
        const block = document.createElement('div');
        block.className = 'qaap-integrations-mappings';
        const heading = document.createElement('p');
        heading.className = 'qaap-integrations-heading';
        heading.textContent = nls.localize('qaap/workHubSettings/linearDefaultRepos', 'Default repositories');
        block.append(heading);
        if (workspace.mappings.length === 0) {
            block.append(this.createNote(nls.localize('qaap/workHubSettings/linearNoMappings', 'No default repositories yet.')));
        }
        for (const mapping of workspace.mappings) {
            block.append(this.createMappingRow(workspace, mapping));
        }
        if (this.mappingFormOpen.has(id)) {
            block.append(this.createMappingForm(workspace));
        } else {
            block.append(this.createButton('add-mapping', nls.localize('qaap/workHubSettings/linearAddMapping', 'Add default repository'),
                'theia-button secondary', this.busy.has(id), () => {
                    this.mappingFormOpen.add(id);
                    this.notices.delete(id);
                    void this.loadScopes(id);
                    this.render();
                }));
        }
        return block;
    }

    protected createMappingRow(workspace: QaapLinearWorkspaceDto, mapping: QaapLinearRepoMappingDto): HTMLElement {
        const row = document.createElement('div');
        row.className = 'qaap-integrations-mapping';
        const label = document.createElement('span');
        label.className = 'qaap-integrations-mapping-label';
        label.textContent = mapping.scopeKind === 'team'
            ? nls.localize('qaap/workHubSettings/linearMappingTeam', 'Team {0} → {1}', mapping.scopeName, mapping.repository)
            : nls.localize('qaap/workHubSettings/linearMappingProject', 'Project {0} → {1}', mapping.scopeName, mapping.repository);
        row.append(label, this.createButton('remove-mapping', nls.localizeByDefault('Remove'),
            'theia-button secondary', this.busy.has(workspace.workspaceId),
            () => void this.act(workspace.workspaceId, () => this.options.client.removeMapping(workspace.workspaceId, mapping.scopeKind, mapping.scopeId))));
        return row;
    }

    protected createMappingForm(workspace: QaapLinearWorkspaceDto): HTMLElement {
        const id = workspace.workspaceId;
        const form = document.createElement('form');
        form.className = 'qaap-user-mcp-form qaap-integrations-form';
        form.noValidate = true;

        const select = document.createElement('select');
        select.className = 'theia-select qaap-integrations-scope-select';
        select.setAttribute('aria-label', nls.localize('qaap/workHubSettings/linearScope', 'Team or project'));
        const scopes = this.scopes.get(id);
        if (!scopes) {
            const loading = new Option(nls.localize('qaap/workHubSettings/linearScopesLoading', 'Loading teams and projects…'), '');
            loading.disabled = true;
            select.append(loading);
        } else {
            select.append(new Option(nls.localize('qaap/workHubSettings/linearScopePick', 'Choose a team or project'), ''));
            if (scopes.teams.length > 0) {
                const teams = document.createElement('optgroup');
                teams.label = nls.localize('qaap/workHubSettings/linearTeams', 'Teams');
                for (const team of scopes.teams) {
                    teams.append(new Option(`${team.name} (${team.key})`, `team:${team.id}`));
                }
                select.append(teams);
            }
            if (scopes.projects.length > 0) {
                const projects = document.createElement('optgroup');
                projects.label = nls.localize('qaap/workHubSettings/linearProjects', 'Projects');
                for (const project of scopes.projects) {
                    projects.append(new Option(project.name, `project:${project.id}`));
                }
                select.append(projects);
            }
        }
        select.value = this.scopeDrafts.get(id) ?? '';
        select.addEventListener('change', () => this.scopeDrafts.set(id, select.value));

        const repository = this.createInput('text', nls.localize('qaap/workHubSettings/linearRepository', 'Repository (owner/name)'), 'qaap-integrations-repo-input');
        repository.placeholder = 'owner/name';
        repository.value = this.repositoryDrafts.get(id) ?? '';
        repository.addEventListener('input', () => this.repositoryDrafts.set(id, repository.value));

        const actions = document.createElement('div');
        actions.className = 'qaap-user-mcp-form-actions';
        const save = document.createElement('button');
        save.type = 'submit';
        save.className = 'theia-button main';
        save.dataset.action = 'save-mapping';
        save.textContent = nls.localizeByDefault('Save');
        save.disabled = this.busy.has(id);
        const cancel = this.createButton('cancel-mapping', nls.localizeByDefault('Cancel'), 'theia-button secondary', false, () => {
            this.mappingFormOpen.delete(id);
            this.notices.delete(id);
            this.render();
        });
        actions.append(save, cancel);

        form.append(this.createField(nls.localize('qaap/workHubSettings/linearScope', 'Team or project'), select),
            this.createField(nls.localize('qaap/workHubSettings/linearRepository', 'Repository (owner/name)'), repository),
            actions);
        form.addEventListener('submit', event => {
            event.preventDefault();
            void this.saveMapping(workspace);
        });
        return form;
    }

    // ---- behaviour -------------------------------------------------------------------------------------------

    protected async startLink(kind: 'install' | 'link'): Promise<void> {
        this.busy.add('setup');
        this.resultNotice = undefined;
        this.render();
        try {
            this.navigate(await this.options.client.start(kind));
        } catch (error) {
            this.resultNotice = { text: this.messageOf(error), error: true };
        }
        this.busy.delete('setup');
        this.render();
    }

    protected async unlink(workspace: QaapLinearWorkspaceDto): Promise<void> {
        await this.act(workspace.workspaceId, () => this.options.client.unlink(workspace.workspaceId));
    }

    protected async uninstall(workspace: QaapLinearWorkspaceDto): Promise<void> {
        this.uninstallPrompts.delete(workspace.workspaceId);
        await this.act(workspace.workspaceId, () => this.options.client.uninstall(workspace.workspaceId));
    }

    protected async loadScopes(id: string): Promise<void> {
        if (this.scopes.has(id) || this.scopesLoading.has(id)) {
            return;
        }
        this.scopesLoading.add(id);
        this.render();
        try {
            this.scopes.set(id, await this.options.client.scopes(id));
        } catch (error) {
            this.notices.set(id, { text: this.messageOf(error), error: true });
        }
        this.scopesLoading.delete(id);
        this.render();
    }

    protected async saveMapping(workspace: QaapLinearWorkspaceDto): Promise<void> {
        const id = workspace.workspaceId;
        const choice = this.scopeDrafts.get(id) ?? '';
        const separator = choice.indexOf(':');
        const scopeKind: QaapLinearScopeKind = choice.slice(0, separator) === 'team' ? 'team' : 'project';
        const scopeId = separator > 0 ? choice.slice(separator + 1) : '';
        const scopes = this.scopes.get(id);
        const scopeName = scopeKind === 'team'
            ? scopes?.teams.find(team => team.id === scopeId)?.name
            : scopes?.projects.find(project => project.id === scopeId)?.name;
        const repository = (this.repositoryDrafts.get(id) ?? '').trim();
        if (!scopeId || !scopeName) {
            this.notices.set(id, { text: nls.localize('qaap/workHubSettings/linearChooseScope', 'Choose a team or project.'), error: true });
            this.render();
            return;
        }
        if (!REPOSITORY_PATTERN.test(repository)) {
            this.notices.set(id, { text: nls.localize('qaap/workHubSettings/linearRepositoryFormat', 'Enter the repository as owner/name.'), error: true });
            this.render();
            return;
        }
        await this.act(id, async () => {
            await this.options.client.setMapping(id, { scopeKind, scopeId, scopeName, repository });
            this.mappingFormOpen.delete(id);
            this.scopeDrafts.delete(id);
            this.repositoryDrafts.delete(id);
        });
    }

    /** Runs one change for a workspace: busy while it runs, then the fresh state, or the server's message. */
    protected async act(id: string, action: () => Promise<unknown>): Promise<void> {
        this.busy.add(id);
        this.notices.delete(id);
        this.render();
        try {
            await action();
            this.busy.delete(id);
            await this.refresh();
        } catch (error) {
            this.busy.delete(id);
            this.notices.set(id, { text: this.messageOf(error), error: true });
            this.render();
        }
    }

    protected messageOf(error: unknown): string {
        return error instanceof Error && error.message
            ? error.message
            : nls.localize('qaap/workHubSettings/linearError', 'Something went wrong. Try again.');
    }

    protected createButton(action: string, label: string, className: string, disabled: boolean, onClick: () => void): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = className;
        button.dataset.action = action;
        button.textContent = label;
        button.disabled = disabled;
        button.addEventListener('click', onClick);
        return button;
    }

    protected createInput(type: string, label: string, className: string): HTMLInputElement {
        const input = document.createElement('input');
        input.type = type;
        input.className = `theia-input ${className}`;
        input.setAttribute('aria-label', label);
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.autocapitalize = 'off';
        return input;
    }

    protected createField(caption: string, control: HTMLElement): HTMLElement {
        const field = document.createElement('label');
        field.className = 'qaap-user-mcp-field';
        const text = document.createElement('span');
        text.className = 'qaap-user-mcp-field-label';
        text.textContent = caption;
        field.append(text, control);
        return field;
    }
}
