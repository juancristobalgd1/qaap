// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as ssh2 from 'ssh2';
import { QaapHostKeyVerifier } from './qaap-host-key-verifier';
import { QaapKnownHosts, qaapSshFingerprint } from './qaap-known-hosts';
import { QaapRemoteSSHConnectionProvider } from './qaap-remote-ssh-connection-provider';
import { generateQaapTestSshKey, QaapTestSshKey } from './test/qaap-ssh-test-keys';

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

/** What the provider shows the user; lets a spec script the answers. */
interface UiLog {
    picks: Array<{ title?: string; placeholder?: string; items: Array<{ id?: string; label: string; description?: string }> }>;
    errors: string[];
}

/** An in-process SSH server (real protocol, real handshake) that accepts any client and answers `echo hello`. */
class TestSshServer {
    protected server: ssh2.Server;
    port = 0;

    constructor(readonly hostKey: QaapTestSshKey) {
        this.server = new ssh2.Server({ hostKeys: [hostKey.privatePem] }, client => {
            client.on('error', () => undefined);
            client.on('authentication', ctx => ctx.accept());
            client.on('ready', () => {
                client.on('session', accept => {
                    const session = accept();
                    session.on('exec', (acceptExec, _reject, info) => {
                        const stream = acceptExec();
                        stream.write(info.command.includes('echo hello') ? 'hello\n' : '');
                        stream.exit(0);
                        stream.end();
                    });
                });
            });
        });
    }

    async listen(): Promise<void> {
        await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
        this.port = (this.server.address() as net.AddressInfo).port;
    }

    async close(): Promise<void> {
        await new Promise<void>(resolve => this.server.close(() => resolve()));
    }
}

