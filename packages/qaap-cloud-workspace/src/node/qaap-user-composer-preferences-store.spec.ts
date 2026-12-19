// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapUserComposerPreferencesEndpoint } from './qaap-user-composer-preferences-endpoint';
import { QaapUserComposerPreferencesStore } from './qaap-user-composer-preferences-store';

class TestPreferencesStore extends QaapUserComposerPreferencesStore {
    constructor(protected readonly databasePath: string) {
        super();
    }
    protected override resolveDatabasePath(): string {
        return this.databasePath;
    }
}

const luna = { provider: 'openai', vendor: 'codex', modelId: 'gpt-5.6-luna' };
const pickle = { provider: 'openai', vendor: 'opencode', modelId: 'opencode/big-pickle' };

describe('QaapUserComposerPreferencesStore', () => {

    let dir: string;
    let store: QaapUserComposerPreferencesStore;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-prefs-'));
        store = new TestPreferencesStore(path.join(dir, 'qaap.sqlite'));
    });

    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('keeps each user apart and merges models per harness', () => {
        store.update('alice', { agentId: 'opencode', models: { opencode: pickle } });
        store.update('alice', { agentId: 'codex', models: { codex: luna } });

        expect(store.get('alice')).to.deep.equal({ agentId: 'codex', models: { opencode: pickle, codex: luna } });
        expect(store.get('bob')).to.deep.equal({});
    });

    it('stores only the sanitized shape', () => {
        store.update('alice', {
            agentId: 'codex; rm -rf /',
            models: { codex: { provider: 'openai', vendor: 'codex' }, 'bad id!': luna, opencode: pickle },
            extra: 'dropped',
        });
        expect(store.get('alice')).to.deep.equal({ models: { opencode: pickle } });
    });

    it('survives a backend restart (new store over the same database)', () => {
        store.update('alice', { agentId: 'codex', models: { codex: luna } });
        const reopened = new TestPreferencesStore(path.join(dir, 'qaap.sqlite'));
        expect(reopened.get('alice')).to.deep.equal({ agentId: 'codex', models: { codex: luna } });
    });

    it('sanitizes and persists desktopAuxPanel orthogonally to composer model choices', () => {
        store.update('alice', { agentId: 'codex', models: { codex: luna } });
        store.update('alice', {
            desktopAuxPanel: {
                open: true,
                width: 512.4,
                maximized: false,
                tabs: ['preview', 'preview', 'terminal', 'bogus', { kind: 'plugin', key: 'x' }],
                activeIndex: 0,
            },
        });

        const reopened = new TestPreferencesStore(path.join(dir, 'qaap.sqlite'));
        expect(reopened.get('alice')).to.deep.equal({
            agentId: 'codex',
            models: { codex: luna },
            desktopAuxPanel: {
                open: true,
                width: 512,
                maximized: false,
                tabs: ['preview', 'terminal'],
                activeIndex: 0,
            },
        });

        // Closing the panel updates desktopAuxPanel without touching agentId/models.
        reopened.update('alice', { desktopAuxPanel: { open: false, tabs: ['preview'], activeIndex: 0 } });
        expect(reopened.get('alice')).to.deep.equal({
            agentId: 'codex',
            models: { codex: luna },
            desktopAuxPanel: { open: false, tabs: ['preview'], activeIndex: 0 },
        });
    });
});

describe('QaapUserComposerPreferencesEndpoint', () => {

    function endpointFor(login: string | undefined, store: { get: (l?: string) => unknown; update: (l: string | undefined, p: unknown) => unknown }): QaapUserComposerPreferencesEndpoint {
        const endpoint = Object.create(QaapUserComposerPreferencesEndpoint.prototype) as QaapUserComposerPreferencesEndpoint;
        Object.assign(endpoint, {
            preferences: store,
            auth: {
                authenticate: () => login ? { kind: 'authenticated', userLogin: login } : { kind: 'unauthorized' },
                resolveUserLogin: (ctx: { userLogin?: string }) => ctx.userLogin,
            },
        });
        return endpoint;
    }

    interface FakeResponse {
        statusCode?: number;
        body?: unknown;
        status(code: number): FakeResponse;
        json(body: unknown): void;
    }

    function response(): FakeResponse {
        const res: FakeResponse = {
            status(code: number): FakeResponse { res.statusCode = code; return res; },
            json(body: unknown): void { res.statusCode ??= 200; res.body = body; },
        };
        return res;
    }

    it('reads and writes only the signed-in user\'s preferences', () => {
        const calls: Array<[string, string | undefined, unknown?]> = [];
        const store = {
            get: (l?: string) => { calls.push(['get', l]); return { agentId: 'codex' }; },
            update: (l: string | undefined, p: unknown) => { calls.push(['update', l, p]); return { agentId: 'codex' }; },
        };
        const endpoint = endpointFor('alice', store) as unknown as {
            handleGet(req: unknown, res: unknown): void;
            handlePut(req: unknown, res: unknown): void;
        };
        const getRes = response();
        endpoint.handleGet({}, getRes);
        const putRes = response();
        endpoint.handlePut({ body: { agentId: 'codex' } }, putRes);
        expect(getRes.body).to.deep.equal({ agentId: 'codex' });
        expect(calls).to.deep.equal([['get', 'alice'], ['update', 'alice', { agentId: 'codex' }]]);
    });

    it('answers 401 when signed out and never touches the store', () => {
        let touched = false;
        const store = { get: () => { touched = true; return {}; }, update: () => { touched = true; return {}; } };
        const endpoint = endpointFor(undefined, store) as unknown as { handlePut(req: unknown, res: unknown): void };
        const res = response();
        endpoint.handlePut({ body: { agentId: 'codex' } }, res);
        expect(res.statusCode).to.equal(401);
        expect(touched).to.equal(false);
    });
});
