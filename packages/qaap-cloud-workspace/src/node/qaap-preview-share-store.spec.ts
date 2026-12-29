// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { isPreviewShareExpired, type QaapPreviewShareEntry, QaapPreviewShareStore } from './qaap-preview-share-store';

describe('isPreviewShareExpired (H2)', () => {
    const TTL = 24 * 60 * 60_000;
    const base = { token: 't', port: 5173 } as const;

    function entry(partial: Partial<QaapPreviewShareEntry>): QaapPreviewShareEntry {
        return { ...base, createdAt: new Date(0).toISOString(), ...partial };
    }

    it('is not expired before expiresAt', () => {
        const e = entry({ createdAt: new Date(1_000).toISOString(), expiresAt: new Date(10_000).toISOString() });
        expect(isPreviewShareExpired(e, 5_000, TTL)).to.equal(false);
    });

    it('is expired at/after expiresAt', () => {
        const e = entry({ expiresAt: new Date(10_000).toISOString() });
        expect(isPreviewShareExpired(e, 10_000, TTL)).to.equal(true);
        expect(isPreviewShareExpired(e, 10_001, TTL)).to.equal(true);
    });

    it('treats a legacy entry (no expiresAt) as createdAt + TTL', () => {
        const e = entry({ createdAt: new Date(0).toISOString() }); // expires at TTL
        expect(isPreviewShareExpired(e, TTL - 1, TTL)).to.equal(false);
        expect(isPreviewShareExpired(e, TTL, TTL)).to.equal(true);
    });

    it('does not treat an unparseable date as expired (fails open on parse, closed via other checks)', () => {
        const e = entry({ createdAt: 'not-a-date', expiresAt: 'also-bad' });
        expect(isPreviewShareExpired(e, Date.now(), TTL)).to.equal(false);
    });
});

describe('QaapPreviewShareStore', () => {
    let originalTtl: string | undefined;
    let directory: string;
    let legacyPath: string;
    let db: QaapSqliteStore;
    let shares: QaapPreviewShareStore;
    const live = {
        token: 'live-token', port: 5173, ownerLogin: 'alice', repoKey: 'alice/app',
        createdAt: new Date(0).toISOString(), expiresAt: '2100-01-01T00:00:00.000Z',
    };
    const expired = { ...live, token: 'expired-token', expiresAt: new Date(1).toISOString() };

    beforeEach(() => {
        originalTtl = process.env.QAAP_PREVIEW_SHARE_TTL_HOURS;
        process.env.QAAP_PREVIEW_SHARE_TTL_HOURS = '1';
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-preview-shares-'));
        legacyPath = path.join(directory, 'preview-shares.json');
        db = new QaapSqliteStore({ databasePath: path.join(directory, 'shares.sqlite'), namespace: 'preview-shares', legacyPath });
        shares = new QaapPreviewShareStore();
        Object.assign(shares, { sqliteStore: db });
    });

    afterEach(() => {
        if (originalTtl === undefined) {
            delete process.env.QAAP_PREVIEW_SHARE_TTL_HOURS;
        } else {
            process.env.QAAP_PREVIEW_SHARE_TTL_HOURS = originalTtl;
        }
        db.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('isolates unreadable rows and observes deletion on the next read', async () => {
        db.set(live.token, live);
        // A namespace scan would try to parse this unrelated row and hide the live share.
        db.applyRawBatch([['corrupt', '{']], []);
        expect(await shares.resolve(live.token)).to.deep.equal(live);
        expect(await shares.resolve('missing')).to.equal(undefined);
        expect(await shares.resolve('corrupt')).to.equal(undefined);
        db.delete(live.token);
        expect(await shares.resolve(live.token)).to.equal(undefined);
    });

    it('migrates on first resolution, applies the legacy TTL and never reimports a revoked share', async () => {
        const old = { token: 'legacy-token', port: 5174, createdAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString() };
        fs.writeFileSync(legacyPath, JSON.stringify({ [live.token]: live, [old.token]: old }));
        expect(await shares.resolve(live.token)).to.deep.equal(live);
        expect(await shares.resolve(old.token)).to.equal(undefined);
        expect(db.get(old.token)).to.equal(undefined);
        expect(await shares.revoke(live.token, 'bob')).to.equal(false);
        expect(await shares.resolve(live.token)).to.deep.equal(live);
        expect(await shares.revoke(live.token, 'alice')).to.equal(true);
        expect(await shares.resolve(live.token)).to.equal(undefined);
    });

    it('does not restore a concurrently revoked share when cleaning up an expired token', async () => {
        const other = { ...live, token: 'other-token', ownerLogin: 'bob', repoKey: 'bob/app' };
        db.set(other.token, other);
        db.set(live.token, live);
        db.set(expired.token, expired);
        const results = await Promise.all([shares.revoke(live.token, 'alice'), shares.resolve(expired.token)]);
        expect(results).to.deep.equal([true, undefined]);
        expect(db.get(live.token)).to.equal(undefined);
        expect(db.get(expired.token)).to.equal(undefined);
        expect(db.get(other.token)).to.deep.equal(other);
    });

    it('prunes expired shares on creation without restoring a concurrent revocation', async () => {
        db.set(live.token, live);
        db.set(expired.token, expired);
        const [revoked, created] = await Promise.all([
            shares.revoke(live.token, 'alice'),
            shares.create(5174, 'bob/app', 'https://example.test', 'bob'),
        ]);
        expect(revoked).to.equal(true);
        expect(db.get(live.token)).to.equal(undefined);
        expect(db.get(expired.token)).to.equal(undefined);
        expect(await shares.resolve(created.token)).to.include({ port: 5174, ownerLogin: 'bob' });
    });

    it('ignores malformed legacy JSON and propagates cleanup failures', async () => {
        fs.writeFileSync(legacyPath, '{');
        db.set(live.token, live);
        db.set(expired.token, expired);
        expect(await shares.resolve(live.token)).to.deep.equal(live);
        db.withTransaction(database => database.exec('PRAGMA query_only = ON'));
        await rejects(shares.resolve(expired.token), /readonly/i);
    });
});
