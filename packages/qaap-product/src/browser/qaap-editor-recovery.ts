// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { MonacoEditorModel } from '@theia/monaco/lib/browser/monaco-editor-model';

export interface EditorDraft {
    readonly uri: string;
    readonly text: string;
    readonly at: number;
}

const key = 'qaap.editorRecovery.v1';
const maxAge = 60 * 60 * 1000;
const maxChars = 1024 * 1024;
const maxDrafts = 20;

/** One tab, one account. Only the IDE which captured a draft can offer it for recovery. */
export class QaapEditorRecovery {

    constructor(protected readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
        protected readonly account: string, protected readonly workspace: string) { }

    static clear(storage: Pick<Storage, 'removeItem'>): void {
        try {
            storage.removeItem(key);
        } catch {
            // Storage can be disabled by browser policy.
        }
    }

    read(): EditorDraft[] {
        try {
            const raw = this.storage.getItem(key);
            if (!raw) {
                return [];
            }
            const value = JSON.parse(raw);
            if (value.account !== this.account || !Array.isArray(value.drafts)) {
                QaapEditorRecovery.clear(this.storage);
                return [];
            }
            const now = Date.now();
            const drafts = value.drafts.filter((draft: EditorDraft) => typeof draft?.uri === 'string'
                && /^(file|untitled):/.test(draft.uri) && typeof draft.text === 'string'
                && typeof draft.at === 'number' && draft.at <= now && now - draft.at < maxAge);
            if (!drafts.length) {
                QaapEditorRecovery.clear(this.storage);
            }
            return value.workspace === this.workspace ? drafts : [];
        } catch {
            QaapEditorRecovery.clear(this.storage);
            return [];
        }
    }

    /** Called synchronously on pagehide, never on a keystroke. Preserve unanswered offers across a second reload. */
    capture(models: readonly MonacoEditorModel[]): void {
        const drafts: EditorDraft[] = [];
        let remaining = maxChars;
        for (const model of models) {
            if (drafts.length >= maxDrafts) {
                break;
            }
            try {
                if (!model.isDisposed() && model.dirty && /^(file|untitled):/.test(model.uri)
                    && model.textEditorModel.getValueLength() <= remaining) {
                    const text = model.getText();
                    drafts.push({ uri: model.uri, text, at: Date.now() });
                    remaining -= text.length;
                }
            } catch {
                // A model being disposed must not prevent the others from being copied.
            }
        }
        if (drafts.length) {
            for (const old of this.read()) {
                if (drafts.length < maxDrafts && old.text.length <= remaining
                    && !drafts.some(draft => draft.uri === old.uri && draft.text === old.text)) {
                    drafts.push(old);
                    remaining -= old.text.length;
                }
            }
            this.write(drafts);
        }
    }

    contains(draft: EditorDraft): boolean {
        return this.read().some(item => this.matches(item, draft));
    }

    /** Only release a backup once the new editor can be captured on the next reload. */
    confirmCopy(draft: EditorDraft, copy: MonacoEditorModel | undefined): boolean {
        if (!copy || copy.isDisposed() || !copy.uri.startsWith('untitled:')) {
            return false;
        }
        // Theia opens empty untitled resources as clean. An intentional deletion is still an edit.
        if (!copy.dirty && draft.text === '' && copy.getText() === '') {
            copy.applySnapshot({ value: '' });
        }
        if (!copy.dirty) {
            return false;
        }
        this.forget(draft);
        return true;
    }

    protected matches(item: EditorDraft, draft: EditorDraft): boolean {
        return item.uri === draft.uri && item.at === draft.at && item.text === draft.text;
    }

    forget(draft: EditorDraft): void {
        const drafts = this.read();
        const index = drafts.findIndex(item => this.matches(item, draft));
        if (index >= 0) {
            drafts.splice(index, 1);
            this.write(drafts);
        }
    }

    protected write(drafts: EditorDraft[]): void {
        if (!drafts.length) {
            QaapEditorRecovery.clear(this.storage);
            return;
        }
        try {
            this.storage.setItem(key, JSON.stringify({ account: this.account, workspace: this.workspace, drafts }));
        } catch {
            // Best effort. Keep any earlier backup if this one exceeds the browser quota.
        }
    }
}
