// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OS } from '@theia/core';
import { RemotePlatform } from '@theia/core/lib/node/remote/remote-cli-contribution';
import { expect } from 'chai';
import { RemoteExecResult, RemoteExecTester } from '@theia/remote/lib/electron-node/remote-types';
import { QaapRemoteConnectionCredentials } from './qaap-remote-connection-credentials';
import {
    QAAP_REMOTE_BACKEND_HOSTNAME, QAAP_REMOTE_LISTENING_REGEX, QAAP_WINDOWS_SERVER_UNSUPPORTED, QaapRemoteSetupService, qaapRemoteBackendArgs, qaapRemoteBackendEnvPrefix
} from './qaap-remote-setup-service';

/** Exposes the protected `startApplication` and records the command the setup would run on the server. */
class TestSetupService extends QaapRemoteSetupService {
    appName(): string {
        return this.getRemoteAppName();
    }
    start(connection: FakeConnection, platform: RemotePlatform): Promise<number> {
        return this.startApplication(connection as never, platform, '/home/u/.app-remote', '/home/u/.app-remote/node-v22-linux-x64');
    }
}

/** Records, in order, every call the setup makes to the server: the commands it runs, the files it uploads and the backend it starts. */
class FakeConnection {
    remotePort = 0;
    command = '';
    args: string[] = [];
    /** Every `exec` command, and every `copy`/`execPartial` in the order they happened. */
    readonly events: string[] = [];
    readonly commands: string[] = [];
    readonly copies: Array<{ content: unknown; remotePath: string }> = [];
    /** What `exec` prints; the setup looks for its OK marker in it. */
    execStdout = 'QAAP_INSTALL_OK\n';
    connectionCredentials: QaapRemoteConnectionCredentials | undefined;
    constructor(readonly stdout: string) { }
    async exec(command: string): Promise<RemoteExecResult> {
        this.commands.push(command);
        this.events.push(`exec ${command}`);
        return { stdout: this.execStdout, stderr: '' };
    }
    async copy(content: unknown, remotePath: string): Promise<void> {
        this.copies.push({ content, remotePath });
        this.events.push(`copy ${remotePath}`);
    }
    async execPartial(command: string, tester: RemoteExecTester, args: string[]): Promise<RemoteExecResult> {
        this.command = command;
        this.args = args;
        this.events.push('execPartial');
        const result = { stdout: this.stdout, stderr: this.stdout };
        // The real implementation resolves once the tester matches.
        tester(result.stdout, result.stderr);
        return result;
    }
}

function createService(extraCliArgs: string[] = []): TestSetupService {
    const service = new TestSetupService();
    Object.assign(service, {
        scriptService: {
            joinPath: (_platform: RemotePlatform, ...segments: string[]) => segments.join('/'),
            exec: () => 'powershell'
        },
        cliContributions: {
            getContributions: () => [{ enhanceArgs: async () => extraCliArgs }]
        }
    });
    return service;
}

const linux: RemotePlatform = { os: OS.Type.Linux, arch: 'x64' };

