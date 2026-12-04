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
import { CancellationToken } from '@theia/core/lib/common/cancellation';
import { QaapHostKeyConfirmationRequest, QaapHostKeyRefusal, QaapSshInputRequest } from '../common/qaap-remote-ssh-prompts';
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

/** What the provider asks the person at the frontend (the SSH dialog); lets a spec script the answers. */
interface UiLog {
    confirmations: QaapHostKeyConfirmationRequest[];
    refusals: QaapHostKeyRefusal[];
    inputs: QaapSshInputRequest[];
}

/** An in-process SSH server (real protocol, real handshake) that accepts any client and answers `echo hello`. */
class TestSshServer {
    protected server: ssh2.Server;
    protected readonly clients: ssh2.Connection[] = [];
    port = 0;

    constructor(readonly hostKey: QaapTestSshKey) {
        this.server = new ssh2.Server({ hostKeys: [hostKey.privatePem] }, client => {
            this.clients.push(client);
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

    /** Drops every connection, as a network failure would. */
    dropConnections(): void {
        this.clients.forEach(client => client.end());
    }

    async close(): Promise<void> {
        this.dropConnections();
        await new Promise<void>(resolve => this.server.close(() => resolve()));
    }
}

describe('qaap remote ssh connection provider (host key verification, against a real ssh2 server)', () => {

    let directory: string;
    let userFile: string;
    let ui: UiLog;
    /** The answer typed at the host-key question; a function so a spec can delay it or never answer. */
    let answer: (token: CancellationToken | undefined) => Promise<string | undefined>;
    let tokenCancelled: boolean;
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
            quickInputService: {},
            promptClient: {
                askHostKeyConfirmation: async (request: QaapHostKeyConfirmationRequest, token?: CancellationToken) => {
                    ui.confirmations.push(request);
                    token?.onCancellationRequested(() => { tokenCancelled = true; });
                    return answer(token);
                },
                askInput: async (request: QaapSshInputRequest) => {
                    ui.inputs.push(request);
                    return 'a-passphrase';
                },
                notifyHostKeyRefused: async (refusal: QaapHostKeyRefusal) => { ui.refusals.push(refusal); },
                reportProgress: async () => undefined
            }
        });
        // The container runs this after injecting; the spec assigns the fields itself.
        (provider as unknown as { initPromptRouting(): void }).initPromptRouting();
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
        ui = { confirmations: [], refusals: [], inputs: [] };
        tokenCancelled = false;
        answer = async () => 'yes';
    });

    afterEach(async () => {
        await server?.close();
        server = undefined;
        fs.rmSync(directory, { recursive: true, force: true });
    });

    it('asks about an unknown host with its SHA256 fingerprint, connects when "yes" is typed and records the key', async () => {
        const { port } = await startServer(hostKey);
        const connection = await connect(createProvider(), port);
        connection.dispose();

        expect(ui.confirmations).to.have.length(1);
        expect(ui.confirmations[0]).to.deep.equal({
            host: '127.0.0.1', port, keyType: hostKey.keyType, fingerprint: qaapSshFingerprint(hostKey.blob), knownKeyTypes: undefined
        });
        const saved = fs.readFileSync(userFile, 'utf8');
        expect(saved).to.equal(`[127.0.0.1]:${port} ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`);
    });

    it('trusts the fingerprint pasted as the answer, with or without its SHA256: prefix', async () => {
        const { port } = await startServer(hostKey);
        answer = async () => qaapSshFingerprint(hostKey.blob).replace('SHA256:', '');
        (await connect(createProvider(), port)).dispose();
        expect(fs.existsSync(userFile)).to.equal(true);
    });

