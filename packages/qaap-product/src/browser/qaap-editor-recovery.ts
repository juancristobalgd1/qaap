// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { MonacoEditorModel } from '@theia/monaco/lib/browser/monaco-editor-model';
import { QAAP_EDITOR_RECOVERY_STORAGE_KEY as key } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';

export interface EditorDraft {
    readonly uri: string;
    readonly text: string;
    readonly at: number;
    /** The workspace that was open, '' for none. Only that workspace offers the draft. */
    readonly workspace: string;
}

/** An automatic reload can happen at night: the text has to be there the next day. The tab's storage ends with the tab. */
const maxAge = 24 * 60 * 60 * 1000;
const maxChars = 1024 * 1024;
const maxDrafts = 20;

/** Unsaved text of one tab and one account. */
export class QaapEditorRecovery {

    constructor(protected readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, protected readonly account: string) { }

    static clear(storage: Pick<Storage, 'removeItem'>): void {
        try {
            storage.removeItem(key);
        } catch {
            // Storage can be disabled by browser policy.
        }
    }

    /** The drafts of a workspace. Drafts of another account and expired ones are deleted from the storage. */
    read(workspace: string): EditorDraft[] {
        return this.readAll().filter(draft => draft.workspace === workspace);
    }

    protected readAll(): EditorDraft[] {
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
                && /^(file|untitled):/.test(draft.uri) && typeof draft.text === 'string' && typeof draft.workspace === 'string'
                && typeof draft.at === 'number' && draft.at <= now && now - draft.at < maxAge);
            if (drafts.length !== value.drafts.length) {
                this.write(drafts);
            }
            return drafts;
        } catch {
            QaapEditorRecovery.clear(this.storage);
            return [];
        }
    }

    /** Deletes the expired drafts. */
    prune(): void {
        this.readAll();
    }

    /**
     * Called synchronously when the page goes, never on a keystroke. Keeps the unanswered drafts, also those of other
     * workspaces. Returns whether the text of every unsaved model is stored.
     */
    capture(models: readonly MonacoEditorModel[], workspace: string): boolean {
        const drafts: EditorDraft[] = [];
        let remaining = maxChars;
        let unsaved = 0;
        for (const model of models) {
            try {
                if (model.isDisposed() || !model.dirty) {
                    continue;
                }
                unsaved++;
                if (drafts.length < maxDrafts && /^(file|untitled):/.test(model.uri) && model.textEditorModel.getValueLength() <= remaining) {
                    const text = model.getText();
                    drafts.push({ uri: model.uri, text, at: Date.now(), workspace });
                    remaining -= text.length;
                }
            } catch {
                // A model being disposed must not prevent the others from being copied.
            }
        }
        const current = [...drafts];
        let stored = drafts;
        if (drafts.length) {
            for (const old of this.readAll()) {
                if (drafts.length < maxDrafts && old.text.length <= remaining
                    && !drafts.some(draft => draft.uri === old.uri && draft.text === old.text && draft.workspace === old.workspace)) {
                    drafts.push(old);
                    remaining -= old.text.length;
                }
            }
            stored = this.write(drafts);
        }
        return current.length === unsaved && current.every(draft => stored.includes(draft));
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

    forget(draft: EditorDraft): void {
        const drafts = this.readAll();
        const index = drafts.findIndex(item => item.uri === draft.uri && item.at === draft.at && item.text === draft.text);
        if (index >= 0) {
            drafts.splice(index, 1);
            this.write(drafts);
        }
    }

    /** Returns the drafts that fit. */
    protected write(drafts: EditorDraft[]): EditorDraft[] {
        // Over the browser quota the longest text goes first, so that one large file does not cost all the others.
        const kept = [...drafts];
        while (kept.length) {
            try {
                this.storage.setItem(key, JSON.stringify({ account: this.account, drafts: kept }));
                return kept;
            } catch {
                const longest = kept.reduce((most, draft, index) => draft.text.length > kept[most].text.length ? index : most, 0);
                kept.splice(longest, 1);
            }
        }
        if (!drafts.length) {
            QaapEditorRecovery.clear(this.storage);
        }
        return kept;
    }
}
