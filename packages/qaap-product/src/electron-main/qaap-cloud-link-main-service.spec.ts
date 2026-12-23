// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isQaapHandoffTransferQueryAllowed, QaapCloudLinkEnvironment, QaapCloudLinkMainService } from './qaap-cloud-link-main-service';
import { QaapCloudLinkTokenVault, type QaapSafeStorageLike } from './qaap-cloud-link-token-vault';

/** Reversible "encryption" that is visibly not plain text, so a test can tell the file never holds the token. */
class FakeSafeStorage implements QaapSafeStorageLike {
    available = true;
    isEncryptionAvailable(): boolean {
        return this.available;
    }
    encryptString(plainText: string): Buffer {
        if (!this.available) {
            throw new Error('unavailable');
        }
        return Buffer.from(Buffer.from(plainText, 'utf8').map(byte => byte ^ 0x5a));
    }
    decryptString(encrypted: Buffer): string {
        return Buffer.from(encrypted.map(byte => byte ^ 0x5a)).toString('utf8');
    }
}

const CLOUD = 'https://cloud.test';

describe('Desktop cloud link transfer query (Electron main)', () => {
    const POLL = '/qaap/api/handoff/device-requests';

    it('allows no query, and the long poll with wait and remote=1', () => {
        expect(isQaapHandoffTransferQueryAllowed('/qaap/api/handoff/conversations/c1/pull', undefined)).to.equal(true);
        expect(isQaapHandoffTransferQueryAllowed(POLL, 'wait=25')).to.equal(true);
        expect(isQaapHandoffTransferQueryAllowed(POLL, 'wait=25&remote=1')).to.equal(true);
    });

    it('refuses any other query, on the poll and on every other route', () => {
        expect(isQaapHandoffTransferQueryAllowed(POLL, 'wait=25&remote=0')).to.equal(false);
        expect(isQaapHandoffTransferQueryAllowed(POLL, 'remote=1')).to.equal(false);
        expect(isQaapHandoffTransferQueryAllowed(POLL, 'wait=25&remote=1&x=1')).to.equal(false);
        expect(isQaapHandoffTransferQueryAllowed(POLL, 'wait=100')).to.equal(false);
        expect(isQaapHandoffTransferQueryAllowed('/qaap/api/handoff/conversations/c1/remote-command', 'wait=25&remote=1')).to.equal(false);
        expect(isQaapHandoffTransferQueryAllowed('/qaap/api/handoff/device-results', 'wait=25&remote=1')).to.equal(false);
    });
});

