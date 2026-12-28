// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
let disableJSDOM = enableJSDOM();
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
FrontendApplicationConfigProvider.set({});

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import { ConfirmSaveDialog } from '@theia/core/lib/browser/dialogs';
import type { MonacoEditorModel } from '@theia/monaco/lib/browser/monaco-editor-model';
import { clearQaapAuthSession, placeholderQaapAuthUser, writeQaapAuthSession, QAAP_EDITOR_RECOVERY_STORAGE_KEY } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { invalidateQaapAuthSessionCache } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { QAAP_FORCED_RELOAD_EVENT } from '@theia/qaap-shared-core/lib/browser/qaap-resumable-ws-connection-source';
import { QaapEditorRecoveryContribution } from './qaap-editor-recovery-contribution';
import { EditorDraft, QaapEditorRecovery } from './qaap-editor-recovery';

disableJSDOM();

const PROJECT = 'file:///project';
const alice = { provider: 'github' as const, login: 'alice', name: 'Alice' };

function model(uri: string, text: string): MonacoEditorModel {
    return { uri, dirty: true, getText: () => text, textEditorModel: { getValueLength: () => text.length }, isDisposed: () => false } as unknown as MonacoEditorModel;
}

class TestWorkspace {
    readonly ready = Promise.resolve();
    readonly changed = new Emitter<undefined>();
    readonly onWorkspaceLocationChanged = this.changed.event;
    workspace?: { resource: string };
    constructor(uri?: string) {
        this.workspace = uri ? { resource: uri } : undefined;
    }
    open(uri: string): void {
        this.workspace = { resource: uri };
        this.changed.fire(undefined);
    }
}

class TestContribution extends QaapEditorRecoveryContribution {
    readonly offers: string[] = [];
    readonly created: Array<{ text: string; extension: string }> = [];
    realOffer = false;
    /** Whether the browser was told not to ask "Leave site?". */
    silent = false;
    readonly widgets: object[] = [];
    constructor(workspace: TestWorkspace, ...models: MonacoEditorModel[]) {
        super();
        Object.assign(this, {
            workspace, models: { models, get: () => undefined }, messages: { error: async () => undefined },
            shell: { widgets: this.widgets }, windowService: { setSafeToShutDown: () => this.silent = true },
            untitled: {
                createUntitledResource: async (text: string, extension: string) => {
                    this.created.push({ text, extension });
                    throw new Error('stop here');
                }
            }
        });
    }
    start(): Promise<void> {
        return this.initializeRecovery();
    }
    protected override delay(): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, 1));
    }
    protected override async offer(recovery: QaapEditorRecovery, draft: EditorDraft): Promise<void> {
        this.offers.push(draft.text);
        if (this.realOffer) {
            await super.offer(recovery, draft);
        }
    }
}