    for (const refused of [undefined, '', 'no', 'y', 'ok', 'yes please', 'SHA256:nope']) {
        it(`does not trust on ${JSON.stringify(refused)} (Enter on an empty box, Escape or anything but yes/the fingerprint)`, async () => {
            answer = async () => refused;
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
    }

    it('tells the user the host is known with another key type (the dialog warns about a man-in-the-middle)', async () => {
        const { port } = await startServer(hostKey);
        const rsa = generateQaapTestSshKey('rsa');
        fs.writeFileSync(userFile, `[127.0.0.1]:${port} ${rsa.keyType} ${rsa.blob.toString('base64')}\n`);
        (await connect(createProvider(), port)).dispose();
        expect(ui.confirmations[0].knownKeyTypes, 'the question carries the key types already known, which the dialog turns into the warning').to.deep.equal(['ssh-rsa']);
        expect(ui.confirmations[0].keyType).to.equal(hostKey.keyType);
    });

    it('does not cut the connection while the user takes longer than the handshake timeout to answer', async () => {
        const { port } = await startServer(hostKey);
        const provider = createProvider() as unknown as { handshakeTimeoutMs: number };
        provider.handshakeTimeoutMs = 150;
        answer = () => new Promise(resolve => setTimeout(() => resolve('yes'), 500));
        (await connect(provider as unknown as QaapRemoteSSHConnectionProvider, port)).dispose();
        expect(fs.existsSync(userFile)).to.equal(true);
    });

    it('gives up, closes the question and records nothing when it is never answered', async () => {
        const { port } = await startServer(hostKey);
        const provider = createProvider() as unknown as { hostKeyConfirmationTimeoutMs: number };
        provider.hostKeyConfirmationTimeoutMs = 150;
        answer = token => new Promise(resolve => token?.onCancellationRequested(() => resolve(undefined)));
        let failure: Error | undefined;
        try {
            (await connect(provider as unknown as QaapRemoteSSHConnectionProvider, port)).dispose();
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('Timed out waiting for the host key');
        expect(tokenCancelled).to.equal(true);
        expect(fs.existsSync(userFile)).to.equal(false);
    });

    it('closes the question and records nothing when the connection drops while it is open', async () => {
        const started = await startServer(hostKey);
        let resolveAnswer: (value: string) => void = () => undefined;
        answer = token => {
            token?.onCancellationRequested(() => undefined);
            return new Promise(resolve => { resolveAnswer = resolve; });
        };
        const attempt = connect(createProvider(), started.port).then(() => undefined, error => error as Error);
        while (ui.confirmations.length === 0) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        started.dropConnections();
        const failure = await attempt;
        expect(failure, 'the attempt fails').to.be.instanceOf(Error);
        expect(tokenCancelled, 'the open question is cancelled').to.equal(true);
        // The user answers "yes" to a question nobody can see any more: nothing is trusted.
        resolveAnswer('yes');
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(fs.existsSync(userFile)).to.equal(false);
    });

    it('still connects when known_hosts has a key type ssh2 cannot negotiate (it must not block the host)', async () => {
        const { port } = await startServer(hostKey);
        // sk-ssh-ed25519@openssh.com: key type, 32-byte key, application string.
        const field = (value: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, value.length]), value]);
        const blob = Buffer.concat([field(Buffer.from('sk-ssh-ed25519@openssh.com')), field(Buffer.alloc(32, 7)), field(Buffer.from('ssh:'))]);
        fs.writeFileSync(userFile, `[127.0.0.1]:${port} sk-ssh-ed25519@openssh.com ${blob.toString('base64')}\n`);
        const provider = createProvider();
        const algorithms = await (provider as unknown as {
            getAlgorithms(target: { host: string; port: number }, compress: boolean): Promise<ssh2.Algorithms>;
        }).getAlgorithms({ host: '127.0.0.1', port }, false);
        expect(algorithms.serverHostKey).to.equal(undefined);
        (await connect(provider, port)).dispose();
    });

    it('connects again with ssh2\'s defaults when ssh2 rejects the preferred host key list', () => {
        const calls: Array<ssh2.ConnectConfig> = [];
        const client = {
            connect: (config: ssh2.ConnectConfig) => {
                calls.push(config);
                if (calls.length === 1) {
                    throw new Error('Unsupported algorithm');
                }
            }
        };
        (createProvider() as unknown as { connectClient(c: unknown, config: ssh2.ConnectConfig): void }).connectClient(client, {
            host: 'h', algorithms: { compress: ['zlib'], serverHostKey: { prepend: ['ssh-ed25519'] } as never }
        });
        expect(calls).to.have.length(2);
        expect(calls[1].algorithms).to.deep.equal({ compress: ['zlib'] });
    });