describe('Desktop cloud link (Electron main)', () => {
    let dir: string;
    let safeStorage: FakeSafeStorage;
    let tokenFilePath: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cloud-link-'));
        tokenFilePath = path.join(dir, 'userData', 'qaap-cloud-link.bin');
        safeStorage = new FakeSafeStorage();
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    describe('QaapCloudLinkTokenVault', () => {
        const record = { token: 'qaap_lnk_secret', login: 'alice', deviceName: 'Laptop', cloudUrl: CLOUD, linkedAt: 1 };

        it('stores the token encrypted and reads it back', () => {
            const vault = new QaapCloudLinkTokenVault(safeStorage, tokenFilePath);
            expect(vault.store(record)).to.equal('stored');
            expect(fs.readFileSync(tokenFilePath).toString('latin1')).to.not.contain('qaap_lnk_secret');
            if (process.platform !== 'win32') {
                expect(fs.statSync(tokenFilePath).mode & 0o777).to.equal(0o600);
            }
            expect(vault.read()).to.deep.equal(record);
            vault.clear();
            expect(vault.read()).to.equal(undefined);
            expect(fs.existsSync(tokenFilePath)).to.equal(false);
        });

        it('refuses to store anything when safeStorage is unavailable', () => {
            safeStorage.available = false;
            const vault = new QaapCloudLinkTokenVault(safeStorage, tokenFilePath);
            expect(vault.isAvailable()).to.equal(false);
            expect(vault.store(record)).to.equal('unavailable');
            expect(fs.existsSync(tokenFilePath)).to.equal(false);
            expect(vault.read()).to.equal(undefined);
        });

        it('treats an unreadable file as not linked', () => {
            fs.mkdirSync(path.dirname(tokenFilePath), { recursive: true });
            fs.writeFileSync(tokenFilePath, 'garbage');
            expect(new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).read()).to.equal(undefined);
        });

        it('says unknown, and keeps the file, when decryption throws (keychain locked or denied)', () => {
            const vault = new QaapCloudLinkTokenVault(safeStorage, tokenFilePath);
            vault.store(record);
            safeStorage.decryptString = (): string => {
                throw new Error('User canceled the keychain prompt');
            };
            expect(vault.readState()).to.deep.equal({ kind: 'unknown' });
            expect(vault.read()).to.equal(undefined);
            expect(fs.existsSync(tokenFilePath)).to.equal(true);
        });

        it('says unknown, and keeps the file, while safeStorage is unavailable', () => {
            const vault = new QaapCloudLinkTokenVault(safeStorage, tokenFilePath);
            vault.store(record);
            safeStorage.available = false;
            expect(vault.readState()).to.deep.equal({ kind: 'unknown' });
            expect(fs.existsSync(tokenFilePath)).to.equal(true);
        });

        it('says none, a definite "not linked", for a missing file and for malformed content', () => {
            expect(new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).readState()).to.deep.equal({ kind: 'none' });
            fs.mkdirSync(path.dirname(tokenFilePath), { recursive: true });
            fs.writeFileSync(tokenFilePath, 'garbage');
            expect(new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).readState()).to.deep.equal({ kind: 'none' });
        });
    });

    describe('QaapCloudLinkMainService', () => {
        interface FakeCloud {
            calls: string[];
            opened: string[];
            tokenAnswers: Array<{ status: number; body: unknown }>;
            whoamiStatus: number;
            revokeFails: boolean;
            startBody: Record<string, unknown>;
        }
        let cloud: FakeCloud;
        let now: number;
        let env: NodeJS.ProcessEnv;
        let service: QaapCloudLinkMainService;

        const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

        beforeEach(() => {
            now = 1_000_000;
            env = { QAAP_CLOUD_HANDOFF: '1', QAAP_CLOUD_URL: CLOUD };
            cloud = {
                calls: [], opened: [], tokenAnswers: [], whoamiStatus: 200, revokeFails: false,
                startBody: {
                    deviceCode: 'device-code-1', userCode: 'BCDF-GHJK', verificationUri: `${CLOUD}/qaap/handoff/link`,
                    verificationUriComplete: `${CLOUD}/qaap/handoff/link?code=BCDF-GHJK`, expiresIn: 600, interval: 5,
                },
            };
            const environment: QaapCloudLinkEnvironment = {
                env,
                safeStorage,
                tokenFilePath,
                hostName: () => 'Juans-MacBook.local',
                openExternal: async url => {
                    cloud.opened.push(url);
                },
                now: () => now,
                fetch: async (input, init) => {
                    const url = new URL(input);
                    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
                    cloud.calls.push(`${init?.method} ${url.pathname}${auth ? ` ${auth}` : ''}${init?.body ? ` ${init.body}` : ''}`);
                    if (url.pathname.endsWith('/link/start')) {
                        return json(200, cloud.startBody);
                    }
                    if (url.pathname.endsWith('/link/token')) {
                        const answer = cloud.tokenAnswers.shift() ?? { status: 400, body: { error: 'authorization_pending' } };
                        return json(answer.status, answer.body);
                    }
                    if (url.pathname.endsWith('/whoami')) {
                        return cloud.whoamiStatus === 200 ? json(200, { login: 'alice', deviceName: 'Juans-MacBook', deviceId: 'id-1' }) : json(cloud.whoamiStatus, {});
                    }
                    if (url.pathname.endsWith('/handoff/link') && init?.method === 'DELETE') {
                        if (cloud.revokeFails) {
                            throw new Error('offline');
                        }
                        return new Response(undefined, { status: 204 });
                    }
                    return json(404, {});
                },
            };
            service = new QaapCloudLinkMainService();
            Object.assign(service, { environment });
        });

        it('reports disabled while QAAP_CLOUD_HANDOFF is off, and refuses to start', async () => {
            env.QAAP_CLOUD_HANDOFF = '';
            expect(await service.getStatus()).to.deep.equal({ enabled: false, storageAvailable: true, cloudUrl: CLOUD });
            let error: unknown;
            await service.startLink().catch(caught => error = caught);
            expect(error).to.be.instanceOf(Error);
            expect(cloud.calls).to.deep.equal([]);
        });

        it('links: start opens the page, polls at the interval, stores the token, then whoami confirms it', async () => {
            expect(await service.getStatus()).to.deep.equal({ enabled: true, storageAvailable: true, cloudUrl: CLOUD });
            const pending = await service.startLink();
            expect(pending).to.deep.equal({
                userCode: 'BCDF-GHJK', verificationUri: `${CLOUD}/qaap/handoff/link`,
                verificationUriComplete: `${CLOUD}/qaap/handoff/link?code=BCDF-GHJK`, expiresIn: 600, interval: 5,
            });
            expect(pending).to.not.have.property('deviceCode');
            expect(cloud.opened).to.deep.equal([`${CLOUD}/qaap/handoff/link?code=BCDF-GHJK`]);
            expect(cloud.calls[0]).to.equal('POST /qaap/api/handoff/link/start {"deviceName":"Juans-MacBook"}');

            // Too early: answered locally, the cloud is not asked.
            expect(await service.pollLink()).to.deep.equal({ state: 'pending', interval: 5 });
            expect(cloud.calls).to.have.length(1);

            now += 5000;
            expect(await service.pollLink()).to.deep.equal({ state: 'pending', interval: 5 });
            now += 5000;
            cloud.tokenAnswers.push({ status: 400, body: { error: 'slow_down' } });
            expect(await service.pollLink()).to.deep.equal({ state: 'pending', interval: 10 });
            now += 10_000;
            cloud.tokenAnswers.push({ status: 200, body: { accessToken: 'qaap_lnk_abc', tokenType: 'Bearer', login: 'alice', deviceName: 'Juans-MacBook' } });
            expect(await service.pollLink()).to.deep.equal({ state: 'linked', account: { login: 'alice', deviceName: 'Juans-MacBook' } });
            expect(fs.readFileSync(tokenFilePath).toString('latin1')).to.not.contain('qaap_lnk_abc');

            expect(await service.getStatus()).to.deep.equal({
                enabled: true, storageAvailable: true, cloudUrl: CLOUD, linked: { login: 'alice', deviceName: 'Juans-MacBook' },
            });
            expect(cloud.calls[cloud.calls.length - 1]).to.equal('GET /qaap/api/handoff/whoami Bearer qaap_lnk_abc');
        });

        it('maps expired and denied codes, and expires a code locally after expiresIn', async () => {
            await service.startLink();
            now += 5000;
            cloud.tokenAnswers.push({ status: 400, body: { error: 'access_denied' } });
            expect(await service.pollLink()).to.deep.equal({ state: 'denied' });
            expect(await service.pollLink()).to.deep.equal({ state: 'expired' });

            await service.startLink();
            now += 5000;
            cloud.tokenAnswers.push({ status: 400, body: { error: 'expired_token' } });
            expect(await service.pollLink()).to.deep.equal({ state: 'expired' });

            await service.startLink();
            now += 600_000;
            expect(await service.pollLink()).to.deep.equal({ state: 'expired' });
        });

        it('refuses to start, and so never stores, when safeStorage is unavailable', async () => {
            safeStorage.available = false;
            expect((await service.getStatus()).storageAvailable).to.equal(false);
            let error: unknown;
            await service.startLink().catch(caught => error = caught);
            expect((error as Error).message).to.equal('storage-unavailable');
            expect(cloud.calls).to.deep.equal([]);
        });

        it('revokes the fresh token when safeStorage disappears before it can be stored', async () => {
            await service.startLink();
            safeStorage.available = false;
            now += 5000;
            cloud.tokenAnswers.push({ status: 200, body: { accessToken: 'qaap_lnk_abc', tokenType: 'Bearer', login: 'alice', deviceName: 'X' } });
            expect(await service.pollLink()).to.deep.equal({ state: 'storage-unavailable' });
            expect(cloud.calls[cloud.calls.length - 1]).to.equal('DELETE /qaap/api/handoff/link Bearer qaap_lnk_abc');
            expect(fs.existsSync(tokenFilePath)).to.equal(false);
        });

        it('refuses a verification page on another site', async () => {
            cloud.startBody = { ...cloud.startBody, verificationUriComplete: 'https://evil.test/phish' };
            let error: unknown;
            await service.startLink().catch(caught => error = caught);
            expect(error).to.be.instanceOf(Error);
            expect(cloud.opened).to.deep.equal([]);
        });

        it('unlinks: clears locally and revokes on the cloud, or reports that the cloud could not be reached', async () => {
            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: CLOUD, linkedAt: 1 });
            expect(await service.unlink()).to.deep.equal({ revokedRemotely: true });
            expect(cloud.calls).to.deep.equal(['DELETE /qaap/api/handoff/link Bearer qaap_lnk_abc']);
            expect(fs.existsSync(tokenFilePath)).to.equal(false);

            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_def', login: 'alice', deviceName: 'X', cloudUrl: CLOUD, linkedAt: 1 });
            cloud.revokeFails = true;
            expect(await service.unlink()).to.deep.equal({ revokedRemotely: false });
            expect(fs.existsSync(tokenFilePath)).to.equal(false);
        });

        it('drops a link the cloud revoked, and keeps one while offline', async () => {
            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: CLOUD, linkedAt: 1 });
            cloud.whoamiStatus = 401;
            expect(await service.getStatus()).to.deep.equal({ enabled: true, storageAvailable: true, cloudUrl: CLOUD, revokedRemotely: true });
            expect(fs.existsSync(tokenFilePath)).to.equal(false);

            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: CLOUD, linkedAt: 1 });
            cloud.whoamiStatus = 503;
            const offline = await service.getStatus();
            expect(offline.linked).to.deep.equal({ login: 'alice', deviceName: 'X' });
            // The cached link is kept, but the status says the check itself failed.
            expect(offline.reachable).to.equal(false);
            cloud.whoamiStatus = 200;
            expect((await service.getStatus()).reachable).to.equal(undefined);
        });

        it('answers unknown, without touching the file or the cloud, while the token cannot be read', async () => {
            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: CLOUD, linkedAt: 1 });
            safeStorage.decryptString = (): string => {
                throw new Error('keychain denied');
            };
            expect(service.linkStatus()).to.deep.equal({ linked: false, unknown: true });
            expect(service.isLinked()).to.equal(false);
            // The settings view reads the same vault; it shows "not linked" for now, and the file is kept for the next answer.
            expect((await service.getStatus()).linked).to.equal(undefined);
            expect(fs.existsSync(tokenFilePath)).to.equal(true);
            expect(cloud.calls).to.deep.equal([]);
            safeStorage.decryptString = (encrypted: Buffer): string => Buffer.from(encrypted.map(byte => byte ^ 0x5a)).toString('utf8');
            expect(service.linkStatus()).to.deep.equal({ linked: true });
            expect(fs.existsSync(tokenFilePath)).to.equal(true);
        });

        it('reports a link it cannot read as unreadable (macOS keychain), not as not linked, and never asks the cloud', async () => {
            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: CLOUD, linkedAt: 1 });
            safeStorage.decryptString = (): string => {
                throw new Error('keychain access not granted');
            };
            const current = (service as unknown as { environment: QaapCloudLinkEnvironment }).environment;
            Object.assign(service, { environment: { ...current, platform: 'darwin' } });
            expect(await service.getStatus()).to.deep.equal({
                enabled: true, storageAvailable: true, cloudUrl: CLOUD, unreadable: 'macos-keychain',
            });
            expect(cloud.calls).to.deep.equal([]);
            expect(fs.existsSync(tokenFilePath)).to.equal(true);
        });

        it('reports an unreadable link with the other reason off macOS, and keeps the file', async () => {
            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: CLOUD, linkedAt: 1 });
            safeStorage.available = false;
            const current = (service as unknown as { environment: QaapCloudLinkEnvironment }).environment;
            Object.assign(service, { environment: { ...current, platform: 'linux' } });
            expect(await service.getStatus()).to.deep.equal({
                enabled: true, storageAvailable: false, cloudUrl: CLOUD, unreadable: 'other',
            });
            expect(fs.existsSync(tokenFilePath)).to.equal(true);
        });

        it('unlinks an unreadable link locally, and does not claim the cloud revoked it', async () => {
            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: CLOUD, linkedAt: 1 });
            safeStorage.decryptString = (): string => {
                throw new Error('keychain access not granted');
            };
            expect(await service.unlink()).to.deep.equal({ revokedRemotely: false });
            expect(fs.existsSync(tokenFilePath)).to.equal(false);
            expect(cloud.calls).to.deep.equal([]);
        });

        it('answers a definite not linked for a missing file or a token of another cloud', () => {
            expect(service.linkStatus()).to.deep.equal({ linked: false });
            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: 'https://other.test', linkedAt: 1 });
            expect(service.linkStatus()).to.deep.equal({ linked: false });
        });

        it('never sends a token to another cloud than the one it was issued by', async () => {
            new QaapCloudLinkTokenVault(safeStorage, tokenFilePath).store({ token: 'qaap_lnk_abc', login: 'alice', deviceName: 'X', cloudUrl: 'https://other.test', linkedAt: 1 });
            expect((await service.getStatus()).linked).to.equal(undefined);
            expect(await service.unlink()).to.deep.equal({ revokedRemotely: false });
            expect(cloud.calls).to.deep.equal([]);
        });
    });
});
