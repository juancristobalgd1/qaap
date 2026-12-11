// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { utils } from 'ssh2';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteSshTestServer } from './test/qaap-remote-ssh-test-server';

/** `ssh-keygen` is on every Mac and Linux CI image; where it is missing the cross-check is skipped, not faked. */
const sshKeygenAvailable = (): boolean => {
    try {
        execFileSync('ssh-keygen', ['-lf', '/dev/null'], { stdio: 'ignore' });
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
};

describe('QaapRemoteHostKeyPolicy', () => {
    const policy = new QaapRemoteHostKeyPolicy();
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-hostkey-'));
    });
    afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    /** A host key blob of the given type, as `ssh2` hands it to `hostVerifier`. */
    const hostKey = (type: 'ed25519' | 'ecdsa' | 'rsa'): { blob: Buffer; publicLine: string } => {
        const pair = type === 'ecdsa'
            ? utils.generateKeyPairSync('ecdsa', { bits: 256 })
            : type === 'rsa' ? utils.generateKeyPairSync('rsa', { bits: 2048 }) : QaapRemoteSshTestServer.generateHostKey();
        const parsed = utils.parseKey(pair.private);
        if (parsed instanceof Error) {
            throw parsed;
        }
        return { blob: parsed.getPublicSSH(), publicLine: pair.public };
    };

    describe('fingerprint', () => {
        it('is the SHA-256 digest of the blob, base64 without padding', () => {
            // SHA-256 of the empty string is e3b0c442…b855, which is 47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU in base64.
            expect(policy.fingerprint(Buffer.alloc(0))).to.equal('SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU');
            expect(policy.fingerprint(Buffer.from('abc'))).to.equal('SHA256:ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0');
        });

        it('is the same as `ssh-keygen -lf` for ed25519, ECDSA and RSA keys', function (): void {
            // Three ssh-keygen spawns plus key generation: Windows CI runners need more than the 2 s default.
            this.timeout(20000);
            if (!sshKeygenAvailable()) {
                this.skip();
            }
            for (const type of ['ed25519', 'ecdsa', 'rsa'] as const) {
                const { blob, publicLine } = hostKey(type);
                const file = path.join(tmpDir, `${type}.pub`);
                fs.writeFileSync(file, `${publicLine}\n`);
                const printed = execFileSync('ssh-keygen', ['-lf', file, '-E', 'sha256'], { encoding: 'utf8' });
                const expected = /(SHA256:[A-Za-z0-9+/]+)/.exec(printed)?.[1];
                expect(expected, `ssh-keygen output for ${type}: ${printed}`).to.be.a('string');
                expect(policy.fingerprint(blob), type).to.equal(expected);
            }
        });

        it('is the same as `ssh-keygen -lf` for a known_hosts-style key line', function (): void {
            this.timeout(20000);
            if (!sshKeygenAvailable()) {
                this.skip();
            }
            const { blob, publicLine } = hostKey('ed25519');
            const file = path.join(tmpDir, 'known_hosts');
            fs.writeFileSync(file, `203.0.113.7 ${publicLine}\n`);
            const printed = execFileSync('ssh-keygen', ['-lf', file], { encoding: 'utf8' });
            expect(printed).to.contain(policy.fingerprint(blob));
        });
    });

    describe('keyType', () => {
        it('reads the type named at the start of the blob', () => {
            expect(policy.keyType(hostKey('ed25519').blob)).to.equal('ssh-ed25519');
            expect(policy.keyType(hostKey('ecdsa').blob)).to.equal('ecdsa-sha2-nistp256');
            expect(policy.keyType(hostKey('rsa').blob)).to.equal('ssh-rsa');
        });

        it('refuses blobs that are not SSH public keys', () => {
            expect(policy.keyType(Buffer.alloc(0))).to.equal(undefined);
            expect(policy.keyType(Buffer.from('nope'))).to.equal(undefined);
            expect(policy.keyType(Buffer.from([0, 0, 0, 200, 1, 2, 3, 4, 5]))).to.equal(undefined);
            expect(policy.keyType(Buffer.from([0, 0, 0, 3, 0x41, 0x20, 0x42]))).to.equal(undefined);
            expect(policy.keyType(Buffer.from([0, 0, 0, 0, 1, 2, 3]))).to.equal(undefined);
            expect(policy.describe(Buffer.from('nope'))).to.equal(undefined);
        });
    });

    describe('decide (trust on first use)', () => {
        it('asks for confirmation when nothing is confirmed yet, and shows what was presented', () => {
            const { blob } = hostKey('ed25519');
            const decision = policy.decide(undefined, blob);
            expect(decision).to.deep.equal({ kind: 'confirm', presented: { algorithm: 'ssh-ed25519', fingerprint: policy.fingerprint(blob) } });
        });

        it('accepts exactly the confirmed key', () => {
            const { blob } = hostKey('ed25519');
            const confirmed = { algorithm: 'ssh-ed25519', fingerprint: policy.fingerprint(blob) };
            expect(policy.decide(confirmed, blob).kind).to.equal('accept');
        });

        it('rejects a different key of the same type as changed, naming both', () => {
            const first = hostKey('ed25519').blob;
            const second = hostKey('ed25519').blob;
            const confirmed = { algorithm: 'ssh-ed25519', fingerprint: policy.fingerprint(first) };
            const decision = policy.decide(confirmed, second);
            expect(decision.kind).to.equal('reject');
            if (decision.kind === 'reject') {
                expect(decision.reason).to.equal('changed');
                expect(decision.expected).to.deep.equal(confirmed);
                expect(decision.presented?.fingerprint).to.equal(policy.fingerprint(second));
            }
        });

        it('rejects another key type, even for a key the same server legitimately has', () => {
            const ed = hostKey('ed25519').blob;
            const confirmed = { algorithm: 'ssh-ed25519', fingerprint: policy.fingerprint(ed) };
            const decision = policy.decide(confirmed, hostKey('rsa').blob);
            expect(decision).to.include({ kind: 'reject', reason: 'algorithm-changed' });
        });

        it('never confirms or accepts a blob that is not a key', () => {
            const garbage = Buffer.from('not a key');
            expect(policy.decide(undefined, garbage)).to.include({ kind: 'reject', reason: 'malformed-key' });
            expect(policy.decide({ algorithm: 'ssh-ed25519', fingerprint: policy.fingerprint(garbage) }, garbage)).to.include({ kind: 'reject', reason: 'malformed-key' });
        });

        it('a fingerprint that differs in one character is rejected', () => {
            const { blob } = hostKey('ed25519');
            const real = policy.fingerprint(blob);
            const last = real.slice(-1) === 'A' ? 'B' : 'A';
            expect(policy.decide({ algorithm: 'ssh-ed25519', fingerprint: `${real.slice(0, -1)}${last}` }, blob).kind).to.equal('reject');
        });
    });

    describe('serverHostKeyAlgorithms', () => {
        it('offers a strong-first list on first contact', () => {
            const algorithms = policy.serverHostKeyAlgorithms(undefined);
            expect(algorithms[0]).to.equal('ssh-ed25519');
            expect(algorithms).to.not.include('ssh-rsa');
            expect(algorithms).to.not.include('ssh-dss');
        });

        it('asks only for the pinned type afterwards', () => {
            expect(policy.serverHostKeyAlgorithms({ algorithm: 'ssh-ed25519', fingerprint: 'x' })).to.deep.equal(['ssh-ed25519']);
            expect(policy.serverHostKeyAlgorithms({ algorithm: 'ecdsa-sha2-nistp256', fingerprint: 'x' })).to.deep.equal(['ecdsa-sha2-nistp256']);
            expect(policy.serverHostKeyAlgorithms({ algorithm: 'ssh-rsa', fingerprint: 'x' })).to.deep.equal(['rsa-sha2-512', 'rsa-sha2-256']);
        });
    });

    describe('parseFingerprint / parsePin', () => {
        const valid = `SHA256:${Buffer.alloc(32, 7).toString('base64').replace(/=+$/, '')}`;

        it('accepts the OpenSSH form, with or without padding, and trims it', () => {
            expect(policy.parseFingerprint(valid)).to.equal(valid);
            expect(policy.parseFingerprint(`  ${valid}=  `)).to.equal(valid);
        });

        it('refuses anything that is not the SHA-256 of something', () => {
            for (const bad of [undefined, 42, '', 'SHA256:', 'SHA256:short', 'MD5:aa:bb', valid.replace('SHA256', 'sha256'), `${valid}A`, `${valid.slice(0, -1)}!`, 'SHA256:' + 'A'.repeat(42) + 'B']) {
                expect(policy.parseFingerprint(bad), String(bad)).to.equal(undefined);
            }
        });

        it('builds a pin only from a valid type and fingerprint', () => {
            expect(policy.parsePin('ssh-ed25519', valid)).to.deep.equal({ algorithm: 'ssh-ed25519', fingerprint: valid });
            expect(policy.parsePin('ssh ed25519', valid)).to.equal(undefined);
            expect(policy.parsePin(undefined, valid)).to.equal(undefined);
            expect(policy.parsePin('ssh-ed25519', 'nope')).to.equal(undefined);
        });
    });
});
