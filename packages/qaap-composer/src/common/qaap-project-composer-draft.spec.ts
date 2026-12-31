// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    holdUnsentProjectComposerDraft,
    projectComposerDraftStorageKey,
    readProjectComposerDraft,
    writeProjectComposerDraft,
} from './qaap-project-composer-draft';

describe('qaap-project-composer-draft', () => {
    const storage = new Map<string, string>();

    beforeEach(() => {
        storage.clear();
        (global as unknown as { window: Window }).window = {
            sessionStorage: {
                getItem: (key: string) => storage.get(key) ?? null,
                setItem: (key: string, value: string) => { storage.set(key, value); },
                removeItem: (key: string) => { storage.delete(key); },
                clear: () => { storage.clear(); },
                key: () => null,
                length: 0,
            },
        } as unknown as Window;
    });

    it('projectComposerDraftStorageKey scopes the key per project id', () => {
        expect(projectComposerDraftStorageKey('proj-a')).to.equal('qaap.composerDraft.proj-a');
        expect(projectComposerDraftStorageKey('proj-b')).to.equal('qaap.composerDraft.proj-b');
    });

    it('writes and reads a draft scoped to the project id', () => {
        writeProjectComposerDraft('proj-a', 'draft a');
        writeProjectComposerDraft('proj-b', 'draft b');
        expect(readProjectComposerDraft('proj-a', '')).to.equal('draft a');
        expect(readProjectComposerDraft('proj-b', '')).to.equal('draft b');
    });

    it('removes the stored draft when writing an empty value', () => {
        writeProjectComposerDraft('proj-a', 'draft a');
        writeProjectComposerDraft('proj-a', '');
        expect(storage.has(projectComposerDraftStorageKey('proj-a'))).to.equal(false);
    });

    describe('unsent draft of a task waiting for the user', () => {
        const unsentKey = (projectId: string): string => `qaap.composerUnsentDraft.${projectId}`;

        it('is stored, but not shown by a render of the page that is still sending it', () => {
            const release = holdUnsentProjectComposerDraft('held', 'fix it');
            expect(storage.get(unsentKey('held'))).to.equal('fix it');
            expect(readProjectComposerDraft('held', '')).to.equal('');
            release();
            expect(storage.size).to.equal(0);
            expect(readProjectComposerDraft('held', '')).to.equal('');
        });

        it('comes back as the draft after a reload, once', () => {
            // A key this page does not hold is one that an earlier page load left behind.
            storage.set(unsentKey('left'), 'fix it');
            expect(readProjectComposerDraft('other', '')).to.equal('');
            expect(readProjectComposerDraft('left', '')).to.equal('fix it');
            expect(storage.has(unsentKey('left'))).to.equal(false);
            writeProjectComposerDraft('left', '');
            expect(readProjectComposerDraft('left', '')).to.equal('');
        });

        it('keeps a newer draft next to the recovered text', () => {
            storage.set(unsentKey('both'), 'first');
            writeProjectComposerDraft('both', 'second');
            expect(readProjectComposerDraft('both', '')).to.equal('first\n\nsecond');
        });

        it('does not fail the send when sessionStorage throws', () => {
            (global as unknown as { window: Window }).window = {
                sessionStorage: {
                    setItem: () => { throw new Error('unavailable'); },
                    removeItem: () => { throw new Error('unavailable'); },
                },
            } as unknown as Window;
            expect(() => holdUnsentProjectComposerDraft('blocked', 'fix it')()).to.not.throw();
        });
    });

    it('falls back to the in-memory value when nothing is stored', () => {
        expect(readProjectComposerDraft('proj-a', 'in-memory fallback')).to.equal('in-memory fallback');
    });

    it('falls back to the in-memory value when sessionStorage throws', () => {
        (global as unknown as { window: Window }).window = {
            sessionStorage: {
                getItem: () => { throw new Error('unavailable'); },
                setItem: () => { throw new Error('unavailable'); },
                removeItem: () => { throw new Error('unavailable'); },
                clear: () => { /* noop */ },
                key: () => null,
                length: 0,
            },
        } as unknown as Window;
        expect(readProjectComposerDraft('proj-a', 'fallback')).to.equal('fallback');
        expect(() => writeProjectComposerDraft('proj-a', 'value')).to.not.throw();
    });
});
