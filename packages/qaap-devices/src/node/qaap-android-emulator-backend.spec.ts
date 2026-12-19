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
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';
import {
    QaapAndroidEmulatorBackend,
    chooseSystemImage,
    renderAvdConfig,
    renderAvdIni
} from './qaap-android-emulator-backend';

function makeSdk(root: string, images: string[]): string {
    const sdk = path.join(root, 'sdk');
    for (const image of images) {
        fs.mkdirSync(path.join(sdk, 'system-images', image), { recursive: true });
    }
    fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
    fs.mkdirSync(path.join(sdk, 'emulator'), { recursive: true });
    fs.writeFileSync(path.join(sdk, 'platform-tools', 'adb'), '');
    fs.writeFileSync(path.join(sdk, 'emulator', 'emulator'), '');
    return sdk;
}

describe('QaapAndroidEmulatorBackend', () => {

    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-android-spec-'));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('chooses the newest API level, preferring Google Play, for the host architecture', () => {
        const sdk = makeSdk(root, [
            'android-36/google_apis_playstore/arm64-v8a',
            'android-36/google_apis/arm64-v8a',
            'android-35/google_apis_playstore/arm64-v8a',
            'android-36/google_apis_playstore/x86_64'
        ]);
        expect(chooseSystemImage(sdk, 'arm64')).to.deep.equal({ api: 36, platform: 'android-36', tag: 'google_apis_playstore', abi: 'arm64-v8a' });
        expect(chooseSystemImage(sdk, 'x64')).to.deep.equal({ api: 36, platform: 'android-36', tag: 'google_apis_playstore', abi: 'x86_64' });
    });

    it('returns undefined when no system image exists', () => {
        const sdk = makeSdk(root, []);
        expect(chooseSystemImage(sdk, 'arm64')).to.equal(undefined);
    });

    it('writes the owned AVD files with the expected keys and keeps an existing AVD', () => {
        const sdk = makeSdk(root, ['android-36/google_apis_playstore/arm64-v8a']);
        const avdHome = path.join(root, 'home', '.android', 'avd');
        const backend = new QaapAndroidEmulatorBackend();

        expect(backend.writeOwnedAvd(sdk, avdHome, 'arm64')).to.equal('Qaaq_Phone');

        const ini = fs.readFileSync(path.join(avdHome, 'Qaaq_Phone.ini'), 'utf8');
        expect(ini).to.contain('target=android-36');
        expect(ini).to.contain(`path=${path.join(avdHome, 'Qaaq_Phone.avd')}`);
        const config = fs.readFileSync(path.join(avdHome, 'Qaaq_Phone.avd', 'config.ini'), 'utf8');
        for (const line of [
            'AvdId=Qaaq_Phone',
            'abi.type=arm64-v8a',
            'hw.cpu.arch=arm64',
            'image.sysdir.1=system-images/android-36/google_apis_playstore/arm64-v8a/',
            'tag.id=google_apis_playstore',
            'hw.lcd.width=1080',
            'hw.lcd.height=2400',
            'hw.lcd.density=420',
            'hw.keyboard=yes',
            'hw.gpu.enabled=yes',
            'hw.gpu.mode=auto',
            'disk.dataPartition.size=6G',
            'hw.ramSize=2048',
            'PlayStore.enabled=true'
        ]) {
            expect(config.split('\n')).to.contain(line);
        }

        fs.writeFileSync(path.join(avdHome, 'Qaaq_Phone.avd', 'config.ini'), 'marker=kept\n');
        expect(backend.writeOwnedAvd(sdk, avdHome, 'arm64')).to.equal('Qaaq_Phone');
        expect(fs.readFileSync(path.join(avdHome, 'Qaaq_Phone.avd', 'config.ini'), 'utf8')).to.equal('marker=kept\n');
    });

    it('renders PlayStore.enabled=false and the display name for Google APIs images', () => {
        const config = renderAvdConfig({ api: 35, tag: 'google_apis', abi: 'x86_64' });
        expect(config).to.contain('PlayStore.enabled=false\n');
        expect(config).to.contain('tag.display=Google APIs\n');
        expect(renderAvdIni('/h/.android/avd', { api: 35, tag: 'google_apis', abi: 'x86_64' })).to.contain('target=android-35');
    });

    it('reports the SDK as unavailable with a detail when none is installed', async () => {
        const backend = new QaapAndroidEmulatorBackend();
        Object.assign(backend, {
            env: () => ({}),
            homeDirectory: () => path.join(root, 'empty-home'),
            platform: () => 'linux'
        });
        const status = await backend.status();
        expect(status.available).to.equal(false);
        expect(status.detail).to.contain('ANDROID_HOME');
    });

    it('uses ANDROID_HOME when it points at an SDK', async () => {
        const sdk = makeSdk(root, []);
        const backend = new QaapAndroidEmulatorBackend();
        Object.assign(backend, { env: () => ({ ANDROID_HOME: sdk }), homeDirectory: () => root, platform: () => 'darwin' });
        expect(backend.sdkRoot()).to.equal(sdk);
        expect((await backend.status()).available).to.equal(true);
    });

    it('does not run adb or emulator when the SDK is missing', async () => {
        const calls: string[] = [];
        const runner = {
            run: async (command: string) => { calls.push(command); return { exitCode: 0, stdout: '', stderr: '' }; },
            spawnDetached: async (command: string) => { calls.push(command); return 1; }
        };
        const backend = new QaapAndroidEmulatorBackend();
        Object.assign(backend, {
            runner: runner as unknown as QaapDeviceCommandRunner,
            env: () => ({}),
            homeDirectory: () => path.join(root, 'nothing'),
            platform: () => 'linux'
        });
        expect(await backend.list()).to.deep.equal([]);
        expect(calls).to.deep.equal([]);
    });
    it('finds minor-version platforms such as android-36.1 (what current SDK Managers install)', () => {
        const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-sdk-minor-'));
        fs.mkdirSync(path.join(sdk, 'system-images', 'android-36.1', 'google_apis_playstore', 'arm64-v8a'), { recursive: true });
        fs.mkdirSync(path.join(sdk, 'system-images', 'android-36', 'google_apis', 'arm64-v8a'), { recursive: true });
        const image = chooseSystemImage(sdk, 'arm64');
        expect(image).to.deep.equal({ api: 36.1, platform: 'android-36.1', tag: 'google_apis_playstore', abi: 'arm64-v8a' });
        expect(renderAvdConfig(image!)).to.contain('image.sysdir.1=system-images/android-36.1/google_apis_playstore/arm64-v8a/');
        fs.rmSync(sdk, { recursive: true, force: true });
    });
});
