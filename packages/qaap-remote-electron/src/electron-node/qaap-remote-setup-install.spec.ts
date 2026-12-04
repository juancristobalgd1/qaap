// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { OS } from '@theia/core';
import { RemotePlatform } from '@theia/core/lib/node/remote/remote-cli-contribution';
import { RemoteExecResult } from '@theia/remote/lib/electron-node/remote-types';
import { RemotePosixScriptStrategy, RemoteSetupScriptService, RemoteWindowsScriptStrategy } from '@theia/remote/lib/electron-node/setup/remote-setup-script-service';
import { expect } from 'chai';
import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QAAP_INSTALLED_MARKER, QAAP_REMOTE_NODE_FOLDER, QAAP_WINDOWS_SERVER_UNSUPPORTED, QaapRemoteSetupService } from './qaap-remote-setup-service';

const linux: RemotePlatform = { os: OS.Type.Linux, arch: 'x64' };

/** Stands in for the SSH server: every command runs in a local POSIX shell, `copy` is a file copy, and each call is recorded. */
class LocalShellConnection {
    readonly commands: string[] = [];
    readonly copies: string[] = [];
    remotePort = 0;
    exec(command: string): Promise<RemoteExecResult> {
        this.commands.push(command);
        return new Promise(resolve => {
            execFile('sh', ['-c', command], (error, stdout, stderr) => resolve({ stdout, stderr: error && !stderr ? String(error.message) : stderr }));
        });
    }
    async copy(localPath: string, remotePath: string): Promise<void> {
        this.copies.push(remotePath);
        fs.copyFileSync(localPath, remotePath);
    }
}

class TestSetupService extends QaapRemoteSetupService {
    started: Array<{ remotePath: string; nodeDir: string }> = [];
    system: RemotePlatform = linux;
    protected override async detectRemotePlatform(): Promise<RemotePlatform> {
        return this.system;
    }
    protected override async startApplication(_connection: never, _platform: RemotePlatform, remotePath: string, nodeDir: string): Promise<number> {
        this.started.push({ remotePath, nodeDir });
        return 4242;
    }
    newBuild(): void {
        this.remoteBuildId = undefined;
    }
}