describe('IDE draft recovery in the page', () => {
    const originalFetch = globalThis.fetch;
    let contribution: TestContribution | undefined;

    // Node has its own `Event` and `CustomEvent`, which the window of jsdom does not accept.
    const eventClasses = ['Event', 'CustomEvent', 'StorageEvent'] as const;
    const originals = new Map<string, unknown>();

    before(() => {
        disableJSDOM = enableJSDOM();
        for (const name of eventClasses) {
            originals.set(name, Reflect.get(globalThis, name));
            Reflect.set(globalThis, name, Reflect.get(window, name));
        }
    });
    after(() => {
        for (const name of eventClasses) {
            const original = originals.get(name);
            if (original) {
                Reflect.set(globalThis, name, original);
            } else {
                Reflect.deleteProperty(globalThis, name);
            }
        }
        disableJSDOM();
    });

    beforeEach(() => {
        window.sessionStorage.clear();
        window.localStorage.clear();
        writeQaapAuthSession('github', alice);
        answer(200, { signedIn: true, user: alice });
    });
    afterEach(() => {
        contribution?.onStop();
        globalThis.fetch = originalFetch;
        invalidateQaapAuthSessionCache();
    });

    const answer = (status: number, body: object = {}): void => {
        invalidateQaapAuthSessionCache();
        globalThis.fetch = async () => new Response(JSON.stringify(body), { status });
    };
    const seed = (account = 'github:alice', workspace = PROJECT): void => {
        new QaapEditorRecovery(window.sessionStorage, account).capture([model(PROJECT + '/a.ts', 'precious')], workspace);
    };
    const stored = (): string | null => window.sessionStorage.getItem(QAAP_EDITOR_RECOVERY_STORAGE_KEY);
    const leavePage = (): void => { window.dispatchEvent(new window.Event('pagehide')); };
    const start = async (workspace: TestWorkspace, ...models: MonacoEditorModel[]): Promise<TestContribution> => {
        contribution = new TestContribution(workspace, ...models);
        await contribution.start();
        return contribution;
    };

    it('offers the draft of the open project once, and nothing when there is none', async () => {
        expect((await start(new TestWorkspace(PROJECT))).offers).to.deep.equal([]);
        contribution!.onStop();
        seed();
        const workspace = new TestWorkspace(PROJECT);
        const { offers } = await start(workspace);
        workspace.open(PROJECT);
        expect(offers).to.deep.equal(['precious']);
    });

    it('protects a project opened in place from the Work Hub, and offers its draft when it opens', async () => {
        const workspace = new TestWorkspace();
        await start(workspace, model(PROJECT + '/a.ts', 'typed'));
        workspace.open(PROJECT);
        leavePage();
        contribution!.onStop();
        const next = new TestWorkspace();
        const { offers } = await start(next);
        expect(offers).to.deep.equal([]);
        next.open(PROJECT);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(offers).to.deep.equal(['typed']);
    });

    it('stores the draft under the workspace that is open when the page goes, not at the start', async () => {
        const workspace = new TestWorkspace(PROJECT);
        await start(workspace, model(PROJECT + '/a.ts', 'typed'));
        workspace.open('file:///cfg/Untitled.theia-workspace');
        leavePage();
        contribution!.onStop();
        expect((await start(workspace)).offers).to.deep.equal(['typed']);
    });

    it('keeps the draft while the server fails and offers it once the server answers', async () => {
        seed();
        answer(500);
        const pending = start(new TestWorkspace(PROJECT), model(PROJECT + '/b.ts', 'typed meanwhile'));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(stored()).to.contain('precious');
        leavePage();
        expect(stored()).to.contain('precious').and.to.contain('typed meanwhile');
        answer(200, { signedIn: true, user: alice });
        expect((await pending).offers).to.have.members(['precious', 'typed meanwhile']);
    });

    it('deletes the draft when the server says nobody is signed in', async () => {
        seed();
        answer(200, { signedIn: false });
        expect((await start(new TestWorkspace(PROJECT), model(PROJECT + '/b.ts', 'typed'))).offers).to.deep.equal([]);
        leavePage();
        expect(stored()).to.equal(null);
    });

    it('deletes the draft on sign-out, with or without a workspace, and keeps nothing after it', async () => {
        for (const workspace of [new TestWorkspace(), new TestWorkspace(PROJECT)]) {
            writeQaapAuthSession('github', alice);
            seed();
            await start(workspace, model(PROJECT + '/b.ts', 'typed'));
            clearQaapAuthSession();
            leavePage();
            expect(stored()).to.equal(null);
        }
    });

    it('never gives the text to another account', async () => {
        seed();
        await start(new TestWorkspace(PROJECT), model(PROJECT + '/b.ts', 'typed'));
        writeQaapAuthSession('github', { ...alice, login: 'bob' });
        leavePage();
        expect(stored()).to.equal(null);
        seed();
        answer(200, { signedIn: true, user: { ...alice, login: 'bob' } });
        expect((await start(new TestWorkspace(PROJECT))).offers).to.deep.equal([]);
        expect(stored()).to.equal(null);
    });

    /** What this tab sees when another one empties the shared sign-in. */
    const otherTabForgetsUser = (): void => {
        const key = Object.keys(window.localStorage).find(name => name.includes('qaap.auth'))!;
        window.localStorage.clear();
        window.dispatchEvent(new window.StorageEvent('storage', { key }));
    };

    it('keeps the text when another tab forgets the user because the server fails, and deletes it when it was a sign-out', async () => {
        const typed = model(PROJECT + '/b.ts', 'typed');
        await start(new TestWorkspace(PROJECT), typed);
        answer(500);
        otherTabForgetsUser();
        await new Promise(resolve => setTimeout(resolve, 10));
        leavePage();
        expect(stored()).to.contain('typed');
        answer(200, { signedIn: false });
        await new Promise(resolve => setTimeout(resolve, 20));
        leavePage();
        expect(stored()).to.equal(null);
    });

    it('keeps the text while another tab signs the same user in again, key by key, and deletes it for another user', async () => {
        const signInFromOtherTab = async (login: string): Promise<void> => {
            const before = Object.entries(window.localStorage);
            writeQaapAuthSession('github', { ...alice, login });
            const written = Object.entries(window.localStorage).filter(([key]) => key.includes('qaap.auth.'));
            window.localStorage.clear();
            before.forEach(([key, value]) => window.localStorage.setItem(key, value));
            for (const [key, value] of written.sort(([a], [b]) => Number(a.endsWith('user')) - Number(b.endsWith('user')))) {
                window.localStorage.setItem(key, value);
                window.dispatchEvent(new window.StorageEvent('storage', { key }));
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        };
        await start(new TestWorkspace(PROJECT), model(PROJECT + '/b.ts', 'typed'));
        window.removeEventListener('qaap-auth-session-changed', contribution!['checkAccount']);
        window.localStorage.clear();
        await signInFromOtherTab('alice');
        leavePage();
        expect(stored()).to.contain('typed');
        answer(200, { signedIn: true, user: { ...alice, login: 'bob' } });
        await signInFromOtherTab('bob');
        leavePage();
        expect(stored()).to.equal(null);
    });

    it('never stores the text of one account under another one before the server answers', async () => {
        answer(500);
        const pending = start(new TestWorkspace(PROJECT), model(PROJECT + '/b.ts', 'typed'));
        writeQaapAuthSession('github', { ...alice, login: 'bob' });
        leavePage();
        expect(stored()).to.equal(null);
        await pending;
    });

    it('waits for the sign-in screen to close before it asks', async () => {
        seed();
        const gate = document.createElement('div');
        gate.id = 'qaap-login-host';
        document.body.append(gate);
        window.localStorage.clear();
        const { offers } = await start(new TestWorkspace(PROJECT));
        expect(offers).to.deep.equal([]);
        writeQaapAuthSession('github', alice);
        expect(offers).to.deep.equal([]);
        gate.remove();
        await new Promise(resolve => setTimeout(resolve, 1100));
        expect(offers).to.deep.equal(['precious']);
    });

    describe('when the page has to reload because its backend is gone', () => {
        const reload = (): void => { window.dispatchEvent(new window.Event(QAAP_FORCED_RELOAD_EVENT)); };
        const typed = model(PROJECT + '/b.ts', 'typed');

        it('spares the question once all the unsaved text has a copy', async () => {
            await start(new TestWorkspace(PROJECT), typed);
            contribution!.widgets.push({ saveable: typed }, {});
            reload();
            expect(stored()).to.contain('typed');
            expect(contribution!.silent).to.equal(true);
        });

        it('leaves the question when something unsaved has no copy', async () => {
            const spreadsheet = { dirty: true, onDirtyChanged: () => undefined };
            const settings = model('user-storage:/user/settings.json', '{}');
            const huge = model(PROJECT + '/big.ts', 'a'.repeat(1024 * 1024 + 1));
            for (const [models, widgets] of [[[typed], [{ saveable: spreadsheet }]], [[typed, settings], []], [[typed, huge], []]] as const) {
                await start(new TestWorkspace(PROJECT), ...models);
                contribution!.widgets.push(...widgets);
                reload();
                expect(stored()).to.contain('typed');
                expect(contribution!.silent).to.equal(false);
                contribution!.onStop();
            }
        });

        it('leaves the question when the text cannot be stored', async () => {
            await start(new TestWorkspace(PROJECT), typed);
            const prototype = Object.getPrototypeOf(window.sessionStorage);
            const original = prototype.setItem;
            prototype.setItem = () => { throw new Error('full'); };
            try {
                reload();
            } finally {
                prototype.setItem = original;
            }
            expect(contribution!.silent).to.equal(false);
        });
    });

    it('works in local mode, where the browser stores a placeholder user', async () => {
        writeQaapAuthSession('gitlab', placeholderQaapAuthUser('gitlab'));
        answer(200, { signedIn: true, user: { provider: 'gitlab', login: 'dev', name: 'Dev' } });
        seed('gitlab:local');
        const { offers } = await start(new TestWorkspace(PROJECT), model(PROJECT + '/b.ts', 'typed'));
        window.dispatchEvent(new window.CustomEvent('qaap-auth-session-changed'));
        leavePage();
        expect(offers).to.deep.equal(['precious']);
        expect(stored()).to.contain('precious').and.to.contain('typed');
    });

    it('opens the copy after the question was on screen for more than a day', async () => {
        seed();
        const originalOpen = ConfirmSaveDialog.prototype.open;
        const originalNow = Date.now;
        ConfirmSaveDialog.prototype.open = async () => {
            Date.now = () => originalNow() + 25 * 60 * 60 * 1000;
            return true;
        };
        try {
            contribution = new TestContribution(new TestWorkspace(PROJECT));
            contribution.realOffer = true;
            await contribution.start();
            expect(contribution.created).to.deep.equal([{ text: 'precious', extension: '.ts' }]);
        } finally {
            Date.now = originalNow;
            ConfirmSaveDialog.prototype.open = originalOpen;
        }
    });
});
