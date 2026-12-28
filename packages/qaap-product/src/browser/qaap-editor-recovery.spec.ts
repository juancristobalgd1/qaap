// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { MonacoEditorModel } from '@theia/monaco/lib/browser/monaco-editor-model';
import { QaapEditorRecovery } from './qaap-editor-recovery';

function model(uri: string, text: string, dirty = true): MonacoEditorModel {
    return {
        uri, dirty,
        getText: () => text,
        textEditorModel: { getValueLength: () => text.length },
        isDisposed: () => false
    } as unknown as MonacoEditorModel;
}

describe('IDE draft recovery after a reload', () => {
    let raw: string | null;
    const storage = {
        getItem: (): string | null => raw,
        removeItem: (): void => { raw = null; },
        setItem: (_key: string, value: string): void => { raw = value; }
    };
    const recovery = new QaapEditorRecovery(storage, 'github:alice');
    const project = 'file:///project';
    const first = model('file:///project/main.ts', 'ñ🐈\r\n');
    const second = model('untitled:Untitled-1', 'another draft');

    beforeEach(() => QaapEditorRecovery.clear(storage));

    it('captures dirty text only, including a deletion, and consumes each copy separately', () => {
        recovery.capture([first, second, model('file:///empty', ''), model('file:///clean', 'clean', false), model('user-storage:/settings', 'private')], project);
        const drafts = recovery.read(project);
        expect(drafts.map(draft => draft.text)).to.deep.equal(['ñ🐈\r\n', 'another draft', '']);
        recovery.forget(drafts[0]);
        recovery.capture([], project);
        expect(recovery.read(project)).to.deep.equal(drafts.slice(1));
        recovery.forget(drafts[1]);
        recovery.forget(drafts[2]);
        expect(raw).to.equal(null);
    });

    it('preserves a dismissed offer on another reload and does not duplicate identical drafts', () => {
        recovery.capture([first], project);
        recovery.capture([first, second], project);
        expect(recovery.read(project)).to.have.length(2);
        recovery.capture([model(first.uri, 'a later edit')], project);
        expect(recovery.read(project).map(draft => draft.text)).to.deep.equal(['a later edit', first.getText(), second.getText()]);
    });

    it('recaptures a recovered deletion on a second reload until it is discarded', () => {
        recovery.capture([model('file:///project/main.ts', '')], project);
        const [draft] = recovery.read(project);
        let dirty = false;
        const copy = Object.assign(model('untitled:Untitled-1', '', false), {
            applySnapshot: (snapshot: { value: string }): void => {
                expect(snapshot.value).to.equal('');
                dirty = true;
            }
        });
        Object.defineProperty(copy, 'dirty', { get: () => dirty });
        expect(recovery.confirmCopy(draft, copy)).to.equal(true);
        expect(recovery.read(project)).to.have.length(0);
        recovery.capture([copy], project);
        const [next] = recovery.read(project);
        expect(next).to.include({ uri: copy.uri, text: '' });
        recovery.forget(next);
        expect(recovery.read(project)).to.have.length(0);
    });

    it('keeps the backup when the copy is unavailable or stays clean', () => {
        recovery.capture([model('file:///project/main.ts', '')], project);
        const [draft] = recovery.read(project);
        const clean = Object.assign(model('untitled:Untitled-1', '', false), { applySnapshot: () => undefined });
        expect(recovery.confirmCopy(draft, undefined)).to.equal(false);
        expect(recovery.confirmCopy(draft, clean)).to.equal(false);
        expect(recovery.confirmCopy(draft, first)).to.equal(false);
        expect(recovery.read(project)).to.deep.equal([draft]);
    });

    it('never offers another workspace or account its copies and clears them on account switch', () => {
        recovery.capture([first], project);
        expect(recovery.read('file:///different')).to.have.length(0);
        expect(recovery.read(project)).to.have.length(1);
        expect(new QaapEditorRecovery(storage, 'github:bob').read(project)).to.have.length(0);
        expect(raw).to.equal(null);
    });

    it('skips oversized and unreadable models without breaking recovery for the others', () => {
        const broken = Object.assign(model('file:///gone', ''), { getText: () => { throw new Error('disposed'); } });
        recovery.capture([model('file:///big', 'a'.repeat(1024 * 1024 + 1)), broken, first], project);
        expect(recovery.read(project).map(draft => draft.uri)).to.deep.equal([first.uri]);
    });

    it('keeps the unanswered draft of a project when another one captures its own', () => {
        recovery.capture([first], project);
        recovery.capture([model('file:///other/a.ts', 'other')], 'file:///other');
        expect(recovery.read(project).map(draft => draft.text)).to.deep.equal([first.getText()]);
        expect(recovery.read('file:///other').map(draft => draft.text)).to.deep.equal(['other']);
    });

    it('gives up the longest text, not all of them, when the browser quota is reached', () => {
        const small = new QaapEditorRecovery({
            ...storage, setItem: (_key, value) => {
                if (value.length > 1000) {
                    throw new Error('full');
                }
                raw = value;
            }
        }, 'github:alice');
        small.capture([model('file:///project/big', 'a'.repeat(5000)), first, second], project);
        expect(small.read(project).map(draft => draft.uri)).to.deep.equal([first.uri, second.uri]);
    });

    it('deletes the expired drafts from the storage and keeps the others', () => {
        recovery.capture([first, second], project);
        raw = raw!.replace(/"at":\d+/, `"at":${Date.now() - 25 * 60 * 60 * 1000}`);
        recovery.prune();
        expect(JSON.parse(raw!).drafts.map((draft: { uri: string }) => draft.uri)).to.deep.equal([second.uri]);
    });

    it('tolerates disabled browser storage', () => {
        const deny = (): never => { throw new Error('disabled'); };
        const blocked = new QaapEditorRecovery({ getItem: deny, setItem: deny, removeItem: deny }, 'github:alice');
        expect(() => blocked.capture([first], project)).not.to.throw();
        expect(blocked.read(project)).to.have.length(0);
    });

    it('ignores malformed and expired entries and tolerates a full storage quota', () => {
        raw = '{';
        expect(recovery.read(project)).to.have.length(0);
        recovery.capture([first], project);
        raw = raw!.replace(/"at":\d+/, '"at":1');
        expect(recovery.read(project)).to.have.length(0);
        expect(raw).to.equal(null);
        const full = new QaapEditorRecovery({ ...storage, setItem: () => { throw new Error('full'); } }, 'github:alice');
        expect(() => full.capture([first], project)).not.to.throw();
    });
});
