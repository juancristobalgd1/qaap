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
import { QAAP_REMOTE_BACKEND_HOSTNAME, QAAP_REMOTE_LISTENING_REGEX, QaapRemoteSetupService, qaapRemoteBackendArgs, qaapRemoteBackendEnvPrefix } from './qaap-remote-setup-service';

/** Exposes the protected `startApplication` and records the command the setup would run on the server. */
class TestSetupService extends QaapRemoteSetupService {
    appName(): string {
        return this.getRemoteAppName();
    }
    start(connection: FakeConnection, platform: RemotePlatform): Promise<number> {
        return this.startApplication(connection as never, platform, '/home/u/.app-remote', '/home/u/.app-remote/node-v22-linux-x64');
    }
}

class FakeConnection {
    remotePort = 0;
    command = '';
    args: string[] = [];
    constructor(readonly stdout: string) { }
    async execPartial(command: string, tester: RemoteExecTester, args: string[]): Promise<RemoteExecResult> {
        this.command = command;
        this.args = args;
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
        expect(connection.command).to.equal('cd "/home/u/.app-remote";PATH="/home/u/.app-remote/node-v22-linux-x64/bin:$PATH" QAAP_SKIP_AUTH=1 QAAP_DESKTOP=1 QAAP_REMOTE_BACKEND=1 /home/u/.app-remote/node-v22-linux-x64/bin/node');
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
