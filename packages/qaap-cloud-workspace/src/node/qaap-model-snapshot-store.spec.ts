// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import { QaapModelSnapshotStore } from './qaap-model-snapshot-store';
import { QaapWebsocketAuthRegistry } from './qaap-websocket-auth-registry';

describe('QaapModelSnapshotStore', () => {

    const registry = new QaapWebsocketAuthRegistry();
    let directory: string;
    let store: QaapModelSnapshotStore;
    let savedMode: string | undefined;

    beforeEach(() => {
        savedMode = process.env.QAAP_CLOUD_MODE;
        delete process.env.QAAP_CLOUD_MODE;
        directory = mkdtempSync(join(tmpdir(), 'qaap-model-snapshots-'));
        store = Object.assign(new QaapModelSnapshotStore(), {
            authRegistry: registry,
            logger: new MockLogger(),
            envVariablesServer: { getConfigDirUri: async () => FileUri.create(directory).toString() }
        });
    });

    afterEach(() => {
        rmSync(directory, { recursive: true, force: true });
        if (savedMode === undefined) {
            delete process.env.QAAP_CLOUD_MODE;
        } else {
            process.env.QAAP_CLOUD_MODE = savedMode;
        }
    });

    it('never shows one user the models of another user\'s key', async () => {
        await registry.runWithLogin('../alice', () => store.write('openai.json', [{ id: 'ft:alice-private' }]));
        expect(await registry.runWithLogin('../alice', () => store.read('openai.json'))).to.deep.equal([{ id: 'ft:alice-private' }]);
        expect(await registry.runWithLogin('bob', () => store.read('openai.json'))).to.equal(undefined);
        expect(await registry.runWithLogin(undefined, () => store.read('openai.json'))).to.equal(undefined);
    });

    it('stores nothing for callers without a login on a hosted backend', async () => {
        process.env.QAAP_CLOUD_MODE = 'docker';
        await registry.runWithLogin(undefined, () => store.write('openai.json', [{ id: 'gpt' }]));
        delete process.env.QAAP_CLOUD_MODE;
        expect(await registry.runWithLogin(undefined, () => store.read('openai.json'))).to.equal(undefined);
    });
});
