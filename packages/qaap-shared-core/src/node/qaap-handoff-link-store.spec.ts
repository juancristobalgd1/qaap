// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Request } from '@theia/core/shared/express';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN, QAAP_HANDOFF_MAX_PENDING_LINKS } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QaapApiTokenStore } from './qaap-api-token-store';
import { QaapGithubAuthGuard } from './qaap-github-auth-guard';
import { QaapGithubSessionStore } from './qaap-github-session-store';
import { QaapHandoffLinkStore } from './qaap-handoff-link-store';

const T0 = 1_800_000_000_000;

describe('QaapHandoffLinkStore (desktop link device flow)', function (): void {
    // Each test opens a fresh SQLite store (WAL, synchronous=FULL); the first fsyncs on a Windows runner can pass 2 s.
    this.timeout(10_000);
    const storeEnvKeys = ['QAAP_AUTH_STORE_PATH', 'QAAP_SQLITE_STORE_PATH'] as const;
    const savedStoreEnv: Partial<Record<typeof storeEnvKeys[number], string>> = {};
    let authStoreDir: string;
    let store: QaapHandoffLinkStore;

    before(() => {
        for (const key of storeEnvKeys) {
            savedStoreEnv[key] = process.env[key];
        }
    });
    beforeEach(() => {
        authStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-handoff-links-'));
        process.env.QAAP_AUTH_STORE_PATH = path.join(authStoreDir, 'sessions.json');
        delete process.env.QAAP_SQLITE_STORE_PATH;
        store = new QaapHandoffLinkStore();
    });
    afterEach(() => {
        QaapSqliteConnectionRegistry.shared.closeUnder(authStoreDir);
        fs.rmSync(authStoreDir, { recursive: true, force: true });
    });
    after(() => {
        for (const key of storeEnvKeys) {
            if (savedStoreEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedStoreEnv[key];
            }
        }
    });

    const databaseText = (): string => fs.readdirSync(authStoreDir)
        .map(file => fs.readFileSync(path.join(authStoreDir, file)).toString('latin1'))
        .join('');

    const begin = (deviceName: unknown, now = T0, startedFrom?: string): NonNullable<ReturnType<QaapHandoffLinkStore['start']>> => {
        const started = store.start(deviceName, now, startedFrom);
        expect(started, 'pending cap reached').to.not.equal(undefined);
        return started!;
    };

    /** Approves a fresh link for `login` and returns the issued token. */
    const link = (login: string, deviceName = 'Laptop', now = T0): string => {
        const started = begin(deviceName, now);
        expect(store.approve(started.userCode, login, now + 1000)).to.equal('ok');
        const outcome = store.poll(started.deviceCode, now + 2000);
        expect(outcome.kind).to.equal('token');
        return outcome.kind === 'token' ? outcome.token : '';
    };

    it('issues a 32-byte device code and an unambiguous XXXX-XXXX user code, storing neither the code nor the token', () => {
        const started = begin('  My\u0007 Mac\n ', T0);
        expect(Buffer.from(started.deviceCode, 'base64url')).to.have.length(32);
        expect(started.userCode).to.match(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
        expect(started).to.include({ expiresIn: 600, interval: 5 });
        expect(store.findPending(started.userCode.toLowerCase().replace('-', ''), T0)?.deviceName).to.equal('My Mac');

        store.approve(started.userCode, 'alice', T0 + 1000);
        const outcome = store.poll(started.deviceCode, T0 + 2000);
        expect(outcome.kind).to.equal('token');
        const token = outcome.kind === 'token' ? outcome.token : '';
        expect(token).to.match(/^qaap_lnk_/);
        expect(Buffer.from(token.slice('qaap_lnk_'.length), 'base64url')).to.have.length(32);
        const text = databaseText();
        expect(text).to.not.contain(started.deviceCode);
        expect(text).to.not.contain(token);
    });

    it('answers authorization_pending, then slow_down when polled faster than the interval, which grows by 5 s', () => {
        const started = begin('Laptop', T0);
        expect(store.poll(started.deviceCode, T0)).to.deep.equal({ kind: 'error', error: 'authorization_pending' });
        expect(store.poll(started.deviceCode, T0 + 4000)).to.deep.equal({ kind: 'error', error: 'slow_down' });
        // The interval is now 10 s from the last poll: 9 s later is still too fast.
        expect(store.poll(started.deviceCode, T0 + 13_000)).to.deep.equal({ kind: 'error', error: 'slow_down' });
        expect(store.poll(started.deviceCode, T0 + 13_000 + 15_000)).to.deep.equal({ kind: 'error', error: 'authorization_pending' });
    });

    it('issues the token exactly once: the device code is consumed', () => {
        const started = begin('Laptop', T0);
        store.approve(started.userCode, 'alice', T0 + 1000);
        const first = store.poll(started.deviceCode, T0 + 2000);
        expect(first.kind).to.equal('token');
        expect(first.kind === 'token' && first.record).to.include({ login: 'alice', deviceName: 'Laptop', scope: 'handoff' });
        expect(store.poll(started.deviceCode, T0 + 60_000)).to.deep.equal({ kind: 'error', error: 'expired_token' });
        expect(store.findPending(started.userCode, T0 + 60_000)).to.equal(undefined);
    });

    it('expires a pending code after 10 minutes, for polling and for approval', () => {
        const started = begin('Laptop', T0);
        const late = T0 + 600_000;
        expect(store.approve(started.userCode, 'alice', late)).to.equal('not-found');
        expect(store.poll(started.deviceCode, late)).to.deep.equal({ kind: 'error', error: 'expired_token' });
        expect(store.poll('not-a-code', T0)).to.deep.equal({ kind: 'error', error: 'expired_token' });
        expect(store.poll(undefined, T0)).to.deep.equal({ kind: 'error', error: 'expired_token' });
    });

    it('denies: access_denied once, then the code is gone; a decided code cannot be decided again', () => {
        const started = begin('Laptop', T0);
        expect(store.deny(started.userCode, 'alice', T0 + 1000)).to.equal('ok');
        expect(store.approve(started.userCode, 'mallory', T0 + 1500)).to.equal('already-decided');
        expect(store.poll(started.deviceCode, T0 + 2000)).to.deep.equal({ kind: 'error', error: 'access_denied' });
        expect(store.poll(started.deviceCode, T0 + 10_000)).to.deep.equal({ kind: 'error', error: 'expired_token' });

        const other = begin('Laptop', T0);
        expect(store.approve(other.userCode, 'alice', T0 + 1000)).to.equal('ok');
        expect(store.deny(other.userCode, 'alice', T0 + 1000)).to.equal('already-decided');
        expect(store.approve('BBBB-BBBB', 'alice', T0)).to.equal('not-found');
        expect(store.approve('not a code', 'alice', T0)).to.equal('not-found');
    });

    it('caps active links per login and refuses approval beyond it', () => {
        for (let index = 0; index < QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN; index++) {
            link('alice', `Device ${index}`);
        }
        expect(store.countActive('ALICE')).to.equal(QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN);
        const extra = begin('One too many', T0);
        expect(store.approve(extra.userCode, 'alice', T0 + 1000)).to.equal('device-limit');
        // Another user is not affected.
        expect(store.approve(extra.userCode, 'bob', T0 + 1000)).to.equal('ok');
    });

    it('re-checks the cap when the token is issued (links approved in parallel)', () => {
        const pending = Array.from({ length: QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN + 1 }, (_, index) => begin(`Device ${index}`, T0));
        for (const started of pending) {
            expect(store.approve(started.userCode, 'alice', T0 + 1000)).to.equal('ok');
        }
        const outcomes = pending.map(started => store.poll(started.deviceCode, T0 + 2000));
        expect(outcomes.filter(outcome => outcome.kind === 'token')).to.have.length(QAAP_HANDOFF_MAX_DEVICES_PER_LOGIN);
        expect(outcomes[outcomes.length - 1]).to.deep.equal({ kind: 'error', error: 'access_denied' });
    });

    it('resolves, lists without secrets, tracks last use and revokes', () => {
        const token = link('alice', 'Laptop');
        const resolved = store.resolveToken(token, T0 + 5000);
        expect(resolved).to.include({ login: 'alice', deviceName: 'Laptop', lastUsedAt: T0 + 5000 });
        expect(store.resolveToken('qaap_pat_whatever')).to.equal(undefined);
        expect(store.resolveToken(`${token}x`)).to.equal(undefined);

        const [device] = store.list('alice', T0 + 6000);
        expect(device).to.deep.equal({ id: resolved!.id, deviceName: 'Laptop', createdAt: T0 + 2000, lastUsedAt: T0 + 5000, scope: 'handoff', online: false });
        expect(JSON.stringify(store.list('alice'))).to.not.contain('qaap_lnk_');
        expect(store.list('bob')).to.deep.equal([]);

        expect(store.revoke('bob', device.id)).to.equal(false);
        expect(store.revoke('alice', device.id)).to.equal(true);
        expect(store.resolveToken(token)).to.equal(undefined);
        expect(store.revoke('alice', device.id)).to.equal(false);
    });

    it('tracks presence: a device is online for 60 s after its last long poll, only for its own login', () => {
        const token = link('alice', 'Laptop');
        const other = link('alice', 'Desk');
        const bobToken = link('bob', 'Bob laptop');
        const laptop = store.resolveToken(token)!;
        const desk = store.resolveToken(other)!;
        const bob = store.resolveToken(bobToken)!;
        expect(store.list('alice', T0 + 10_000).every(device => !device.online && device.lastSeenAt === undefined)).to.equal(true);
        expect(store.touchSeen('alice', laptop.id, T0 + 10_000)?.lastSeenAt).to.equal(T0 + 10_000);
        // Someone else's device id is not found: a login can only touch (and read) its own devices.
        expect(store.touchSeen('alice', bob.id, T0 + 10_000)).to.equal(undefined);
        expect(store.touchSeen('bob', laptop.id, T0 + 10_000)).to.equal(undefined);
        const byName = (now: number): Record<string, boolean> => Object.fromEntries(store.list('alice', now).map(device => [device.deviceName, device.online]));
        expect(byName(T0 + 10_000)).to.deep.equal({ Laptop: true, Desk: false });
        expect(byName(T0 + 69_999)).to.deep.equal({ Laptop: true, Desk: false });
        expect(byName(T0 + 70_000)).to.deep.equal({ Laptop: false, Desk: false });
        expect(store.findOnlineDevice('alice', laptop.id, T0 + 30_000)?.deviceName).to.equal('Laptop');
        expect(store.findOnlineDevice('alice', desk.id, T0 + 30_000)).to.equal(undefined);
        expect(store.findOnlineDevice('bob', laptop.id, T0 + 30_000)).to.equal(undefined);
        // A later token lookup (last-use refresh) never erases the presence.
        store.resolveToken(token, T0 + 80_000);
        expect(store.list('alice', T0 + 80_000).find(device => device.id === laptop.id)?.lastSeenAt).to.equal(T0 + 10_000);
    });

    it('lets the device revoke its own link with the token', () => {
        const token = link('alice');
        expect(store.revokeToken(token)?.login).to.equal('alice');
        expect(store.resolveToken(token)).to.equal(undefined);
        expect(store.revokeToken(token)).to.equal(undefined);
    });

    it('keeps the start address and finds pending links by code', () => {
        const started = begin('Laptop', T0, '198.51.100.4');
        expect(store.findPending(started.userCode, T0)).to.include({ startedFrom: '198.51.100.4', createdAt: T0, status: 'pending' });
        expect(store.findPending('BBBB-BBBB', T0)).to.equal(undefined);
    });

    it('caps live pending codes; expired ones free their slot', () => {
        // The production cap (QAAP_HANDOFF_MAX_PENDING_LINKS) is large: writing that many rows with synchronous=FULL
        // takes over 10 s on Windows CI, so the same rule is checked on a store with a small cap.
        expect(QAAP_HANDOFF_MAX_PENDING_LINKS).to.be.greaterThan(100);
        class SmallCapHandoffLinkStore extends QaapHandoffLinkStore {
            protected override readonly maxPendingLinks = 25;
        }
        const capped = new SmallCapHandoffLinkStore();
        for (let index = 0; index < 25; index++) {
            expect(capped.start(`Device ${index}`, T0), `slot ${index}`).to.not.equal(undefined);
        }
        expect(capped.start('one too many', T0 + 1000)).to.equal(undefined);
        // After expiry the sweep frees every slot.
        expect(capped.start('later', T0 + 600_000)).to.not.equal(undefined);
    });

    it('stops resolving a link token whose login left the beta allowlist, and resolves it again when re-admitted', () => {
        const token = link('alice');
        const saved = process.env.QAAP_BETA_ALLOWED_LOGINS;
        try {
            process.env.QAAP_BETA_ALLOWED_LOGINS = 'bob';
            expect(store.resolveToken(token)).to.equal(undefined);
            process.env.QAAP_BETA_ALLOWED_LOGINS = 'bob,alice';
            expect(store.resolveToken(token)?.login).to.equal('alice');
        } finally {
            if (saved === undefined) {
                delete process.env.QAAP_BETA_ALLOWED_LOGINS;
            } else {
                process.env.QAAP_BETA_ALLOWED_LOGINS = saved;
            }
        }
    });

    it('revokes every link of a login at once, and only that login', () => {
        const first = link('alice', 'One');
        const second = link('Alice', 'Two');
        const bobs = link('bob', 'Bob');
        expect(store.list('alice')).to.have.length(2);
        expect(store.revokeAllForLogin('ALICE')).to.equal(2);
        expect(store.resolveToken(first)).to.equal(undefined);
        expect(store.resolveToken(second)).to.equal(undefined);
        expect(store.resolveToken(bobs)?.login).to.equal('bob');
        expect(store.countActive('alice')).to.equal(0);
        expect(store.revokeAllForLogin('alice')).to.equal(0);
    });

    describe('auth scope of link tokens', () => {
        let guard: QaapGithubAuthGuard;
        let sessions: QaapGithubSessionStore;
        let apiTokens: QaapApiTokenStore;

        beforeEach(() => {
            sessions = new QaapGithubSessionStore();
            apiTokens = new QaapApiTokenStore();
            guard = new QaapGithubAuthGuard();
            Object.assign(guard, { sessions, apiTokens, handoffLinks: store });
        });

        const request = (token: string, url: string, method = 'GET', extra: Record<string, string> = {}): Request =>
            ({ headers: { authorization: `Bearer ${token}`, ...extra }, url, originalUrl: url, method } as unknown as Request);

        it('accepts a link token on whoami and on the device unlink route only', () => {
            const token = link('alice', 'Laptop');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/whoami'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/whoami?x=1'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/link', 'DELETE'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/whoami', 'POST'))).to.equal(undefined);
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/devices'))).to.equal(undefined);
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/whoami', 'GET', { upgrade: 'websocket' }))).to.equal(undefined);
        });

        it('accepts a link token on the mirror and activate routes, and nowhere near them', () => {
            const token = link('alice', 'Laptop');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/mirror', 'POST'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/conv-1/activate', 'POST'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/mirror', 'GET'))).to.equal(undefined);
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/conv-1/activate', 'GET'))).to.equal(undefined);
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/conv-1/activate/extra', 'POST'))).to.equal(undefined);
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/mirror/extra', 'POST'))).to.equal(undefined);
        });

        it('accepts a link token on the device long poll, pull and device-ack routes, and never on send-to-device', () => {
            const token = link('alice', 'Laptop');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/device-requests?wait=25'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/conv-1/pull', 'POST'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/conv-1/device-ack', 'POST'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/conv-1/device-claim', 'POST'))?.login).to.equal('alice');
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/conv-1/device-claim', 'GET'))).to.equal(undefined);
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/device-requests', 'POST'))).to.equal(undefined);
            // Sending a conversation to a device is the owner's browser's act, never a desktop's.
            expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/conversations/conv-1/send-to-device', 'POST'))).to.equal(undefined);
        });

        it('never authenticates a link token anywhere else in the API', () => {
            const token = link('alice', 'Laptop');
            for (const [url, method] of [
                ['/qaap/api/agent-tasks', 'GET'],
                ['/qaap/api/agent-tasks', 'POST'],
                ['/qaap/api/github/repositories', 'GET'],
                ['/qaap/api/handoff/whoami', 'GET'],
                ['/qaap/api/auth/session', 'GET'],
            ]) {
                expect(guard.authenticate(request(token, url, method)).kind, `${method} ${url}`).to.equal('unauthorized');
                if (!url.startsWith('/qaap/api/handoff/')) {
                    expect(guard.resolveHandoffLinkToken(request(token, url, method)), `${method} ${url}`).to.equal(undefined);
                }
            }
        });

        it('does not accept a personal API token on handoff routes', () => {
            const sessionId = sessions.createSession({ accessToken: 'gh-alice', user: { provider: 'github', login: 'alice', name: 'Alice' } });
            const pat = apiTokens.create('alice', sessionId, 'ci')!.token;
            expect(guard.resolveHandoffLinkToken(request(pat, '/qaap/api/handoff/whoami'))).to.equal(undefined);
            expect(guard.authenticate(request(pat, '/qaap/api/handoff/whoami')).kind).to.equal('unauthorized');
        });

        it('ignores link tokens in a tenant backend', () => {
            const token = link('alice', 'Laptop');
            const saved = process.env.QAAP_TENANT_BACKEND_MODE;
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            try {
                expect(guard.resolveHandoffLinkToken(request(token, '/qaap/api/handoff/whoami'))).to.equal(undefined);
            } finally {
                if (saved === undefined) {
                    delete process.env.QAAP_TENANT_BACKEND_MODE;
                } else {
                    process.env.QAAP_TENANT_BACKEND_MODE = saved;
                }
            }
        });
    });
});