describe('qaap remote ssh connection provider (host key verification, against a real ssh2 server)', () => {

    let directory: string;
    let userFile: string;
    let ui: UiLog;
    let trust: boolean;
    let server: TestSshServer | undefined;
    const hostKey = generateQaapTestSshKey('ed25519');
    const otherKey = generateQaapTestSshKey('ed25519');

    function createProvider(): QaapRemoteSSHConnectionProvider {
        const knownHosts = new TestKnownHosts(userFile);
        const verifier = new QaapHostKeyVerifier();
        // Property injection is what the container does; the spec assigns the same fields.
        Object.assign(verifier, { knownHosts });
        const provider = new QaapRemoteSSHConnectionProvider();
        Object.assign(provider, {
            knownHosts,
            hostKeyVerifier: verifier,
            identityFileCollector: { gatherIdentityFiles: async () => [] },
            logger: { info: () => undefined },
            quickInputService: {
                showQuickPick: async (items: UiLog['picks'][number]['items'], options: { title?: string; placeholder?: string }) => {
                    ui.picks.push({ title: options.title, placeholder: options.placeholder, items });
                    return trust ? items.find(item => item.id === 'trust') : items.find(item => item.id === 'cancel');
                }
            },
            messageService: { error: (message: string) => { ui.errors.push(message); } }
        });
        return provider;
    }

    async function startServer(key: QaapTestSshKey): Promise<TestSshServer> {
        server = new TestSshServer(key);
        await server.listen();
        return server;
    }

    async function connect(provider: QaapRemoteSSHConnectionProvider, port: number): Promise<{ dispose(): void }> {
        // `127.0.0.1:<port>` goes through the same `host` parsing as a typed host; the user is given, so the config is not read.
        return provider.establishSSHConnection(`127.0.0.1:${port}`, 'tester');
    }

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ssh-provider-'));
        userFile = path.join(directory, 'known_hosts');
        ui = { picks: [], errors: [] };
        trust = true;
    });

    afterEach(async () => {
        await server?.close();
        server = undefined;
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('asks about an unknown host with its SHA256 fingerprint, connects when trusted and records the key', async () => {
        const { port } = await startServer(hostKey);
        const connection = await connect(createProvider(), port);
        connection.dispose();

        expect(ui.picks).to.have.length(1);
        expect(ui.picks[0].title).to.equal('Are you sure you want to continue connecting?');
        const fingerprint = qaapSshFingerprint(hostKey.blob);
        expect(ui.picks[0].items.find(item => item.id === 'trust')?.description).to.contain(fingerprint);
        expect(ui.picks[0].placeholder).to.contain(`127.0.0.1:${port}`);
        const saved = fs.readFileSync(userFile, 'utf8');
        expect(saved).to.equal(`[127.0.0.1]:${port} ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`);
    });

    it('connects without asking once the key is known', async () => {
        const { port } = await startServer(hostKey);
        fs.writeFileSync(userFile, `[127.0.0.1]:${port} ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`);
        const connection = await connect(createProvider(), port);
        connection.dispose();
        expect(ui.picks).to.have.length(0);
        expect(ui.errors).to.have.length(0);
    });

    it('does not connect and records nothing when the user declines the fingerprint', async () => {
        trust = false;
        const { port } = await startServer(hostKey);
        let failure: Error | undefined;
        try {
            (await connect(createProvider(), port)).dispose();
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('was not trusted');
        expect(fs.existsSync(userFile)).to.equal(false);
    });

    it('rejects a server whose key differs from known_hosts, with a warning and no way to accept it', async () => {
        const { port } = await startServer(otherKey);
        const recorded = `[127.0.0.1]:${port} ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`;
        fs.writeFileSync(userFile, recorded);
        let failure: Error | undefined;
        try {
            (await connect(createProvider(), port)).dispose();
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('REMOTE HOST IDENTIFICATION HAS CHANGED');
        expect(failure?.message).to.contain(qaapSshFingerprint(otherKey.blob));
        expect(ui.picks, 'a changed key must not even be offered for confirmation').to.have.length(0);
        expect(ui.errors).to.have.length(1);
        expect(ui.errors[0]).to.contain('REMOTE HOST IDENTIFICATION HAS CHANGED');
        expect(ui.errors[0]).to.contain(qaapSshFingerprint(hostKey.blob));
        expect(fs.readFileSync(userFile, 'utf8')).to.equal(recorded);
    });

    it('verifies against the host key type it already knows when the server offers several', async () => {
        const { port } = await startServer(hostKey);
        const knownHosts = new TestKnownHosts(userFile);
        fs.writeFileSync(userFile, `[127.0.0.1]:${port} ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`);
        const algorithms = await (createProvider() as unknown as {
            getAlgorithms(target: { host: string; port: number }, compress: boolean): Promise<ssh2.Algorithms>;
        }).getAlgorithms({ host: '127.0.0.1', port }, false);
        expect(await knownHosts.knownKeyTypes({ host: '127.0.0.1', port })).to.deep.equal(['ssh-ed25519']);
        expect(algorithms.serverHostKey).to.deep.equal({ prepend: ['ssh-ed25519'] });
        expect(algorithms.compress).to.equal(undefined);
    });

    it('keeps Theia\'s compression setting', async () => {
        const algorithms = await (createProvider() as unknown as {
            getAlgorithms(target: { host: string; port: number }, compress: boolean): Promise<ssh2.Algorithms>;
        }).getAlgorithms({ host: 'unknown.example.com', port: 22 }, true);
        expect(algorithms.compress).to.deep.equal(['zlib@openssh.com', 'zlib']);
        expect(algorithms.serverHostKey).to.equal(undefined);
    });
});

describe('QaapRemoteSSHConnectionProvider.matchSSHConfigHost', () => {
    let dir: string;
    const writeConfig = (text: string): string => {
        const file = path.join(dir, 'config');
        fs.writeFileSync(file, text);
        return file;
    };

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ssh-config-'));
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('matches a Host line with several names (ssh-config returns them as an array)', async () => {
        const file = writeConfig('Host qaap-vps 203.0.113.7\n    HostName 203.0.113.7\n    User root\n');
        const provider = new QaapRemoteSSHConnectionProvider();
        for (const name of ['qaap-vps', '203.0.113.7']) {
            const record = await provider.matchSSHConfigHost(name, undefined, file);
            expect(record?.host, name).to.equal(name);
            expect(record?.hostname, name).to.equal('203.0.113.7');
            expect(record?.user, name).to.equal('root');
        }
    });

    it('keeps the wildcard substitution of %h and the explicit port', async () => {
        const file = writeConfig('Host dev-*\n    HostName %h.example.com\n');
        const record = await new QaapRemoteSSHConnectionProvider().matchSSHConfigHost('dev-box:2222', undefined, file);
        expect(record?.host).to.equal('dev-*');
        expect(record?.hostname).to.equal('box.example.com');
        expect(record?.port).to.equal('2222');
    });
});
