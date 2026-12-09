// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import {
    QAAP_EXTERNAL_INTEGRATION_HANDLE_TTL_MS,
    QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE,
    QaapExternalIntegrationStore,
    QaapExternalIntegrationStoreError,
} from './qaap-external-integration-store';

describe('QaapExternalIntegrationStore', () => {
    let dir: string;
    let databasePath: string;
    let connections: QaapSqliteConnectionRegistry;
    let clock: number;
    const alice = { login: 'alice', githubId: 11 };
    const bob = { login: 'bob', githubId: 22 };
    const cipher = new QaapSecretCipher([{ kid: 'k1', key: Buffer.alloc(32, 7) }]);

    const create = (options: { cipher?: QaapSecretCipher; env?: NodeJS.ProcessEnv } = {}): QaapExternalIntegrationStore =>
        new QaapExternalIntegrationStore({ databasePath, connections, cipher: options.cipher ?? cipher, env: options.env ?? {}, now: () => clock });

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-integrations-'));
        databasePath = path.join(dir, 'nested', 'integrations.sqlite');
        connections = new QaapSqliteConnectionRegistry();
        clock = 1_000_000;
    });

    afterEach(() => {
        connections.closeAll();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('seals installation tokens bound to their workspace and field', () => {
        const store = create();
        store.saveInstallation({ source: 'linear', workspaceId: 'org-1', workspaceName: 'Acme', appUserId: 'app-1', installedBy: alice },
            { accessToken: 'access-secret', refreshToken: 'refresh-secret', expiresAt: 5 });
        expect(store.openTokens('linear', 'org-1')).to.deep.equal({ accessToken: 'access-secret', refreshToken: 'refresh-secret', expiresAt: 5 });
        connections.closeAll();
        const database = new DatabaseSync(databasePath);
        const row = database.prepare('SELECT access_token, refresh_token FROM integration_installations').get() as { access_token: string; refresh_token: string };
        database.close();
        expect(row.access_token).not.to.contain('access-secret');
        expect(row.refresh_token).not.to.contain('refresh-secret');
        expect(cipher.isEncrypted(row.access_token)).to.equal(true);
        // Sealed for org-1/access: it does not open as another workspace's or field's value.
        expect(() => cipher.decrypt(row.access_token, QaapExternalIntegrationStore.aad('linear', 'org-2', 'access'))).to.throw();
        expect(() => cipher.decrypt(row.access_token, QaapExternalIntegrationStore.aad('linear', 'org-1', 'refresh'))).to.throw();
    });

    it('refuses to store tokens in the clear in production, and allows it in development', () => {
        const plain = new QaapSecretCipher([]);
        const input = { source: 'linear' as const, workspaceId: 'org-1', workspaceName: 'Acme', appUserId: 'app-1', installedBy: alice };
        expect(() => create({ cipher: plain, env: { NODE_ENV: 'production' } }).saveInstallation(input, { accessToken: 'a' }))
            .to.throw(QaapExternalIntegrationStoreError, /QAAP_SECRETS_KEYS/);
        expect(create({ cipher: plain, env: { NODE_ENV: 'production' } }).canSeal()).to.equal(false);
        create({ cipher: plain }).saveInstallation(input, { accessToken: 'a' });
    });

    it('keeps a rotated refresh token and marks a broken installation until the next save', () => {
        const store = create();
        store.saveInstallation({ source: 'linear', workspaceId: 'org-1', workspaceName: 'Acme', appUserId: 'app-1', installedBy: alice },
            { accessToken: 'a1', refreshToken: 'r1' });
        store.updateTokens('linear', 'org-1', { accessToken: 'a2', refreshToken: 'r2', expiresAt: 9 });
        expect(store.openTokens('linear', 'org-1')).to.deep.equal({ accessToken: 'a2', refreshToken: 'r2', expiresAt: 9 });
        store.updateTokens('linear', 'org-1', { accessToken: 'a3' });
        expect(store.openTokens('linear', 'org-1')?.refreshToken).to.equal('r2');
        store.markInstallationBroken('linear', 'org-1');
        expect(store.getInstallation('linear', 'org-1')?.brokenAt).to.equal(clock);
        store.updateTokens('linear', 'org-1', { accessToken: 'a4' });
        expect(store.getInstallation('linear', 'org-1')?.brokenAt).to.equal(undefined);
    });

    it('binds an external user to one account: another account must wait for an unlink', () => {
        const store = create();
        store.link({ source: 'linear', workspaceId: 'org-1', externalUserId: 'u-1', externalName: 'Alice', owner: alice });
        expect(store.findLink('linear', 'org-1', 'u-1')?.owner).to.deep.equal(alice);
        expect(() => store.link({ source: 'linear', workspaceId: 'org-1', externalUserId: 'u-1', externalName: 'Alice', owner: bob }))
            .to.throw(QaapExternalIntegrationStoreError, /another Qaap account/);
        // Re-linking the same account to another Linear user replaces its link in that workspace.
        store.link({ source: 'linear', workspaceId: 'org-1', externalUserId: 'u-9', externalName: 'Alice 2', owner: alice });
        expect(store.findLink('linear', 'org-1', 'u-1')).to.equal(undefined);
        expect(store.listLinksFor('linear', alice).map(link => link.externalUserId)).to.deep.equal(['u-9']);
        expect(store.unlink('linear', 'org-1', alice)).to.equal(true);
        store.link({ source: 'linear', workspaceId: 'org-1', externalUserId: 'u-1', externalName: 'Bob', owner: bob });
        expect(store.findLink('linear', 'org-1', 'u-1')?.owner).to.deep.equal(bob);
    });

    it('claims a delivery once, durably', () => {
        expect(create().claimDelivery('linear', 'd-1')).to.equal(true);
        connections.closeAll();
        expect(create().claimDelivery('linear', 'd-1')).to.equal(false);
        expect(create().claimDelivery('slack', 'd-1')).to.equal(true);
    });

    it('opens handles with their targets, records each reply once and caps them', () => {
        const store = create();
        const task = store.openTask({
            source: 'linear', workspaceId: 'org-1', owner: alice, target: { agentSessionId: 's-1' },
            repository: { owner: 'acme', repo: 'demo', repositoryId: 99 }, subjectKey: 'linear:i-1',
        });
        expect(task.handle).to.match(/^[A-Za-z0-9_-]{32}$/);
        expect(store.findOpenTaskByTarget('linear', 'agentSessionId', 's-1')?.handle).to.equal(task.handle);
        expect(store.findOpenTaskBySubject('linear', 'linear:i-1', alice)?.handle).to.equal(task.handle);
        expect(store.findOpenTaskBySubject('linear', 'linear:i-1', bob)).to.equal(undefined);
        store.setConversation(task.handle, 'conv-1');
        expect(store.reserveReply(task.handle, 'pr:1:m1', 4)).to.equal(true);
        expect(store.reserveReply(task.handle, 'pr:1:m1', 4)).to.equal(false);
        const reread = store.getOpenTask(task.handle)!;
        expect(reread).to.include({ conversationId: 'conv-1', replies: 1, lastSeq: 4 });
        expect(reread.published).to.deep.equal(['pr:1:m1']);
        store.releaseReply(task.handle, 'pr:1:m1');
        expect(store.getOpenTask(task.handle)).to.include({ replies: 0 });
        expect(store.reserveReply(task.handle, 'pr:1:m1', 4)).to.equal(true);
        for (let i = 1; i < QAAP_EXTERNAL_INTEGRATION_MAX_REPLIES_PER_HANDLE; i++) {
            store.countReply(task.handle);
        }
        expect(store.reserveReply(task.handle, 'failed:m2', 5)).to.equal(false);
        expect(store.countReply(task.handle)).to.equal(false);
        expect(store.listOpenLogins()).to.deep.equal(['alice']);
        clock += QAAP_EXTERNAL_INTEGRATION_HANDLE_TTL_MS + 1;
        expect(store.listOpenLogins()).to.deep.equal([]);
    });

    it('forgets everything of a workspace when the app goes away', () => {
        const store = create();
        store.saveInstallation({ source: 'linear', workspaceId: 'org-1', workspaceName: 'Acme', appUserId: 'app-1', installedBy: alice }, { accessToken: 'a' });
        store.link({ source: 'linear', workspaceId: 'org-1', externalUserId: 'u-1', externalName: 'Alice', owner: alice });
        store.setMapping({ source: 'linear', workspaceId: 'org-1', scopeKind: 'team', scopeId: 't-1', scopeName: 'Eng', owner: 'acme', repo: 'demo', repositoryId: 99, setByLogin: 'alice' });
        store.openTask({ source: 'linear', workspaceId: 'org-1', owner: alice, target: {}, repository: { owner: 'acme', repo: 'demo', repositoryId: 99 }, subjectKey: 'k' });
        store.removeWorkspace('linear', 'org-1');
        expect(store.getInstallation('linear', 'org-1')).to.equal(undefined);
        expect(store.findLink('linear', 'org-1', 'u-1')).to.equal(undefined);
        expect(store.listMappings('linear', 'org-1')).to.deep.equal([]);
        expect(store.listOpenTasksFor('alice')).to.deep.equal([]);
    });
});