describe('qaap remote setup service', () => {

    it('starts the remote backend on the loopback interface, never 0.0.0.0', async () => {
        const connection = new FakeConnection('Theia app listening on http://127.0.0.1:41234.\n');
        const port = await createService(['--remote-auto-shutdown']).start(connection, linux);
        expect(port).to.equal(41234);
        expect(connection.args).to.include('--hostname=127.0.0.1');
        expect(connection.args.join(' ')).to.not.contain('0.0.0.0');
        expect(connection.args).to.include('--port=0');
        expect(connection.args).to.include('--remote');
        expect(connection.args).to.include('--remote-auto-shutdown');
        expect(connection.args[0]).to.equal('/home/u/.app-remote/lib/backend/main.js');
        expect(connection.command).to.match(new RegExp('^cd "/home/u/\\.app-remote";PATH="/home/u/\\.app-remote/node-v22-linux-x64/bin:\\$PATH" '
            + 'QAAP_SKIP_AUTH=1 QAAP_DESKTOP=1 QAAP_REMOTE_BACKEND=1 QAAP_REMOTE_TOKEN_FILE="/home/u/\\.app-remote/\\.qaap-connection/qaap-remote-[0-9a-f]{16}" '
            + '/home/u/\\.app-remote/node-v22-linux-x64/bin/node$'));
    });

    describe('connection token (the remote backend refuses requests without it)', () => {

        const SECRET = /[0-9a-f]{64}/;

        it('writes the token to a private file BEFORE the backend starts, and never puts it in a command line or the environment', async () => {
            const connection = new FakeConnection('Theia app listening on http://127.0.0.1:41234.\n');
            await createService().start(connection, linux);

            expect(connection.copies).to.have.length(1);
            const credentials = QaapRemoteConnectionCredentials.parse((connection.copies[0].content as Buffer).toString('utf8'));
            expect(credentials, 'the uploaded file holds valid credentials').to.not.equal(undefined);
            expect(connection.connectionCredentials, 'kept on the connection, where the provider reads it').to.deep.equal(credentials);

            // No command, argument or environment assignment contains the token (a command line is readable by every user of the server).
            const everythingSent = [...connection.commands, connection.command, ...connection.args].join('\n');
            expect(everythingSent).to.not.contain(credentials!.token);
            expect(everythingSent).to.not.match(SECRET);
            // It is a PATH that goes in the environment, and that file is where the backend finds the credentials.
            const file = connection.copies[0].remotePath;
            expect(file).to.equal(`/home/u/.app-remote/.qaap-connection/${credentials!.cookieName}`);
            expect(connection.command).to.contain(`QAAP_REMOTE_TOKEN_FILE="${file}"`);
        });

        it('makes the folder private (0700, under umask 077) before the file goes in, and the file 0600 after, all before starting', async () => {
            const connection = new FakeConnection('Theia app listening on http://127.0.0.1:41234.\n');
            await createService().start(connection, linux);

            const copyAt = connection.events.findIndex(event => event.startsWith('copy '));
            const folderAt = connection.events.findIndex(event => event.includes('umask 077') && event.includes('chmod 700 "/home/u/.app-remote/.qaap-connection"'));
            const fileAt = connection.events.findIndex(event => event.includes('chmod 600 "/home/u/.app-remote/.qaap-connection/qaap-remote-'));
            const startAt = connection.events.indexOf('execPartial');
            expect(folderAt, 'the folder is made private').to.be.greaterThan(-1);
            expect(folderAt).to.be.lessThan(copyAt);
            expect(copyAt).to.be.lessThan(fileAt);
            expect(fileAt).to.be.lessThan(startAt);
        });

        it('makes a new token for each connection, and keeps the same one when the same connection starts again', async () => {
            const first = new FakeConnection('Theia app listening on http://127.0.0.1:41234.\n');
            const second = new FakeConnection('Theia app listening on http://127.0.0.1:41234.\n');
            const service = createService();
            await service.start(first, linux);
            await service.start(second, linux);
            const tokens = [first, second].map(connection => QaapRemoteConnectionCredentials.parse((connection.copies[0].content as Buffer).toString('utf8'))!);
            expect(tokens[0].token).to.not.equal(tokens[1].token);
            expect(tokens[0].cookieName).to.not.equal(tokens[1].cookieName);
            expect(tokens[0].token).to.match(SECRET);
            await service.start(first, linux);
            expect(QaapRemoteConnectionCredentials.parse((first.copies[1].content as Buffer).toString('utf8'))).to.deep.equal(tokens[0]);
        });

        it('does not start the backend when the private folder cannot be made', async () => {
            const connection = new FakeConnection('Theia app listening on http://127.0.0.1:41234.\n');
            connection.execStdout = '';
            let failure: Error | undefined;
            try {
                await createService().start(connection, linux);
            } catch (error) {
                failure = error as Error;
            }
            expect(failure?.message).to.contain('connection token');
            expect(connection.events).to.not.include('execPartial');
            expect(connection.copies).to.deep.equal([]);
        });

        it('removes the file when the backend does not start (it never read it)', async () => {
            const connection = new FakeConnection('Theia app listening on http://0.0.0.0:41234.\n');
            try {
                await createService().start(connection, linux);
            } catch {
                // expected
            }
            expect(connection.commands[connection.commands.length - 1]).to.match(/^rm -f "\/home\/u\/\.app-remote\/\.qaap-connection\/qaap-remote-[0-9a-f]{16}"$/);
        });

        it('refuses a Windows server: nothing is started without the token', async () => {
            const connection = new FakeConnection('Theia app listening on http://127.0.0.1:41234.\n');
            let failure: Error | undefined;
            try {
                await createService().start(connection, { os: OS.Type.Windows, arch: 'x64' });
            } catch (error) {
                failure = error as Error;
            }
            expect(failure?.message).to.equal(QAAP_WINDOWS_SERVER_UNSUPPORTED);
            expect(connection.events).to.deep.equal([]);
        });

        it('leaves the token file out of the prefix on Windows and without a path', () => {
            expect(qaapRemoteBackendEnvPrefix({ os: OS.Type.Windows, arch: 'x64' }, undefined, '/x')).to.equal('');
            expect(qaapRemoteBackendEnvPrefix(linux)).to.not.contain('QAAP_REMOTE_TOKEN_FILE');
        });
    });

    it('starts the remote backend in the single-user desktop mode, so the remote window has no GitHub sign-in gate', async () => {
        const connection = new FakeConnection('Theia app listening on http://127.0.0.1:41234.\n');
        await createService().start(connection, linux);
        expect(connection.command).to.contain('QAAP_SKIP_AUTH=1 ');
        expect(connection.command).to.contain('QAAP_DESKTOP=1 ');
        expect(connection.command).to.contain('QAAP_REMOTE_BACKEND=1 ');
        // The variables go to the node process only, after the `cd`.
        expect(connection.command.indexOf('QAAP_SKIP_AUTH')).to.be.greaterThan(connection.command.indexOf(';'));
        expect(qaapRemoteBackendEnvPrefix({ os: OS.Type.Windows, arch: 'x64' })).to.equal('');
        // The uploaded Node.js (and its npm, for the agent installer) goes first on PATH; an unsafe path is left out.
        expect(qaapRemoteBackendEnvPrefix(linux, '/home/u/.qaap-remote-node/node-v22/bin')).to.match(/^PATH="\/home\/u\/\.qaap-remote-node\/node-v22\/bin:\$PATH" /);
        expect(qaapRemoteBackendEnvPrefix(linux, '/home/u/$(rm -rf ~)/bin')).to.not.contain('PATH=');
    });

    it('asks for the port of a previous connection when one is set', async () => {
        const connection = new FakeConnection('Theia app listening on http://127.0.0.1:5000.\n');
        connection.remotePort = 5000;
        await createService().start(connection, linux);
        expect(connection.args).to.include('--port=5000');
    });

    it('fails when the backend reports listening on another address', async () => {
        const connection = new FakeConnection('Theia app listening on http://0.0.0.0:41234.\n');
        let failure: Error | undefined;
        try {
            await createService().start(connection, linux);
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('Could not start remote system');
    });

    describe('platform check (before anything is uploaded)', () => {

        /** Answers the `uname` calls of the real `detectRemotePlatform`. */
        function detect(uname: { s: string; m: string }): Promise<RemotePlatform> {
            const connection = {
                exec: async (command: string) => ({
                    stdout: command === 'uname -s' ? uname.s + '\n' : uname.m + '\n',
                    stderr: ''
                })
            };
            return (createService() as unknown as { detectRemotePlatform(c: unknown): Promise<RemotePlatform> }).detectRemotePlatform(connection);
        }

        it('accepts linux-x64', async () => {
            expect(await detect({ s: 'Linux', m: 'x86_64' })).to.deep.equal({ os: OS.Type.Linux, arch: 'x64' });
        });

        it('accepts the macOS architectures Theia publishes', async () => {
            expect((await detect({ s: 'Darwin', m: 'arm64' })).arch).to.equal('arm64');
            expect((await detect({ s: 'Darwin', m: 'x86_64' })).arch).to.equal('x64');
        });

        it('refuses linux-arm64 with the reason, since Theia publishes no native-dependencies asset for it', async () => {
            let failure: Error | undefined;
            try {
                await detect({ s: 'Linux', m: 'aarch64' });
            } catch (error) {
                failure = error as Error;
            }
            expect(failure?.message).to.contain('linux-arm64');
            expect(failure?.message).to.contain('native dependencies');
            expect(failure?.message).to.contain('linux-x64');
        });
    });

    it('builds the start arguments from one place', () => {
        expect(QAAP_REMOTE_BACKEND_HOSTNAME).to.equal('127.0.0.1');
        expect(qaapRemoteBackendArgs(undefined)).to.deep.equal(['--hostname=127.0.0.1', '--port=0', '--remote']);
        expect(qaapRemoteBackendArgs(7)).to.deep.equal(['--hostname=127.0.0.1', '--port=7', '--remote']);
    });

    it('reads the port from the loopback listening line and ignores other output', () => {
        expect(QAAP_REMOTE_LISTENING_REGEX.exec('noise\nTheia app listening on http://127.0.0.1:8080.\n')?.[1]).to.equal('8080');
        expect(QAAP_REMOTE_LISTENING_REGEX.test('listening on http://[::1]:8080')).to.equal(false);
        expect(QAAP_REMOTE_LISTENING_REGEX.test('listening on http://localhost:8080')).to.equal(false);
    });

    describe('remote application folder', () => {
        const withProject = (write: (backend: string) => void): TestSetupService => {
            const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-app-'));
            fs.mkdirSync(path.join(projectPath, 'lib', 'backend'), { recursive: true });
            write(path.join(projectPath, 'lib', 'backend', 'main.js'));
            const service = createService();
            Object.assign(service, { applicationPackage: { pck: { name: '@theia/example-electron', version: '1.73.0' }, projectPath } });
            return service;
        };

        it('names the folder after the local build, so a new build is uploaded again', () => {
            const first = withProject(file => fs.writeFileSync(file, 'one')).appName();
            expect(first).to.match(/^\.?theia-example-electron-1\.73\.0-[0-9a-f]{10}-remote$/);
            const second = withProject(file => fs.writeFileSync(file, 'a longer build')).appName();
            expect(second).to.not.equal(first);
        });

        it('falls back to Theia\'s name when the bundle cannot be read', () => {
            const service = createService();
            Object.assign(service, { applicationPackage: { pck: { name: '@theia/example-electron', version: '1.73.0' }, projectPath: '/nonexistent' } });
            expect(service.appName()).to.equal('theia-example-electron-1.73.0-remote');
        });
    });
});
