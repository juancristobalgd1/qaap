// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import {
    QAAP_PERSONAL_INSTRUCTIONS_MAX_CHARS,
    QAAP_PROJECT_MEMORY_EDIT_MAX_CHARS,
    QAAP_PROJECT_MEMORY_READ_PATH,
    QAAP_PROJECT_MEMORY_WRITE_PATH,
    type QaapProjectMemoryDocument,
} from '@theia/qaap-shared-core/lib/common/qaap-project-memory-protocol';
import { qaapCloneRootIdentity, qaapProjectCloneIdentities, type QaapCloneIdentityProject } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';

export interface MobileWorkHubMemoryProject {
    readonly cwd: string;
    readonly label: string;
}

export interface MobileWorkHubMemorySectionOptions {
    readonly loadProjects: () => Promise<readonly MobileWorkHubMemoryProject[]>;
    readonly currentProjectCwd?: () => string | undefined;
    readonly personalInstructions: string;
    readonly savePersonalInstructions: (text: string) => Promise<void>;
    /** Replaced by specs. */
    readonly fetchImpl?: (input: string, init: RequestInit) => Promise<Response>;
}

/** One entry per repository, and the open project also when no card lists it (a local folder). */
export function toMobileWorkHubMemoryProjects(
    projects: readonly (QaapCloneIdentityProject & { readonly name: string; readonly uri?: unknown })[],
    currentCwd?: string,
): MobileWorkHubMemoryProject[] {
    const byIdentity = new Map<string, MobileWorkHubMemoryProject>();
    for (const project of projects) {
        const cwd = (project.uri as { path?: { toString(): string } } | undefined)?.path?.toString();
        const identity = (qaapProjectCloneIdentities(project)[0] ?? cwd)?.toLowerCase();
        if (cwd && identity && !byIdentity.has(identity)) {
            byIdentity.set(identity, { cwd, label: project.name || cwd });
        }
    }
    if (currentCwd) {
        const identity = (qaapCloneRootIdentity(currentCwd) ?? currentCwd).toLowerCase();
        const label = byIdentity.get(identity)?.label ?? (currentCwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || currentCwd);
        byIdentity.set(identity, { cwd: currentCwd, label });
    }
    return [...byIdentity.values()].sort((a, b) => a.label.localeCompare(b.label));
}

interface Editor {
    readonly node: HTMLElement;
    readonly input: HTMLTextAreaElement;
    readonly save: HTMLButtonElement;
    readonly status: HTMLElement;
}

/** Settings → Memory, below its switches: the person's instructions for every project, and the notes of each project. */
export class MobileWorkHubMemorySection implements Disposable {

    readonly node: HTMLElement;

    protected readonly instructions: Editor;
    protected savedInstructions: string;
    protected readonly projectSelect: HTMLSelectElement;
    protected readonly notes: Editor;
    protected document: QaapProjectMemoryDocument | undefined;
    protected selectedCwd = '';
    protected loadToken = 0;
    protected disposed = false;

    constructor(protected readonly options: MobileWorkHubMemorySectionOptions) {
        this.node = document.createElement('section');
        this.node.className = 'qaap-memory';
        this.savedInstructions = options.personalInstructions.trim();
        this.instructions = this.createEditor(
            nls.localize('qaap/memory/instructions', 'Your instructions'),
            nls.localize('qaap/memory/instructionsHelp', 'Sent to every agent, in all your projects. For example: the language to answer in, or how much detail you want.'),
            QAAP_PERSONAL_INSTRUCTIONS_MAX_CHARS,
            () => this.saveInstructions(),
        );
        this.instructions.input.value = this.savedInstructions;
        this.projectSelect = document.createElement('select');
        this.projectSelect.className = 'qaap-memory-project';
        this.projectSelect.setAttribute('aria-label', nls.localize('qaap/memory/project', 'Project'));
        this.projectSelect.addEventListener('change', () => this.selectProject(this.projectSelect.value));
        this.notes = this.createEditor(
            nls.localize('qaap/memory/notes', 'Project notes'),
            nls.localize('qaap/memory/notesHelp',
                'What agents remember about a project, one note per line. Correct or delete what is wrong. When there are many, agents get the most recent ones.'),
            QAAP_PROJECT_MEMORY_EDIT_MAX_CHARS,
            () => this.saveNotes(),
        );
        this.notes.input.before(this.projectSelect);
        this.notes.input.placeholder = nls.localize('qaap/memory/notesEmpty', 'No notes yet. Agents add them as you make decisions, or write your own.');
        this.node.append(this.instructions.node, this.notes.node);
        this.updateButtons();
    }

    async show(): Promise<void> {
        let projects: readonly MobileWorkHubMemoryProject[] = [];
        try {
            projects = await this.options.loadProjects();
        } catch {
            // Shown as no projects below; the instructions do not depend on them.
        }
        if (this.disposed) {
            return;
        }
        this.projectSelect.replaceChildren(...projects.map(project => {
            const option = document.createElement('option');
            option.value = project.cwd;
            option.textContent = project.label;
            return option;
        }));
        this.projectSelect.hidden = projects.length === 0;
        const current = this.options.currentProjectCwd?.();
        const selected = projects.find(project => project.cwd === current) ?? projects[0];
        if (!selected) {
            this.notes.input.disabled = true;
            this.setStatus(this.notes, nls.localize('qaap/memory/noProjects', 'Open a project to see its notes.'));
            return;
        }
        await this.loadNotes(selected.cwd);
    }

