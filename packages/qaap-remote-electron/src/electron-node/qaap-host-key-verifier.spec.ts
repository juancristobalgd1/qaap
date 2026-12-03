// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CancellationTokenSource } from '@theia/core/lib/common/cancellation';
import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapHostKeyInfo, QaapHostKeyPrompt, QaapHostKeyVerifier } from './qaap-host-key-verifier';
import { QaapKnownHosts, qaapSshFingerprint } from './qaap-known-hosts';
import { generateQaapTestSshKey } from './test/qaap-ssh-test-keys';

class TestKnownHosts extends QaapKnownHosts {
    constructor(readonly userFile: string) {
        super();
    }
    protected override getUserFile(): string {
        return this.userFile;
    }
    protected override getGlobalFiles(): string[] {
        return [];
    }
}

class RecordingPrompt implements QaapHostKeyPrompt {
    confirmations: Array<{ info: QaapHostKeyInfo; knownKeyTypes?: readonly string[] }> = [];
    changed: Array<{ info: QaapHostKeyInfo; knownFingerprints: readonly string[] }> = [];
    revoked: QaapHostKeyInfo[] = [];

    constructor(protected readonly answer: boolean) { }

    async confirmUnknownHost(info: QaapHostKeyInfo, knownKeyTypes?: readonly string[]): Promise<boolean> {
        this.confirmations.push({ info, knownKeyTypes });
        return this.answer;
    }
    async reportChangedHostKey(info: QaapHostKeyInfo, knownFingerprints: readonly string[]): Promise<void> {
        this.changed.push({ info, knownFingerprints });
    }
    async reportRevokedHostKey(info: QaapHostKeyInfo): Promise<void> {
        this.revoked.push(info);
    }
}