    it('hands the host-key options of ssh_config to the check (StrictHostKeyChecking yes refuses an unknown host without asking)', async () => {
        const { port } = await startServer(hostKey);
        const file = path.join(directory, 'config');
        fs.writeFileSync(file, `Host strict-box\n  HostName 127.0.0.1\n  Port ${port}\n  StrictHostKeyChecking yes\n`);
        let failure: Error | undefined;
        try {
            (await createProvider().establishSSHConnection('strict-box', 'tester', file)).dispose();
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('StrictHostKeyChecking');
        expect(ui.confirmations).to.have.length(0);
    });

    it('verifies against UserKnownHostsFile and HostKeyAlias from ssh_config', async () => {
        const { port } = await startServer(hostKey);
        const custom = path.join(directory, 'custom_known_hosts');
        fs.writeFileSync(custom, `prod-alias ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`);
        const file = path.join(directory, 'config');
        fs.writeFileSync(file, `Host aliased\n  HostName 127.0.0.1\n  Port ${port}\n  HostKeyAlias prod-alias\n  UserKnownHostsFile ${custom}\n`);
        (await createProvider().establishSSHConnection('aliased', 'tester', file)).dispose();
        expect(ui.confirmations, 'known by its alias in the custom file: no question').to.have.length(0);
        expect(fs.existsSync(userFile)).to.equal(false);
    });

    it('connects without asking once the key is known', async () => {
        const { port } = await startServer(hostKey);
        fs.writeFileSync(userFile, `[127.0.0.1]:${port} ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`);
        const connection = await connect(createProvider(), port);
        connection.dispose();
        expect(ui.confirmations).to.have.length(0);
        expect(ui.refusals).to.have.length(0);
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
        expect(ui.confirmations, 'a changed key must not even be offered for confirmation').to.have.length(0);
        expect(ui.refusals).to.deep.equal([{
            kind: 'changed',
            host: '127.0.0.1',
            port,
            keyType: otherKey.keyType,
            fingerprint: qaapSshFingerprint(otherKey.blob),
            knownFingerprints: [qaapSshFingerprint(hostKey.blob)]
        }]);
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

    it('sends the key passphrase, password and keyboard-interactive questions to the frontend prompt (the SSH dialog) instead of the quick input', async () => {
        const provider = createProvider();
        const input = (provider as unknown as {
            quickInputService: { input(options: { title?: string; password?: boolean }, token?: CancellationToken): Promise<string | undefined> };
        }).quickInputService.input;
        expect(await input({ title: 'Enter passphrase for /home/me/.ssh/id_ed25519', password: true })).to.equal('a-passphrase');
        expect(await input({ title: '(me@host) Verification code: ' })).to.equal('a-passphrase');
        expect(ui.inputs).to.deep.equal([
            { title: 'Enter passphrase for /home/me/.ssh/id_ed25519', secret: true },
            { title: '(me@host) Verification code: ', secret: false }
        ]);
    });

    it('refuses a changed key even when the frontend cannot show the warning', async () => {
        const { port } = await startServer(otherKey);
        fs.writeFileSync(userFile, `[127.0.0.1]:${port} ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`);
        const provider = createProvider();
        (provider as unknown as { promptClient: { notifyHostKeyRefused(): Promise<void> } }).promptClient.notifyHostKeyRefused = async () => {
            throw new Error('frontend gone');
        };
        (provider as unknown as { logger: { warn(): void } }).logger.warn = () => undefined;
        let failure: Error | undefined;
        try {
            (await connect(provider, port)).dispose();
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('REMOTE HOST IDENTIFICATION HAS CHANGED');
    });

    it('refuses a revoked key and tells the frontend it is revoked', async () => {
        const { port } = await startServer(hostKey);
        fs.writeFileSync(userFile, `@revoked [127.0.0.1]:${port} ${hostKey.keyType} ${hostKey.blob.toString('base64')}\n`);
        let failure: Error | undefined;
        try {
            (await connect(createProvider(), port)).dispose();
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('revoked');
        expect(ui.confirmations).to.have.length(0);
        expect(ui.refusals.map(refusal => refusal.kind)).to.deep.equal(['revoked']);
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
