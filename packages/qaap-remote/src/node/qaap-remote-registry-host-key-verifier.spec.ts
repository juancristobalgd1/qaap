// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { utils } from 'ssh2';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteRegistryHostKeyVerifier } from './qaap-remote-registry-host-key-verifier';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';
import { QaapRemoteSshRegistry } from './qaap-remote-ssh-registry';
import { QaapRemoteSshTestServer } from './test/qaap-remote-ssh-test-server';

const ALICE = { login: 'alice', githubId: 1001 };
const BOB = { login: 'bob', githubId: 1002 };

describe('QaapRemoteRegistryHostKeyVerifier', () => {
    let tmpDir: string;
    let connections: QaapSqliteConnectionRegistry;
    const policy = new QaapRemoteHostKeyPolicy();

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-verifier-'));
        connections = new QaapSqliteConnectionRegistry();
    });
    afterEach(() => {
        connections.closeAll();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const serverKey = (): Buffer => {
        const parsed = utils.parseKey(QaapRemoteSshTestServer.generateHostKey().private);
        if (parsed instanceof Error) {
            throw parsed;
        }
        return parsed.getPublicSSH();
    };

    it('walks the whole TOFU cycle: confirm, accept, reject a changed key, forget, confirm again', async () => {
        const validator = new QaapRemoteSshHostValidator();
        Object.assign(validator, { classifier: new QaapRemoteSshAddressClassifier() });
        const registry = new QaapRemoteSshRegistry({
            validator, keys: new QaapRemoteSshKeyService(), policy, databasePath: path.join(tmpDir, 'r.sqlite'),
            cipher: new QaapSecretCipher([]), connections, env: {},
        });
        const verifier = new QaapRemoteRegistryHostKeyVerifier(registry, policy);
        const { id } = registry.create(ALICE, { label: 'Box', host: 'box.example.com', username: 'deploy' });
        const target = { owner: 'alice', ownerGithubId: 1001, hostId: id };
        const original = serverKey();

        const first = await verifier.verify(target, original);
        expect(first.kind).to.equal('confirm');
        if (first.kind === 'confirm') {
            registry.confirmHostKey(ALICE, id, first.presented);
        }
        expect((await verifier.verify(target, original)).kind).to.equal('accept');

        const impostor = await verifier.verify(target, serverKey());
        expect(impostor).to.include({ kind: 'reject', reason: 'changed' });

        registry.forgetHostKey(ALICE, id);
        expect((await verifier.verify(target, serverKey())).kind).to.equal('confirm');
    });

    it('fails for a server that was deleted, or that belongs to somebody else', async () => {
        const validator = new QaapRemoteSshHostValidator();
        Object.assign(validator, { classifier: new QaapRemoteSshAddressClassifier() });
        const registry = new QaapRemoteSshRegistry({
            validator, keys: new QaapRemoteSshKeyService(), policy, databasePath: path.join(tmpDir, 'r.sqlite'),
            cipher: new QaapSecretCipher([]), connections, env: {},
        });
        const verifier = new QaapRemoteRegistryHostKeyVerifier(registry, policy);
        const { id } = registry.create(ALICE, { label: 'Box', host: 'box.example.com', username: 'deploy' });
        let failure: unknown;
        await verifier.verify({ owner: 'bob', ownerGithubId: 1002, hostId: id }, serverKey()).catch(error => { failure = error; });
        expect(failure).to.have.property('code', 'not-found');
        registry.remove(ALICE, id);
        failure = undefined;
        await verifier.verify({ owner: 'alice', ownerGithubId: 1001, hostId: id }, serverKey()).catch(error => { failure = error; });
        expect(failure).to.have.property('code', 'not-found');
    });

    it('fails closed without the owner id, and for the same login under another account id', async () => {
        const validator = new QaapRemoteSshHostValidator();
        Object.assign(validator, { classifier: new QaapRemoteSshAddressClassifier() });
        const registry = new QaapRemoteSshRegistry({
            validator, keys: new QaapRemoteSshKeyService(), policy, databasePath: path.join(tmpDir, 'r.sqlite'),
            cipher: new QaapSecretCipher([]), connections, env: {},
        });
        const verifier = new QaapRemoteRegistryHostKeyVerifier(registry, policy);
        const { id } = registry.create(ALICE, { label: 'Box', host: 'box.example.com', username: 'deploy' });
        let failure: unknown;
        await verifier.verify({ owner: 'alice', hostId: id }, serverKey()).catch(error => { failure = error; });
        expect(failure).to.have.property('code', 'github-id-required');
        failure = undefined;
        await verifier.verify({ owner: 'alice', ownerGithubId: 2002, hostId: id }, serverKey()).catch(error => { failure = error; });
        expect(failure).to.have.property('code', 'not-found');
        expect(BOB.githubId).to.equal(1002);
    });
});