    dispose(): void {
        this.disposed = true;
        this.node.remove();
    }

    protected createEditor(title: string, help: string, maxLength: number, save: () => Promise<void>): Editor {
        const node = document.createElement('div');
        node.className = 'qaap-memory-editor';
        const heading = document.createElement('h3');
        heading.className = 'qaap-memory-title';
        heading.textContent = title;
        const helpText = document.createElement('p');
        helpText.className = 'qaap-memory-help';
        helpText.textContent = help;
        const input = document.createElement('textarea');
        input.className = 'theia-input qaap-memory-text';
        input.rows = 4;
        input.maxLength = maxLength;
        input.setAttribute('aria-label', title);
        const footer = document.createElement('div');
        footer.className = 'qaap-memory-footer';
        const status = document.createElement('span');
        status.className = 'qaap-memory-status';
        status.setAttribute('role', 'status');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-button main';
        button.textContent = nls.localizeByDefault('Save');
        button.addEventListener('click', () => { void save(); });
        footer.append(status, button);
        node.append(heading, helpText, input, footer);
        const editor: Editor = { node, input, save: button, status };
        input.addEventListener('input', () => {
            this.setStatus(editor, '');
            this.updateButtons();
        });
        return editor;
    }

    protected updateButtons(): void {
        this.instructions.save.disabled = this.instructions.input.value.trim() === this.savedInstructions;
        this.notes.save.disabled = !this.document || !this.notesEdited();
    }

    protected notesEdited(): boolean {
        return !!this.document && this.notes.input.value.trim() !== this.document.text.trim();
    }

    protected setStatus(editor: Editor, text: string, failed = false): void {
        editor.status.textContent = text;
        editor.status.classList.toggle('theia-mod-error', failed);
    }

    protected async saveInstructions(): Promise<void> {
        const text = this.instructions.input.value.trim();
        this.instructions.save.disabled = true;
        try {
            await this.options.savePersonalInstructions(text);
            this.savedInstructions = text;
            this.setStatus(this.instructions, nls.localize('qaap/memory/saved', 'Saved'));
        } catch (error) {
            this.setStatus(this.instructions, error instanceof Error ? error.message : String(error), true);
        }
        this.updateButtons();
    }

    protected selectProject(cwd: string): void {
        if (this.notesEdited()) {
            // Never drop what the person typed: they save it, or undo it, first.
            this.projectSelect.value = this.selectedCwd;
            this.setStatus(this.notes, nls.localize('qaap/memory/saveFirst', 'Save your changes before you choose another project.'), true);
            return;
        }
        void this.loadNotes(cwd);
    }

    protected async loadNotes(cwd: string): Promise<void> {
        const token = ++this.loadToken;
        this.selectedCwd = cwd;
        this.projectSelect.value = cwd;
        this.document = undefined;
        this.notes.input.value = '';
        this.notes.input.disabled = true;
        this.setStatus(this.notes, nls.localizeByDefault('Loading...'));
        this.updateButtons();
        try {
            const loaded = await this.request(QAAP_PROJECT_MEMORY_READ_PATH, { cwd });
            if (this.disposed || token !== this.loadToken) {
                return;
            }
            this.document = loaded;
            this.notes.input.value = loaded.text;
            this.notes.input.disabled = false;
            this.setStatus(this.notes, '');
        } catch (error) {
            if (!this.disposed && token === this.loadToken) {
                this.setStatus(this.notes, error instanceof Error ? error.message : String(error), true);
            }
        }
        this.updateButtons();
    }

    protected async saveNotes(): Promise<void> {
        if (!this.document) {
            return;
        }
        const token = this.loadToken;
        this.notes.save.disabled = true;
        this.notes.input.disabled = true;
        this.projectSelect.disabled = true;
        try {
            const saved = await this.request(QAAP_PROJECT_MEMORY_WRITE_PATH, {
                cwd: this.selectedCwd, text: this.notes.input.value, revision: this.document.revision,
            });
            if (token === this.loadToken) {
                this.document = saved;
                this.notes.input.value = saved.text;
                this.setStatus(this.notes, nls.localize('qaap/memory/saved', 'Saved'));
            }
        } catch (error) {
            this.setStatus(this.notes, error instanceof Error ? error.message : String(error), true);
        }
        this.notes.input.disabled = false;
        this.projectSelect.disabled = false;
        this.updateButtons();
    }

    protected async request(path: string, body: unknown): Promise<QaapProjectMemoryDocument> {
        const response = await (this.options.fetchImpl ?? ((input, init) => fetch(input, init)))(path, {
            method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const payload = await response.json().catch(() => undefined) as (QaapProjectMemoryDocument & { error?: string }) | undefined;
        if (!response.ok || !payload) {
            throw new Error(payload?.error || `${response.status} ${response.statusText}`.trim());
        }
        return payload;
    }
}
