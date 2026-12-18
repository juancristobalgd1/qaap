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
import { QaapRemoteSshTestServer } from './test/qaap-remote-ssh-test-server';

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

    it('draws again when ssh2 writes a key its own parser rejects (about 1 in 150), and never loops forever', () => {
        // Keep the simulated retry count independent of ssh2 occasionally rejecting a real third draw.
        const validPair = service.generate();
        let attempts = 0;
        let failures = 2;
        const flaky = new (class extends QaapRemoteSshKeyService {
            override read(): ReturnType<QaapRemoteSshKeyService['read']> {
                if (++attempts <= failures) {
                    throw new QaapRemoteSshKeyError('unparseable', 'The private key could not be read.');
                }
                return validPair;
            }
        })();
        expect(flaky.generate()).to.equal(validPair);
        expect(attempts).to.equal(3);
        attempts = 0;
        failures = 8;
        expect(() => flaky.generate()).to.throw(QaapRemoteSshKeyError);
        expect(attempts).to.equal(8);
        // A real run: a few hundred pairs, each of which reads back (before the retry about two of them did not).
        for (let index = 0; index < 400; index++) {
            expect(service.generate().publicKeyBase64).to.be.a('string');
        }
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

    describe('RSA size', function (): void {
        this.timeout(30_000);

        it('refuses RSA keys under 3072 bits and accepts 3072', () => {
            for (const bits of [1024, 2048]) {
                const weak = utils.generateKeyPairSync('rsa', { bits });
                try {
                    service.read(weak.private);
                    throw new Error(`RSA-${bits} was accepted`);
                } catch (error) {
                    expect(error, `RSA-${bits}`).to.be.instanceOf(QaapRemoteSshKeyError);
                    expect((error as QaapRemoteSshKeyError).reason).to.equal('unsupported-type');
                    expect((error as Error).message).to.contain('3072');
                }
            }
            const strong = service.read(utils.generateKeyPairSync('rsa', { bits: 3072 }).private);
            expect(strong.type).to.equal('ssh-rsa');
            expect(strong.fingerprint).to.match(/^SHA256:/);
        });

        it('treats an RSA key whose size cannot be told as too small', () => {
            const parsed = utils.parseKey(utils.generateKeyPairSync('rsa', { bits: 3072 }).private);
            const failing = new (class extends QaapRemoteSshKeyService {
                protected override rsaModulusBits(): number {
                    return 0;
                }
            })();
            expect(() => failing.read((parsed as { getPrivatePEM(): string }).getPrivatePEM())).to.throw(QaapRemoteSshKeyError);
        });
    });

    it('answers invalid input, not a crash, when the parser finds no key in an OpenSSH file', () => {
        const generated = QaapRemoteSshTestServer.generateHostKey();
        const bytes = Buffer.from(generated.private.split('\n').slice(1, -2).join(''), 'base64');
        // After `openssh-key-v1\0` come three strings (cipher, kdf, kdf options) and then the key count: set it to 0.
        let offset = 15;
        for (let field = 0; field < 3; field++) {
            offset += 4 + bytes.readUInt32BE(offset);
        }
        bytes.writeUInt32BE(0, offset);
        const empty = `-----BEGIN OPENSSH PRIVATE KEY-----\n${bytes.toString('base64').match(/.{1,70}/g)!.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
        expect(utils.parseKey(empty)).to.equal(undefined);
        try {
            service.read(empty);
            throw new Error('expected a refusal');
        } catch (error) {
            expect(error).to.be.instanceOf(QaapRemoteSshKeyError);
            expect((error as QaapRemoteSshKeyError).reason).to.equal('unparseable');
        }
    });

    it('refuses what is not a usable private key, with a reason and without echoing it', () => {
        const generated = QaapRemoteSshTestServer.generateHostKey();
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
