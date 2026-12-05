// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    QaapKnownHosts, QaapKnownHostsReadError, qaapHostKeyOptionsFromConfig, qaapSshFingerprint, qaapSshHostKeyAlgorithms, qaapSshKeyBlobType
} from './qaap-known-hosts';
import { generateQaapTestSshKey } from './test/qaap-ssh-test-keys';

/** A `QaapKnownHosts` over files inside a temp directory instead of `~/.ssh`. */
class TestKnownHosts extends QaapKnownHosts {
    constructor(readonly userFile: string, readonly globalFiles: string[] = []) {
        super();
    }
    protected override getUserFile(): string {
        return this.userFile;
    }
    protected override getGlobalFiles(): string[] {
        return this.globalFiles;
    }
}

describe('qaap known_hosts', () => {

    let directory: string;
    let userFile: string;
    const ed = generateQaapTestSshKey('ed25519');
    const otherEd = generateQaapTestSshKey('ed25519');
    const rsa = generateQaapTestSshKey('rsa');

    const line = (hostField: string, key = ed): string => `${hostField} ${key.keyType} ${key.blob.toString('base64')}`;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-known-hosts-'));
        userFile = path.join(directory, '.ssh', 'known_hosts');
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    describe('key helpers', () => {
        it('prints the SHA256 fingerprint the way ssh-keygen does (unpadded base64)', () => {
            const expected = 'SHA256:' + crypto.createHash('sha256').update(ed.blob).digest('base64').replace(/=+$/, '');
            expect(qaapSshFingerprint(ed.blob)).to.equal(expected);
            expect(qaapSshFingerprint(ed.blob)).to.match(/^SHA256:[A-Za-z0-9+/]{43}$/);
        });

        it('reads the key type out of a key blob', () => {
            expect(qaapSshKeyBlobType(ed.blob)).to.equal('ssh-ed25519');
            expect(qaapSshKeyBlobType(rsa.blob)).to.equal('ssh-rsa');
            expect(qaapSshKeyBlobType(Buffer.from([0, 0]))).to.equal(undefined);
            expect(qaapSshKeyBlobType(Buffer.from([0, 0, 0, 99, 1]))).to.equal(undefined);
        });

        it('gives no algorithm for key types ssh2 cannot negotiate (it throws on them)', () => {
            expect(qaapSshHostKeyAlgorithms('sk-ssh-ed25519@openssh.com')).to.deep.equal([]);
            expect(qaapSshHostKeyAlgorithms('sk-ecdsa-sha2-nistp256@openssh.com')).to.deep.equal([]);
            expect(qaapSshHostKeyAlgorithms('ssh-ed25519')).to.deep.equal(['ssh-ed25519']);
        });

        it('maps ssh-rsa to the signature algorithms ssh2 negotiates', () => {
            expect(qaapSshHostKeyAlgorithms('ssh-rsa')).to.deep.equal(['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa']);
            expect(qaapSshHostKeyAlgorithms('ssh-ed25519')).to.deep.equal(['ssh-ed25519']);
        });
    });

    describe('parse', () => {
        it('reads plain entries and skips comments, blanks, malformed lines and cert authorities', () => {
            const entries = QaapKnownHosts.parse([
                '# a comment',
                '',
                line('example.com'),
                'broken-line',
                'host2 ssh-ed25519 !!!notbase64',
                `@cert-authority *.corp ${ed.keyType} ${ed.blob.toString('base64')}`,
                `host3 ssh-rsa ${ed.blob.toString('base64')}`, // type does not match the blob
                `\t${line('a.example.com,b.example.com')}  trailing comment`
            ].join('\r\n'), 'test');
            expect(entries.map(entry => entry.patterns)).to.deep.equal([['example.com'], ['a.example.com', 'b.example.com']]);
        });

        it('marks @revoked entries', () => {
            const [entry] = QaapKnownHosts.parse(`@revoked example.com ${ed.keyType} ${ed.blob.toString('base64')}`, 'test');
            expect(entry.marker).to.equal('@revoked');
        });

        it('parses hashed entries', () => {
            const salt = crypto.randomBytes(20);
            const hash = crypto.createHmac('sha1', salt).update('example.com').digest();
            const [entry] = QaapKnownHosts.parse(line(`|1|${salt.toString('base64')}|${hash.toString('base64')}`), 'test');
            expect(entry.hashed).to.not.equal(undefined);
            expect(QaapKnownHosts.matches(entry, ['example.com'])).to.equal(true);
            expect(QaapKnownHosts.matches(entry, ['other.example.com'])).to.equal(false);
        });

        it('drops a malformed hashed field', () => {
            expect(QaapKnownHosts.parse(line('|2|abc|def'), 'test')).to.deep.equal([]);
            expect(QaapKnownHosts.parse(line('|1|abc'), 'test')).to.deep.equal([]);
        });
    });

    describe('host matching', () => {
        const entryFor = (field: string) => QaapKnownHosts.parse(line(field), 'test')[0];

        it('formats the host field like OpenSSH: bare on port 22, [host]:port otherwise', () => {
            expect(QaapKnownHosts.hostField({ host: 'Example.COM', port: 22 })).to.equal('example.com');
            expect(QaapKnownHosts.hostField({ host: 'example.com', port: 2222 })).to.equal('[example.com]:2222');
            expect(QaapKnownHosts.hostField({ host: '[::1]', port: 2222 })).to.equal('[::1]:2222');
        });

        it('matches exact names case-insensitively and only on the same port', () => {
            const names = QaapKnownHosts.candidateNames({ host: 'example.com', port: 22 });
            expect(QaapKnownHosts.matches(entryFor('example.com'), names)).to.equal(true);
            expect(QaapKnownHosts.matches(entryFor('EXAMPLE.com'), names)).to.equal(true);
            expect(QaapKnownHosts.matches(entryFor('[example.com]:2222'), names)).to.equal(false);
            expect(QaapKnownHosts.matches(entryFor('[example.com]:2222'), QaapKnownHosts.candidateNames({ host: 'example.com', port: 2222 }))).to.equal(true);
        });

        it('supports * and ? wildcards and !negation', () => {
            const names = QaapKnownHosts.candidateNames({ host: 'web1.example.com', port: 22 });
            expect(QaapKnownHosts.matches(entryFor('*.example.com'), names)).to.equal(true);
            expect(QaapKnownHosts.matches(entryFor('web?.example.com'), names)).to.equal(true);
            expect(QaapKnownHosts.matches(entryFor('web??.example.com'), names)).to.equal(false);
            expect(QaapKnownHosts.matches(entryFor('*.example.com,!web1.example.com'), names)).to.equal(false);
            expect(QaapKnownHosts.matches(entryFor('!web1.example.com'), names)).to.equal(false);
        });

        it('does not treat regex metacharacters in a host as pattern syntax', () => {
            const names = QaapKnownHosts.candidateNames({ host: 'exampleXcom', port: 22 });
            expect(QaapKnownHosts.matches(entryFor('example.com'), names)).to.equal(false);
        });
    });

    describe('lookup', () => {
        const target = { host: 'example.com', port: 22 };

        it('is unknown when there is no file', async () => {
            const knownHosts = new TestKnownHosts(userFile);
            expect(await knownHosts.lookup(target, ed.blob)).to.deep.equal({ status: 'unknown' });
            expect(await knownHosts.knownKeyTypes(target)).to.deep.equal([]);
        });

        it('is unknown for a host that is not listed', async () => {
            fs.mkdirSync(path.dirname(userFile), { recursive: true });
            fs.writeFileSync(userFile, line('other.example.com') + '\n');
            expect(await new TestKnownHosts(userFile).lookup(target, ed.blob)).to.deep.equal({ status: 'unknown' });
        });

        it('matches the recorded key', async () => {
            fs.mkdirSync(path.dirname(userFile), { recursive: true });
            fs.writeFileSync(userFile, line('example.com') + '\n');
            const knownHosts = new TestKnownHosts(userFile);
            expect(await knownHosts.lookup(target, ed.blob)).to.deep.equal({ status: 'match' });
            expect(await knownHosts.knownKeyTypes(target)).to.deep.equal(['ssh-ed25519']);
        });

        it('reports a changed key of the same type with the recorded fingerprints', async () => {
            fs.mkdirSync(path.dirname(userFile), { recursive: true });
            fs.writeFileSync(userFile, line('example.com') + '\n');
            const result = await new TestKnownHosts(userFile).lookup(target, otherEd.blob);
            expect(result).to.deep.equal({ status: 'changed', knownFingerprints: [qaapSshFingerprint(ed.blob)] });
        });

        it('treats a different key type as a new key, not a change', async () => {
            fs.mkdirSync(path.dirname(userFile), { recursive: true });
            fs.writeFileSync(userFile, line('example.com') + '\n');
            const result = await new TestKnownHosts(userFile).lookup(target, rsa.blob);
            expect(result).to.deep.equal({ status: 'other-key-type', knownKeyTypes: ['ssh-ed25519'] });
        });

        it('refuses a revoked key even when it is also listed', async () => {
            fs.mkdirSync(path.dirname(userFile), { recursive: true });
            fs.writeFileSync(userFile, `${line('example.com')}\n@revoked example.com ${ed.keyType} ${ed.blob.toString('base64')}\n`);
            expect(await new TestKnownHosts(userFile).lookup(target, ed.blob)).to.deep.equal({ status: 'revoked' });
        });

        it('also consults the system-wide file', async () => {
            const globalFile = path.join(directory, 'ssh_known_hosts');
            fs.writeFileSync(globalFile, line('example.com') + '\n');
            expect(await new TestKnownHosts(userFile, [globalFile]).lookup(target, ed.blob)).to.deep.equal({ status: 'match' });
        });
    });

    describe('unreadable files fail closed', () => {
        const target = { host: 'example.com', port: 22 };

        it('treats a missing file as empty and moves on to the next one', async () => {
            const globalFile = path.join(directory, 'ssh_known_hosts');
            fs.writeFileSync(globalFile, line('example.com') + '\n');
            expect(await new TestKnownHosts(userFile, [path.join(directory, 'missing'), globalFile]).lookup(target, ed.blob)).to.deep.equal({ status: 'match' });
        });

        it('refuses, naming the file and the error, when a file is a directory (EISDIR)', async () => {
            fs.mkdirSync(userFile, { recursive: true });
            let failure: unknown;
            await new TestKnownHosts(userFile).lookup(target, ed.blob).catch(error => { failure = error; });
            expect(failure).to.be.instanceOf(QaapKnownHostsReadError);
            expect((failure as Error).message).to.contain(userFile);
            expect((failure as Error).message).to.contain('EISDIR');
        });

        it('refuses when the file cannot be read (EACCES), instead of skipping it to the next file', async function (): Promise<void> {
            if (process.platform === 'win32' || process.getuid?.() === 0) {
                this.skip();
            }
            fs.mkdirSync(path.dirname(userFile), { recursive: true });
            fs.writeFileSync(userFile, line('example.com') + '\n', { mode: 0o000 });
            const globalFile = path.join(directory, 'ssh_known_hosts');
            fs.writeFileSync(globalFile, line('example.com') + '\n');
            let failure: unknown;
            await new TestKnownHosts(userFile, [globalFile]).lookup(target, ed.blob).catch(error => { failure = error; });
            expect(failure).to.be.instanceOf(QaapKnownHostsReadError);
            expect((failure as Error).message).to.contain('EACCES');
        });
    });

    describe('ssh_config options', () => {
        it('reads HostKeyAlias, UserKnownHostsFile, GlobalKnownHostsFile and StrictHostKeyChecking yes', () => {
            const options = qaapHostKeyOptionsFromConfig({
                hostkeyalias: 'prod-alias',
                userknownhostsfile: '~/.ssh/kh_a "/etc/kh_b"',
                globalknownhostsfile: '/etc/ssh/global_kh',
                stricthostkeychecking: 'yes'
            }, '/home/u');
            expect(options).to.deep.equal({
                hostKeyAlias: 'prod-alias',
                // `~/` joins with the platform separator (`\\home\\u\\.ssh\\kh_a` on Windows); an absolute path is kept as written.
                userKnownHostsFiles: [path.join('/home/u', '.ssh', 'kh_a'), '/etc/kh_b'],
                globalKnownHostsFiles: ['/etc/ssh/global_kh'],
                strictHostKeyChecking: true
            });
        });

        it('expands %d, treats none as no file, and ignores a directive with other % tokens', () => {
            expect(qaapHostKeyOptionsFromConfig({ userknownhostsfile: '%d/.ssh/kh' }, '/home/u').userKnownHostsFiles).to.deep.equal(['/home/u/.ssh/kh']);
            expect(qaapHostKeyOptionsFromConfig({ userknownhostsfile: 'none' }, '/home/u').userKnownHostsFiles).to.deep.equal([]);
            expect(qaapHostKeyOptionsFromConfig({ userknownhostsfile: '~/.ssh/kh_%h' }, '/home/u').userKnownHostsFiles).to.equal(undefined);
        });

        it('only yes is strict; ask, accept-new, no and absent keep the prompt', () => {
            for (const value of ['ask', 'accept-new', 'no', 'off', undefined]) {
                expect(qaapHostKeyOptionsFromConfig(value ? { stricthostkeychecking: value } : {}).strictHostKeyChecking, String(value)).to.equal(undefined);
            }
            expect(qaapHostKeyOptionsFromConfig({ stricthostkeychecking: 'YES' }).strictHostKeyChecking).to.equal(true);
        });

        it('looks a host up in, and saves it to, the files the config names', async () => {
            const custom = path.join(directory, 'custom', 'kh');
            const globalFile = path.join(directory, 'global_kh');
            fs.writeFileSync(globalFile, line('example.com') + '\n');
            const knownHosts = new TestKnownHosts(userFile);
            const target = { host: 'example.com', port: 22, userKnownHostsFiles: [custom], globalKnownHostsFiles: [globalFile] };
            expect(await knownHosts.lookup(target, ed.blob)).to.deep.equal({ status: 'match' });
            await knownHosts.add({ ...target, host: 'other.example.com' }, ed.blob);
            expect(fs.readFileSync(custom, 'utf8')).to.equal(line('other.example.com') + '\n');
            expect(fs.existsSync(userFile), 'the default file is untouched').to.equal(false);
        });

        it('reads the system file at %ProgramData%\\ssh\\ssh_known_hosts on Windows and /etc/ssh/ssh_known_hosts elsewhere', () => {
            class DefaultFiles extends QaapKnownHosts {
                files(): string[] {
                    return this.getGlobalFiles();
                }
            }
            const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
            const programData = process.env.ProgramData;
            try {
                Object.defineProperty(process, 'platform', { value: 'win32' });
                process.env.ProgramData = 'D:\\PD';
                expect(new DefaultFiles().files()).to.have.length(1);
                expect(new DefaultFiles().files()[0]).to.match(/D:\\PD.ssh.ssh_known_hosts$/);
                Object.defineProperty(process, 'platform', { value: 'linux' });
                expect(new DefaultFiles().files()).to.deep.equal(['/etc/ssh/ssh_known_hosts']);
            } finally {
                Object.defineProperty(process, 'platform', platform);
                if (programData === undefined) {
                    delete process.env.ProgramData;
                } else {
                    process.env.ProgramData = programData;
                }
            }
        });

        it('UserKnownHostsFile none records nothing', async () => {
            const knownHosts = new TestKnownHosts(userFile);
            await knownHosts.add({ host: 'example.com', port: 22, userKnownHostsFiles: [] }, ed.blob);
            expect(fs.existsSync(userFile)).to.equal(false);
        });

        it('HostKeyAlias replaces the name (and the port) in known_hosts', async () => {
            const knownHosts = new TestKnownHosts(userFile);
            const target = { host: '203.0.113.7', port: 2222, hostKeyAlias: 'Prod-Alias' };
            await knownHosts.add(target, ed.blob);
            expect(fs.readFileSync(userFile, 'utf8')).to.equal(line('prod-alias') + '\n');
            expect(await knownHosts.lookup(target, ed.blob)).to.deep.equal({ status: 'match' });
            expect(await knownHosts.lookup({ host: '203.0.113.7', port: 2222 }, ed.blob)).to.deep.equal({ status: 'unknown' });
        });
    });

    describe('add', () => {
        it('creates ~/.ssh (0700) and known_hosts (0600) and writes a line OpenSSH can read back', async () => {
            const knownHosts = new TestKnownHosts(userFile);
            await knownHosts.add({ host: 'example.com', port: 22 }, ed.blob);
            expect(fs.readFileSync(userFile, 'utf8')).to.equal(line('example.com') + '\n');
            if (process.platform !== 'win32') {
                expect(fs.statSync(userFile).mode & 0o777).to.equal(0o600);
                expect(fs.statSync(path.dirname(userFile)).mode & 0o777).to.equal(0o700);
            }
            expect(await knownHosts.lookup({ host: 'example.com', port: 22 }, ed.blob)).to.deep.equal({ status: 'match' });
        });

        it('records non-default ports as [host]:port and appends after a file that lacks a final newline', async () => {
            fs.mkdirSync(path.dirname(userFile), { recursive: true });
            fs.writeFileSync(userFile, line('first.example.com'));
            const knownHosts = new TestKnownHosts(userFile);
            await knownHosts.add({ host: 'example.com', port: 2222 }, ed.blob);
            const lines = fs.readFileSync(userFile, 'utf8').split('\n');
            expect(lines[0]).to.equal(line('first.example.com'));
            expect(lines[1]).to.equal(line('[example.com]:2222'));
            expect(await knownHosts.lookup({ host: 'example.com', port: 2222 }, ed.blob)).to.deep.equal({ status: 'match' });
            expect(await knownHosts.lookup({ host: 'example.com', port: 22 }, ed.blob)).to.deep.equal({ status: 'unknown' });
        });
    });
});
