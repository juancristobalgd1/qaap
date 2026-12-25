// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    computeAndroidH264Size,
    isSafeDeviceHostId,
    isSafeSshTarget,
    parseWmSizeOutput,
    quotePosixShellArg
} from '../common/qaap-device-parsers';
import { QaapDeviceCommandOptions, QaapDeviceCommandResult, QaapDeviceCommandRunner } from './qaap-device-command-runner';
import { QaapSshDeviceBackend } from './qaap-ssh-device-backend';

interface RecordedCall {
    readonly command: string;
    readonly args: readonly string[];
    readonly options: QaapDeviceCommandOptions;
}

class FakeRunner extends QaapDeviceCommandRunner {
    readonly calls: RecordedCall[] = [];
    handler: (command: string, args: readonly string[], options: QaapDeviceCommandOptions) => QaapDeviceCommandResult = () => ({
        exitCode: 0,
        stdout: '',
        stderr: ''
    });

    override async run(command: string, args: readonly string[], options: QaapDeviceCommandOptions = {}): Promise<QaapDeviceCommandResult> {
        this.calls.push({ command, args, options });
        return this.handler(command, args, options);
    }
}

class TestSshDeviceBackend extends QaapSshDeviceBackend {
    constructor(
        runner: QaapDeviceCommandRunner,
        private readonly customStorePath: string,
        private readonly customEnv: NodeJS.ProcessEnv = {}
    ) {
        super();
        (this as unknown as { runner: QaapDeviceCommandRunner }).runner = runner;
    }

    protected override storePath(): string {
        return this.customStorePath;
    }

    protected override env(): NodeJS.ProcessEnv {
        return this.customEnv;
    }
}

