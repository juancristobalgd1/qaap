// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import { QaapCopilotCredentialStore } from './qaap-copilot-credential-store';
import { QaapWebsocketAuthRegistry } from './qaap-websocket-auth-registry';

describe('QaapCopilotCredentialStore', () => {

    const registry = new QaapWebsocketAuthRegistry();
    let entries: Map<string, string>;
    let store: QaapCopilotCredentialStore;
    let savedMode: string | undefined;

    beforeEach(() => {
        savedMode = process.env.QAAP_CLOUD_MODE;
        delete process.env.QAAP_CLOUD_MODE;
        entries = new Map();
        store = Object.assign(new QaapCopilotCredentialStore(), {
            authRegistry: registry,
            logger: new MockLogger(),
            keyStoreService: {
                getPassword: async (service: string, account: string) => entries.get(`${service}/${account}`),
                setPassword: async (service: string, account: string, password: string) => { entries.set(`${service}/${account}`, password); },
                deletePassword: async (service: string, account: string) => entries.delete(`${service}/${account}`)
            }
        });
    });

    afterEach(() => {
        if (savedMode === undefined) {
            delete process.env.QAAP_CLOUD_MODE;
        } else {
            process.env.QAAP_CLOUD_MODE = savedMode;
        }
    });

    it('keeps the sign-in of each user apart', async () => {
        await registry.runWithLogin('Alice', () => store.set({ token: 'alice-token' }));
        expect(await registry.runWithLogin('alice', () => store.get())).to.deep.equal({ token: 'alice-token' });
        expect(await registry.runWithLogin('bob', () => store.get())).to.equal(undefined);

        await registry.runWithLogin('bob', () => store.delete());
        expect(await registry.runWithLogin('alice', () => store.get())).to.deep.equal({ token: 'alice-token' });
        await registry.runWithLogin('alice', () => store.delete());
        expect(entries.size).to.equal(0);
    });

    it('refuses callers without a login on a hosted backend', async () => {
        await registry.runWithLogin(undefined, () => store.set({ token: 'local-token' }));
        process.env.QAAP_CLOUD_MODE = 'docker';
        expect(await registry.runWithLogin(undefined, () => store.get())).to.equal(undefined);
        const stored = await registry.runWithLogin(undefined, () => store.set({ token: 'x' })).then(() => 'stored', () => 'refused');
        expect(stored).to.equal('refused');
        await registry.runWithLogin(undefined, () => store.delete());
        expect(entries.size).to.equal(1);
    });

    it('keeps the upstream account for a local single-user backend', async () => {
        await registry.runWithLogin(undefined, () => store.set({ token: 'local-token' }));
        expect([...entries.keys()]).to.deep.equal(['theia-copilot/github-copilot']);
    });
});