describe('qaap remote setup: shared Node.js and atomic installs', function (): void {

    before(function (): void {
        if (process.platform === 'win32') {
            this.skip(); // the scripts run in a POSIX shell with the system `tar`
        }
    });

    let root: string;
    let home: string;
    let project: string;
    let service: TestSetupService;
    let connection: LocalShellConnection;
    let reports: string[];
    let nodeDownloads: number;
    /** When set, the next application upload is not a valid archive. */
    let corruptNextApplicationUpload: boolean;

    const write = (file: string, content: string): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    };

    const appFolder = (): string => path.join(home, `.${(service as unknown as { getRemoteAppName(): string }).getRemoteAppName()}`);
    const nodeFolder = (): string => path.join(home, QAAP_REMOTE_NODE_FOLDER, 'node-v1-linux-x64');
    const setup = (): ReturnType<TestSetupService['setup']> => service.setup({ connection: connection as never, report: message => reports.push(message) });

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-install-')));
        home = path.join(root, 'home');
        fs.mkdirSync(home);
        project = path.join(root, 'app');
        write(path.join(project, 'lib', 'backend', 'main.js'), 'build one');
        connection = new LocalShellConnection();
        reports = [];
        nodeDownloads = 0;
        corruptNextApplicationUpload = false;

        const scriptService = Object.assign(new RemoteSetupScriptService(), {
            windowsStrategy: new RemoteWindowsScriptStrategy(),
            posixStrategy: new RemotePosixScriptStrategy()
        });
        scriptService.home = () => `echo "${home}"`;

        service = new TestSetupService();
        Object.assign(service, {
            scriptService,
            applicationPackage: { pck: { name: '@theia/example-electron', version: '1.73.0' }, projectPath: project },
            cliContributions: { getContributions: () => [] },
            nodeSetupService: {
                getNodeFileName: () => 'node-v1-linux-x64.tar.gz',
                getNodeDirectoryName: () => 'node-v1-linux-x64',
                downloadNode: async () => {
                    nodeDownloads++;
                    const staged = path.join(root, `node-download-${nodeDownloads}`);
                    write(path.join(staged, 'node-v1-linux-x64', 'bin', 'node'), '#!/bin/sh');
                    const archive = path.join(root, `node-${nodeDownloads}.tar`);
                    execFileSync('tar', ['-cf', archive, '-C', staged, 'node-v1-linux-x64']);
                    return archive;
                }
            },
            copyService: {
                copyToRemote: async (remote: LocalShellConnection, _platform: RemotePlatform, destination: string) => {
                    const archive = path.join(root, 'app.tar');
                    if (corruptNextApplicationUpload) {
                        corruptNextApplicationUpload = false;
                        // A .tar.gz cut short, as an interrupted upload leaves it (Theia uploads a gzipped tar). A plain tar
                        // would not do: GNU tar extracts a tar cut inside a header without an error, bsdtar does not.
                        execFileSync('tar', ['-czf', archive, '-C', project, 'lib']);
                        const whole = fs.readFileSync(archive);
                        fs.writeFileSync(archive, whole.subarray(0, Math.floor(whole.length / 2)));
                    } else {
                        const built = path.join(root, 'built');
                        fs.rmSync(built, { recursive: true, force: true });
                        write(path.join(built, 'package.json'), '{}');
                        write(path.join(built, 'lib', 'backend', 'main.js'), fs.readFileSync(path.join(project, 'lib', 'backend', 'main.js'), 'utf8'));
                        write(path.join(built, 'lib', 'frontend', 'bundle.js.br'), 'br');
                        write(path.join(built, '.hidden-entry'), 'hidden');
                        execFileSync('tar', ['-cf', archive, '-C', built, 'package.json', 'lib', '.hidden-entry']);
                    }
                    await remote.copy(archive, destination);
                }
            }
        });
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('installs Node.js under a folder shared by every build and the application with a marker, and starts it from there', async () => {
        const result = await setup();

        expect(reports).to.deep.equal([
            'Identifying remote system...',
            'Downloading and installing Node.js on remote...',
            'Installing application on remote...',
            'Starting application on remote...'
        ]);
        expect(fs.existsSync(path.join(nodeFolder(), 'bin', 'node'))).to.equal(true);
        expect(fs.existsSync(path.join(nodeFolder(), QAAP_INSTALLED_MARKER))).to.equal(true);
        expect(fs.readFileSync(path.join(appFolder(), 'lib', 'backend', 'main.js'), 'utf8')).to.equal('build one');
        expect(fs.readFileSync(path.join(appFolder(), 'lib', 'frontend', 'bundle.js.br'), 'utf8')).to.equal('br');
        expect(fs.readFileSync(path.join(appFolder(), '.hidden-entry'), 'utf8')).to.equal('hidden');
        expect(fs.existsSync(path.join(appFolder(), QAAP_INSTALLED_MARKER))).to.equal(true);
        // Nothing is left behind: no staging folder, no archive.
        expect(fs.readdirSync(appFolder()).filter(name => name.startsWith('.staging-'))).to.deep.equal([]);
        expect(fs.readdirSync(path.join(home, QAAP_REMOTE_NODE_FOLDER))).to.deep.equal(['node-v1-linux-x64']);
        // The backend starts in the build's folder with the shared Node.js, and the result points at them.
        expect(service.started).to.deep.equal([{ remotePath: appFolder(), nodeDir: nodeFolder() }]);
        expect(result).to.deep.equal({ applicationDirectory: path.join(appFolder(), 'lib'), nodeDirectory: nodeFolder() });
        expect(connection.remotePort).to.equal(4242);
    });

    it('runs its commands with quoted paths inside sh -c, and uploads the archives into a staging folder', async () => {
        await setup();

        const scripts = connection.commands.filter(command => command.startsWith('sh -c '));
        expect(scripts.length).to.be.greaterThan(2);
        for (const command of connection.commands) {
            if (command.includes(home)) {
                expect(command, command).to.contain(`"${home}`);
            }
        }
        // The files belong to the login that unpacks them: a root login would otherwise keep the archive's uid (1000 in
        // Node.js's tarball), and the backend then refuses Node's `bin` as untrusted (npm "not available").
        const install = scripts.filter(command => command.includes('tar --no-same-owner -xf'));
        expect(install).to.have.length(2);
        expect(scripts.filter(command => / -xf /.test(command) && !command.includes('--no-same-owner'))).to.deep.equal([]);
        expect(install[0]).to.contain(`mv "${path.join(home, QAAP_REMOTE_NODE_FOLDER)}/.staging-`);
        expect(install[0]).to.contain(`/node-v1-linux-x64" "${nodeFolder()}"`);
        expect(install[1]).to.contain(`touch "${path.join(appFolder(), QAAP_INSTALLED_MARKER)}"`);
        // Both uploads go to a staging folder, never to the final location.
        expect(connection.copies).to.have.length(2);
        expect(connection.copies[0]).to.match(/\/\.qaap-remote-node\/\.staging-[0-9a-z]+\/node-v1-linux-x64\.tar\.gz$/);
        expect(connection.copies[1]).to.match(/\/\.staging-[0-9a-z]+\/[^/]+-remote\.tar$/);
    });

    it('uploads nothing when the same build is opened again', async () => {
        await setup();
        const uploads = connection.copies.length;
        reports = [];

        await setup();

        expect(connection.copies).to.have.length(uploads);
        expect(nodeDownloads).to.equal(1);
        expect(reports).to.deep.equal(['Identifying remote system...', 'Starting application on remote...']);
        expect(service.started).to.have.length(2);
    });

    it('reuses Node.js for a new build and uploads only the application', async () => {
        await setup();
        const firstApp = appFolder();
        write(path.join(project, 'lib', 'backend', 'main.js'), 'the second build is longer');
        service.newBuild();
        connection.copies.length = 0;
        reports = [];

        await setup();

        expect(appFolder()).to.not.equal(firstApp);
        expect(nodeDownloads).to.equal(1);
        expect(connection.copies).to.have.length(1);
        expect(connection.copies[0]).to.match(/-remote\.tar$/);
        expect(reports).to.not.include('Downloading and installing Node.js on remote...');
        expect(reports).to.include('Installing application on remote...');
        expect(fs.readFileSync(path.join(appFolder(), 'lib', 'backend', 'main.js'), 'utf8')).to.equal('the second build is longer');
        // The Node.js the second build starts with is the one the first build uploaded.
        expect(service.started[1].nodeDir).to.equal(nodeFolder());
    });

    it('installs again an application folder that has lib but no marker (an unpack that stopped half way)', async () => {
        fs.mkdirSync(path.join(home, QAAP_REMOTE_NODE_FOLDER), { recursive: true });
        await setup();
        // The folder of an earlier attempt: lib exists, the marker never got written, a stale file is in it.
        fs.rmSync(path.join(appFolder(), QAAP_INSTALLED_MARKER));
        write(path.join(appFolder(), 'lib', 'stale-file.js'), 'half written');
        connection.copies.length = 0;

        await setup();

        expect(connection.copies).to.have.length(1);
        expect(fs.existsSync(path.join(appFolder(), 'lib', 'stale-file.js'))).to.equal(false);
        expect(fs.readFileSync(path.join(appFolder(), 'lib', 'backend', 'main.js'), 'utf8')).to.equal('build one');
        expect(fs.existsSync(path.join(appFolder(), QAAP_INSTALLED_MARKER))).to.equal(true);
    });

    it('installs Node.js again when its folder has no marker', async () => {
        await setup();
        fs.rmSync(path.join(nodeFolder(), QAAP_INSTALLED_MARKER));
        fs.rmSync(path.join(nodeFolder(), 'bin', 'node'));

        await setup();

        expect(nodeDownloads).to.equal(2);
        expect(fs.existsSync(path.join(nodeFolder(), 'bin', 'node'))).to.equal(true);
        expect(fs.existsSync(path.join(nodeFolder(), QAAP_INSTALLED_MARKER))).to.equal(true);
    });

    it('leaves no marker and no staging folder when the unpack fails, and the next attempt installs', async () => {
        corruptNextApplicationUpload = true;

        let failure: Error | undefined;
        try {
            await setup();
        } catch (error) {
            failure = error as Error;
        }

        expect(failure?.message).to.contain('Failed to install on the remote system');
        expect(fs.existsSync(path.join(appFolder(), QAAP_INSTALLED_MARKER))).to.equal(false);
        expect(fs.existsSync(path.join(appFolder(), 'lib'))).to.equal(false);
        expect(fs.readdirSync(appFolder()).filter(name => name.startsWith('.staging-'))).to.deep.equal([]);
        expect(service.started).to.deep.equal([]);
        // Node.js had finished: it is not uploaded again.
        expect(nodeDownloads).to.equal(1);

        await setup();

        expect(fs.existsSync(path.join(appFolder(), QAAP_INSTALLED_MARKER))).to.equal(true);
        expect(fs.readFileSync(path.join(appFolder(), 'lib', 'backend', 'main.js'), 'utf8')).to.equal('build one');
        expect(nodeDownloads).to.equal(1);
        expect(service.started).to.have.length(1);
    });

    it('installs again over an install marked by an older marker (one unpacked with the archive\'s owners)', async () => {
        await setup();
        for (const folder of [nodeFolder(), appFolder()]) {
            fs.renameSync(path.join(folder, QAAP_INSTALLED_MARKER), path.join(folder, '.qaap-installed'));
        }
        const uploads = connection.copies.length;

        await setup();

        expect(connection.copies.length - uploads).to.equal(2);
        expect(fs.existsSync(path.join(nodeFolder(), QAAP_INSTALLED_MARKER))).to.equal(true);
        expect(fs.existsSync(path.join(appFolder(), QAAP_INSTALLED_MARKER))).to.equal(true);
    });

    it('removes staging folders abandoned long ago, and only those', async () => {
        const staleFolder = path.join(home, QAAP_REMOTE_NODE_FOLDER, '.staging-old');
        const liveFolder = path.join(home, QAAP_REMOTE_NODE_FOLDER, '.staging-live');
        write(path.join(staleFolder, 'file'), 'x');
        write(path.join(liveFolder, 'file'), 'x');
        const longAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
        fs.utimesSync(staleFolder, longAgo, longAgo);

        await setup();

        expect(fs.existsSync(staleFolder)).to.equal(false);
        expect(fs.existsSync(liveFolder)).to.equal(true);
    });

    it('refuses a path that cannot be put safely between quotes', () => {
        const quote = (value: string): string => (service as unknown as { quoteRemotePath(path: string): string }).quoteRemotePath(value);
        expect(quote('/home/u/.qaap-remote-node')).to.equal('"/home/u/.qaap-remote-node"');
        for (const bad of ['/home/a"b', '/home/a\'b', '/home/$HOME', '/home/`id`', '/home/a\\b', '/home/a\nb']) {
            expect(() => quote(bad), bad).to.throw('not supported');
        }
    });

    it('refuses a Windows server before it uploads anything: its backend cannot be given the connection token', async () => {
        service.system = { os: OS.Type.Windows, arch: 'x64' };

        let failure: Error | undefined;
        try {
            await setup();
        } catch (error) {
            failure = error as Error;
        }

        expect(failure?.message).to.equal(QAAP_WINDOWS_SERVER_UNSUPPORTED);
        expect(connection.commands).to.deep.equal([]);
        expect(connection.copies).to.deep.equal([]);
        expect(service.started).to.deep.equal([]);
    });
});