describe('QaapSshDeviceBackend and Android H.264 helpers', () => {
    let tempDir: string;
    let storeFile: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ssh-devices-spec-'));
        storeFile = path.join(tempDir, 'ssh-hosts.json');
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    describe('parsers and validators', () => {
        it('validates SSH targets strictly against option injection and shell metacharacters', () => {
            expect(isSafeSshTarget('mac-studio.local')).to.equal(true);
            expect(isSafeSshTarget('jc@192.168.1.20')).to.equal(true);
            expect(isSafeSshTarget('user_1@build-mac.example.com')).to.equal(true);
            expect(isSafeSshTarget('-oProxyCommand=evil')).to.equal(false);
            expect(isSafeSshTarget('jc@-evil')).to.equal(false);
            expect(isSafeSshTarget('jc@host; rm -rf /')).to.equal(false);
            expect(isSafeSshTarget('jc@host$(id)')).to.equal(false);
            expect(isSafeSshTarget('')).to.equal(false);
            expect(isSafeSshTarget('@host')).to.equal(false);
            expect(isSafeSshTarget('user@')).to.equal(false);
        });

        it('validates device host ids', () => {
            expect(isSafeDeviceHostId('mac-studio')).to.equal(true);
            expect(isSafeDeviceHostId('dev_box.1')).to.equal(true);
            expect(isSafeDeviceHostId('-bad')).to.equal(false);
            expect(isSafeDeviceHostId('bad host')).to.equal(false);
            expect(isSafeDeviceHostId('')).to.equal(false);
        });

        it('parses wm size output preferring Override over Physical', () => {
            expect(parseWmSizeOutput('Physical size: 1080x2400\n')).to.deep.equal({ width: 1080, height: 2400 });
            expect(parseWmSizeOutput('Physical size: 1080x2400\nOverride size: 720x1600\n')).to.deep.equal({ width: 720, height: 1600 });
            expect(parseWmSizeOutput('unexpected output')).to.equal(undefined);
        });

        it('computes 16-aligned Android H.264 stream sizes within maxEdge', () => {
            expect(computeAndroidH264Size(1080, 2400, 960)).to.deep.equal({ width: 432, height: 960 });
            expect(computeAndroidH264Size(1440, 3120, 960)).to.deep.equal({ width: 448, height: 960 });
            expect(computeAndroidH264Size(720, 1280, 960)).to.deep.equal({ width: 544, height: 960 });
            expect(computeAndroidH264Size(0, 100)).to.equal(undefined);
        });

        it('quotes POSIX shell arguments safely', () => {
            expect(quotePosixShellArg('plain-arg')).to.equal('plain-arg');
            expect(quotePosixShellArg("hello 'world'")).to.equal("'hello '\\''world'\\'''");
        });
    });

    it('adds, persists (0600), inventories and removes an SSH host with iOS and Android devices', async () => {
        const runner = new FakeRunner();
        const inventoryOut = [
            '===OS===',
            'Darwin',
            '===SIMCTL_OK===',
            '===SIMCTL_DEVICES===',
            JSON.stringify({
                devices: {
                    'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [
                        { udid: '11111111-2222-3333-4444-555555555555', name: 'iPhone 17 Pro', state: 'Booted', isAvailable: true }
                    ]
                }
            }),
            '===SIMCTL_RUNTIMES===',
            JSON.stringify({ runtimes: [{ identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-2', name: 'iOS 26.2' }] }),
            '===ANDROID_SDK===',
            '/Users/dev/Library/Android/sdk',
            '===AVDS===',
            'Pixel_9_API_36',
            '===ADB_DEVICES===',
            'List of devices attached',
            'emulator-5554\tdevice',
            '===AVD_MAP===',
            'emulator-5554=Pixel_9_API_36'
        ].join('\n');

        runner.handler = (_cmd, args) => {
            const remoteCmd = args[args.length - 1];
            if (remoteCmd === 'true') {
                return { exitCode: 0, stdout: '', stderr: '' };
            }
            return { exitCode: 0, stdout: inventoryOut, stderr: '' };
        };

        const backend = new TestSshDeviceBackend(runner, storeFile);
        const added = await backend.addHost({ label: 'Mac Studio', target: 'dev@mac-studio.local', port: 2222 });
        expect(added.config).to.deep.equal({
            id: 'mac-studio',
            label: 'Mac Studio',
            target: 'dev@mac-studio.local',
            port: 2222
        });
        expect(added.host.kind).to.equal('ssh');
        expect(added.host.target).to.equal('dev@mac-studio.local:2222');
        expect(added.host.platforms).to.deep.equal([
            { platform: 'ios', available: true },
            { platform: 'android', available: true }
        ]);
        if (process.platform !== 'win32') {
            expect(fs.statSync(storeFile).mode & 0o777).to.equal(0o600);
        }

        // Verify ssh command passes BatchMode=yes, port, and `--` before target.
        const firstCall = runner.calls[0];
        expect(firstCall.command).to.equal('ssh');
        expect(firstCall.args).to.include('BatchMode=yes');
        expect(firstCall.args).to.include('-p');
        expect(firstCall.args).to.include('2222');
        expect(firstCall.args[firstCall.args.indexOf('--') + 1]).to.equal('dev@mac-studio.local');

        const inv = await backend.inventoryHost(added.config);
        expect(inv.devices).to.have.lengthOf(2);
        expect(inv.devices[0]).to.deep.include({
            hostId: 'mac-studio',
            id: '11111111-2222-3333-4444-555555555555',
            platform: 'ios',
            booted: true
        });
        expect(inv.devices[1]).to.deep.include({
            hostId: 'mac-studio',
            id: 'Pixel_9_API_36',
            platform: 'android',
            booted: true,
            serial: 'emulator-5554'
        });

        const removed = await backend.removeHost('mac-studio');
        expect(removed).to.deep.equal({ removed: true, hostId: 'mac-studio' });
        expect(await backend.listHosts()).to.deep.equal([]);
    });

    it('rejects invalid host config and unreachable SSH hosts', async () => {
        const runner = new FakeRunner();
        runner.handler = () => ({ exitCode: 255, stdout: '', stderr: 'Permission denied (publickey)' });
        const backend = new TestSshDeviceBackend(runner, storeFile);

        let error: unknown;
        try {
            await backend.addHost({ id: 'local', label: 'Local', target: 'dev@host' });
        } catch (err) {
            error = err;
        }
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.include('local');

        error = undefined;
        try {
            await backend.addHost({ label: 'Unreachable', target: 'dev@offline.example' });
        } catch (err) {
            error = err;
        }
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.include('Permission denied');
    });

    it('loads hosts from QAAP_DEVICE_SSH_HOSTS env var (shorthand and JSON)', async () => {
        const runner = new FakeRunner();
        const backendShorthand = new TestSshDeviceBackend(runner, storeFile, {
            QAAP_DEVICE_SSH_HOSTS: 'mac1=jc@mac1.local:2222,linux1=dev@10.0.0.5'
        });
        const list1 = await backendShorthand.listHosts();
        expect(list1).to.deep.equal([
            { id: 'mac1', label: 'mac1', target: 'jc@mac1.local', port: 2222 },
            { id: 'linux1', label: 'linux1', target: 'dev@10.0.0.5' }
        ]);

        const backendJson = new TestSshDeviceBackend(runner, storeFile, {
            QAAP_DEVICE_SSH_HOSTS: JSON.stringify([{ id: 'remote-mac', label: 'Remote Mac', target: 'jc@remote.local' }])
        });
        const list2 = await backendJson.listHosts();
        expect(list2).to.deep.equal([{ id: 'remote-mac', label: 'Remote Mac', target: 'jc@remote.local' }]);
    });

    it('streams screenshots and sends Android/iOS inputs over SSH', async () => {
        const runner = new FakeRunner();
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        runner.handler = (_cmd, args, opts) => {
            const remote = args[args.length - 1];
            if (remote.includes('platform-tools/adb')) {
                if (opts.binary) {
                    return { exitCode: 0, stdout: pngBytes, stderr: '' };
                }
                return { exitCode: 0, stdout: '/Users/dev/Library/Android/sdk\n', stderr: '' };
            }
            return { exitCode: 0, stdout: opts.binary ? pngBytes : '', stderr: '' };
        };
        const backend = new TestSshDeviceBackend(runner, storeFile);
        const host = { id: 'mac-studio', label: 'Mac Studio', target: 'dev@mac-studio.local', androidSdkRoot: '/Users/dev/Library/Android/sdk' };
        const androidDevice = { hostId: 'mac-studio', id: 'Pixel_9', platform: 'android' as const, name: 'Pixel 9', booted: true, serial: 'emulator-5554', ownedByQaaq: false };

        const shot = await backend.screenshot(host, androidDevice, 'png');
        expect(shot.mimeType).to.equal('image/png');
        expect(shot.data.equals(pngBytes)).to.equal(true);

        await backend.input(host, androidDevice, { hostId: 'mac-studio', deviceId: 'Pixel_9', kind: 'tap', x: 0.5, y: 0.25 }, { width: 1080, height: 2400 });
        const lastCall = runner.calls[runner.calls.length - 1];
        expect(lastCall.args[lastCall.args.length - 1]).to.include('input tap 540 600');
    });
});