describe('qaap host key verifier', () => {

    let directory: string;
    let userFile: string;
    let knownHosts: TestKnownHosts;
    let verifier: QaapHostKeyVerifier;
    const target = { host: 'example.com', port: 22 };
    const known = generateQaapTestSshKey('ed25519');
    const attacker = generateQaapTestSshKey('ed25519');
    const rsa = generateQaapTestSshKey('rsa');

    const hostLine = (key = known, field = 'example.com'): string => `${field} ${key.keyType} ${key.blob.toString('base64')}\n`;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-host-key-verifier-'));
        userFile = path.join(directory, 'known_hosts');
        knownHosts = new TestKnownHosts(userFile);
        verifier = new QaapHostKeyVerifier();
        (verifier as unknown as { knownHosts: QaapKnownHosts }).knownHosts = knownHosts;
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('accepts a key that is already in known_hosts without asking', async () => {
        fs.writeFileSync(userFile, hostLine());
        const prompt = new RecordingPrompt(false);
        const verdict = await verifier.verify(target, known.blob, prompt);
        expect(verdict.accepted).to.equal(true);
        expect(prompt.confirmations).to.have.length(0);
        expect(prompt.changed).to.have.length(0);
    });

    it('asks about an unknown host, showing the SHA256 fingerprint, and saves the key when accepted', async () => {
        const prompt = new RecordingPrompt(true);
        const verdict = await verifier.verify(target, known.blob, prompt);
        expect(verdict.accepted).to.equal(true);
        expect(prompt.confirmations).to.have.length(1);
        expect(prompt.confirmations[0].info.fingerprint).to.equal(qaapSshFingerprint(known.blob));
        expect(prompt.confirmations[0].info.fingerprint).to.match(/^SHA256:/);
        expect(prompt.confirmations[0].info.keyType).to.equal('ssh-ed25519');
        expect(prompt.confirmations[0].knownKeyTypes).to.equal(undefined);
        expect(fs.readFileSync(userFile, 'utf8')).to.equal(hostLine());
        // The next connection is silent.
        const second = new RecordingPrompt(false);
        expect((await verifier.verify(target, known.blob, second)).accepted).to.equal(true);
        expect(second.confirmations).to.have.length(0);
    });

    it('refuses an unknown host the user does not trust and saves nothing', async () => {
        const prompt = new RecordingPrompt(false);
        const verdict = await verifier.verify(target, known.blob, prompt);
        expect(verdict.accepted).to.equal(false);
        expect(verdict.reason).to.contain('was not trusted');
        expect(verdict.reason).to.contain(qaapSshFingerprint(known.blob));
        expect(fs.existsSync(userFile)).to.equal(false);
    });

    it('refuses a changed key outright: no confirmation is offered and known_hosts is untouched', async () => {
        fs.writeFileSync(userFile, hostLine());
        const prompt = new RecordingPrompt(true); // would say yes, but must never be asked
        const verdict = await verifier.verify(target, attacker.blob, prompt);
        expect(verdict.accepted).to.equal(false);
        expect(verdict.reason).to.contain('REMOTE HOST IDENTIFICATION HAS CHANGED');
        expect(verdict.reason).to.contain(qaapSshFingerprint(attacker.blob));
        expect(verdict.reason).to.contain(qaapSshFingerprint(known.blob));
        expect(prompt.confirmations).to.have.length(0);
        expect(prompt.changed).to.have.length(1);
        expect(prompt.changed[0].knownFingerprints).to.deep.equal([qaapSshFingerprint(known.blob)]);
        expect(fs.readFileSync(userFile, 'utf8')).to.equal(hostLine());
    });

    it('asks again, naming the known types, when a host shows a key type it has not shown before', async () => {
        fs.writeFileSync(userFile, hostLine());
        const prompt = new RecordingPrompt(true);
        const verdict = await verifier.verify(target, rsa.blob, prompt);
        expect(verdict.accepted).to.equal(true);
        expect(prompt.confirmations[0].knownKeyTypes).to.deep.equal(['ssh-ed25519']);
        expect(fs.readFileSync(userFile, 'utf8').trim().split('\n')).to.have.length(2);
    });

    it('refuses a revoked key', async () => {
        fs.writeFileSync(userFile, `@revoked example.com ${known.keyType} ${known.blob.toString('base64')}\n`);
        const prompt = new RecordingPrompt(true);
        const verdict = await verifier.verify(target, known.blob, prompt);
        expect(verdict.accepted).to.equal(false);
        expect(verdict.reason).to.contain('revoked');
        expect(prompt.revoked).to.have.length(1);
        expect(prompt.confirmations).to.have.length(0);
    });

    it('refuses a key blob it cannot read', async () => {
        const verdict = await verifier.verify(target, Buffer.from([1, 2, 3]), new RecordingPrompt(true));
        expect(verdict.accepted).to.equal(false);
    });

    it('refuses (and says why) when the key cannot be saved', async function (): Promise<void> {
        if (process.platform === 'win32' || process.getuid?.() === 0) {
            this.skip();
        }
        // A directory that cannot be written to makes the append fail.
        const locked = path.join(directory, 'locked');
        fs.mkdirSync(locked, { mode: 0o500 });
        (verifier as unknown as { knownHosts: QaapKnownHosts }).knownHosts = new TestKnownHosts(path.join(locked, 'known_hosts'));
        try {
            const verdict = await verifier.verify(target, known.blob, new RecordingPrompt(true));
            expect(verdict.accepted).to.equal(false);
            expect(verdict.reason).to.contain('Could not save the host key');
        } finally {
            fs.chmodSync(locked, 0o700);
        }
    });

    it('refuses, naming the file, when known_hosts cannot be read (it must not be treated as an unknown host)', async () => {
        fs.mkdirSync(userFile);
        const prompt = new RecordingPrompt(true);
        const verdict = await verifier.verify(target, known.blob, prompt);
        expect(verdict.accepted).to.equal(false);
        expect(verdict.reason).to.contain(userFile);
        expect(verdict.reason).to.contain('EISDIR');
        expect(verdict.reason).to.contain('connection was refused');
        expect(prompt.confirmations).to.have.length(0);
    });

    it('does not record the key when the connection closed while the user was deciding', async () => {
        const source = new CancellationTokenSource();
        const prompt = new RecordingPrompt(true);
        prompt.confirmUnknownHost = async () => {
            source.cancel();
            return true;
        };
        const verdict = await verifier.verify(target, known.blob, prompt, source.token);
        expect(verdict.accepted).to.equal(false);
        expect(verdict.reason).to.contain('closed before the host key was confirmed');
        expect(fs.existsSync(userFile)).to.equal(false);
    });

    it('with StrictHostKeyChecking yes, refuses an unknown host without asking, and a new key type too', async () => {
        const strict = { ...target, strictHostKeyChecking: true };
        const prompt = new RecordingPrompt(true);
        const verdict = await verifier.verify(strict, known.blob, prompt);
        expect(verdict.accepted).to.equal(false);
        expect(verdict.reason).to.contain('StrictHostKeyChecking');
        expect(prompt.confirmations).to.have.length(0);
        expect(fs.existsSync(userFile)).to.equal(false);

        fs.writeFileSync(userFile, hostLine(known));
        expect((await verifier.verify(strict, rsa.blob, prompt)).accepted).to.equal(false);
        expect(prompt.confirmations).to.have.length(0);
        // A known key still connects.
        expect((await verifier.verify(strict, known.blob, prompt)).accepted).to.equal(true);
    });
});
