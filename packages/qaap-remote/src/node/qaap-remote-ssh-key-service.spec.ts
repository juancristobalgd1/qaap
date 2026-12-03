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
import { QaapRemoteSshKeyError, QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';

describe('QaapRemoteSshKeyService', () => {
    const service = new QaapRemoteSshKeyService();

    it('generates an ed25519 pair whose public half belongs to the private key', () => {
        const pair = service.generate();
        expect(pair.type).to.equal('ssh-ed25519');
        expect(pair.privateKey).to.contain('BEGIN OPENSSH PRIVATE KEY');
        const parsed = utils.parseKey(pair.privateKey);
        expect(parsed).to.not.be.instanceOf(Error);
        if (!(parsed instanceof Error)) {
            expect(parsed.getPublicSSH().toString('base64')).to.equal(pair.publicKeyBase64);
        }
        expect(pair.fingerprint).to.match(/^SHA256:[A-Za-z0-9+/]{43}$/);
    });

    it('generates a different pair every time', () => {
        expect(service.generate().publicKeyBase64).to.not.equal(service.generate().publicKeyBase64);
    });

    it('builds the authorized_keys line with restrict, pty and the qaaq:<login> comment', () => {
        const pair = service.generate();
        const line = service.authorizedKeysLine(pair, 'octo-cat');
        expect(line).to.equal(`restrict,pty ssh-ed25519 ${pair.publicKeyBase64} qaaq:octo-cat`);
        expect(service.authorizedKeysLine(pair, 'we ird\nlogin')).to.match(/ qaaq:we_ird_login$/);
        expect(line).to.not.contain(pair.privateKey.trim().split('\n')[1]);
    });

    it('prints the same fingerprint as `ssh-keygen -lf` for the public line', function (): void {
        const pair = service.generate();
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-key-')), 'id.pub');
        try {
            fs.writeFileSync(file, `${service.publicKey(pair)} qaaq:test\n`);
            let printed: string;
            try {
                printed = execFileSync('ssh-keygen', ['-lf', file, '-E', 'sha256'], { encoding: 'utf8' });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                    this.skip();
                }
                throw error;
            }
            expect(printed).to.contain(pair.fingerprint);
            expect(printed).to.contain('qaaq:test');
        } finally {
            fs.rmSync(path.dirname(file), { recursive: true, force: true });
        }
    });

    it('imports a private key of the user (round trip through the generator)', () => {
        const generated = utils.generateKeyPairSync('ecdsa', { bits: 256 });
        const pair = service.read(generated.private);
        expect(pair.type).to.equal('ecdsa-sha2-nistp256');
        expect(service.publicKey(pair)).to.equal(generated.public.split(' ').slice(0, 2).join(' '));
    });

    it('refuses what is not a usable private key, with a reason and without echoing it', () => {
        const generated = utils.generateKeyPairSync('ed25519');
        const check = (input: string, reason: QaapRemoteSshKeyError['reason']): void => {
            try {
                service.read(input);
            } catch (error) {
                expect(error).to.be.instanceOf(QaapRemoteSshKeyError);
                expect((error as QaapRemoteSshKeyError).reason).to.equal(reason);
                if (input.trim()) {
                    expect((error as Error).message).to.not.contain(input.trim().slice(0, 40));
                }
                return;
            }
            throw new Error(`expected ${reason}`);
        };
        check('', 'unparseable');
        check('   ', 'unparseable');
        check('not a key at all', 'unparseable');
        check(generated.public, 'not-private');
        check('x'.repeat(20_000), 'too-large');
        const encrypted = utils.generateKeyPairSync('ed25519', { passphrase: 'hunter2', cipher: 'aes256-ctr' } as never);
        check(encrypted.private, 'encrypted');
    });
});
