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
import {
    isSafeAppId,
    isSafeDeviceId,
    isSafeDeviceUrl,
    parseAdbDevices,
    parseAdbPmPackagesOutput,
    parseSimctlDevicesJson,
    parseSimctlListAppsOutput,
    quoteForAdbShell,
    readImageSize,
    shellQuote,
    validateAgentDeviceArgs,
    validateInstallPackagePath,
    versionFromRuntimeIdentifier
} from './qaap-device-parsers';

const CWD = '/Users/dev/app';

describe('qaap-device-parsers', () => {

    describe('parseSimctlDevicesJson', () => {
        const devicesJson = JSON.stringify({
            devices: {
                'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [
                    { udid: 'AAA', name: 'iPhone 17', state: 'Booted', isAvailable: true },
                    { udid: 'BBB', name: 'Qaaq iPhone', state: 'Shutdown', isAvailable: true },
                    { udid: 'CCC', name: 'Broken', state: 'Shutdown', isAvailable: false }
                ],
                'com.apple.CoreSimulator.SimRuntime.watchOS-11-0': [
                    { udid: 'WWW', name: 'Apple Watch', state: 'Shutdown', isAvailable: true }
                ]
            }
        });
        const runtimesJson = JSON.stringify({
            runtimes: [{ identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-2', name: 'iOS 26.2' }]
        });

        it('keeps only available iOS devices, with version, booted state and ownership', () => {
            const devices = parseSimctlDevicesJson(devicesJson, runtimesJson);
            expect(devices.map(device => device.id)).to.deep.equal(['AAA', 'BBB']);
            expect(devices[0]).to.deep.include({ hostId: 'local', platform: 'ios', version: 'iOS 26.2', booted: true, ownedByQaaq: false });
            expect(devices[1]).to.deep.include({ booted: false, ownedByQaaq: true });
        });

        it('derives the version from the runtime identifier when no runtime list is given', () => {
            const devices = parseSimctlDevicesJson(devicesJson);
            expect(devices[0].version).to.equal('iOS 26.2');
        });

        it('returns an empty list for invalid JSON', () => {
            expect(parseSimctlDevicesJson('not json')).to.deep.equal([]);
        });

        it('derives runtime versions', () => {
            expect(versionFromRuntimeIdentifier('com.apple.CoreSimulator.SimRuntime.iOS-18-6')).to.equal('iOS 18.6');
            expect(versionFromRuntimeIdentifier('nonsense')).to.equal(undefined);
        });
    });

    describe('parseAdbDevices', () => {
        it('keeps only emulator serials and skips physical phones', () => {
            const text = [
                'List of devices attached',
                'emulator-5554\tdevice',
                'R58M123ABC\tdevice',
                'emulator-5556\toffline',
                '',
                ''
            ].join('\n');
            expect(parseAdbDevices(text)).to.deep.equal([
                { serial: 'emulator-5554', state: 'device' },
                { serial: 'emulator-5556', state: 'offline' }
            ]);
        });
    });

    describe('validateAgentDeviceArgs', () => {
        const expectOk = (args: unknown, cwd: string | undefined = CWD): void => {
            const result = validateAgentDeviceArgs(args, cwd);
            expect(result.ok, JSON.stringify(result)).to.equal(true);
        };
        const expectRefused = (args: unknown, cwd: string | undefined = CWD): void => {
            const result = validateAgentDeviceArgs(args, cwd);
            expect(result.ok).to.equal(false);
        };

        it('accepts ordinary commands and selectors-free refs', () => {
            expectOk(['press', '@e3', '--settle']);
            expectOk(['fill', '@e2', 'a;b', '--settle']);
            expectOk(['snapshot', '-i']);
            expectOk(['open', 'com.example.app']);
        });

        it('refuses forbidden flags, alone or with a value', () => {
            expectRefused(['press', '@e3', '--udid', 'X']);
            expectRefused(['press', '--udid=X', '@e3']);
            expectRefused(['snapshot', '--session=other']);
            expectRefused(['open', 'app', '--state-dir', '/tmp/x'], undefined);
        });

        it('refuses forbidden subcommands and flag-looking subcommands', () => {
            expectRefused(['boot']);
            expectRefused(['session', 'list']);
            expectRefused(['--help']);
            expectRefused([]);
        });

        it('refuses absolute paths outside cwd and accepts paths inside it', () => {
            expectRefused(['screenshot', '/etc/passwd']);
            expectOk(['screenshot', `${CWD}/shot.png`]);
            expectOk(['screenshot', 'shot.png']);
        });

        it('refuses ".." escapes and accepts ".." that stay inside cwd', () => {
            expectRefused(['screenshot', '../../secret.png']);
            expectRefused(['screenshot', '--out=../../secret.png']);
            expectRefused(['screenshot', `--out=${CWD}/../other.png`]);
            expectOk(['screenshot', 'a/../b.png']);
        });

        it('refuses home-relative and file: paths', () => {
            expectRefused(['screenshot', '~/x.png']);
            expectRefused(['open', 'file:///etc/hosts']);
        });

        it('checks the value of short options with a glued path and of --flag=/abs', () => {
            expectRefused(['screenshot', '-o/etc/passwd']);
            expectRefused(['screenshot', '-o../../x.png']);
            expectRefused(['screenshot', '--out=/etc/passwd']);
            expectOk(['screenshot', `-o${CWD}/shot.png`]);
            expectOk(['snapshot', '-i']);
        });

        it('refuses the expanded forbidden commands and close --shutdown', () => {
            for (const command of ['shutdown', 'daemon', 'plugins', 'batch', 'replay', 'test', 'install-from-source', 'install-source']) {
                expectRefused([command]);
            }
            expectRefused(['close', '--shutdown']);
            expectRefused(['close', '--shutdown=true']);
            expectOk(['close']);
        });

        it('refuses the added forbidden flags and any --provider/--lease prefix', () => {
            expectRefused(['open', 'app', '--remote-config', 'x.json']);
            expectRefused(['open', 'app', '--ios-simulator-device-set=/tmp/set']);
            expectRefused(['snapshot', '--session-lock', 'x']);
            expectRefused(['snapshot', '--provider-url=http://x']);
            expectRefused(['snapshot', '--lease-id', 'abc']);
        });

        it('refuses when cwd is missing for a path check', () => {
            expectRefused(['screenshot', '/tmp/x.png'], undefined);
        });

        it('checks argument types and sizes', () => {
            expectRefused('press');
            expectRefused([1, 2]);
            expectRefused(new Array(65).fill('a'));
            expectRefused(['press', 'x'.repeat(4001)]);
        });
    });

    describe('shell quoting', () => {
        it('single-quotes for POSIX shells', () => {
            expect(shellQuote('plain')).to.equal('\'plain\'');
            expect(shellQuote('it\'s $HOME; rm -rf')).to.equal('\'it\'\\\'\'s $HOME; rm -rf\'');
        });

        it('quotes each argument for adb shell', () => {
            expect(quoteForAdbShell('a b')).to.equal('\'a b\'');
        });
    });

    describe('isSafeDeviceId', () => {
        it('accepts UDIDs, AVD names and serials', () => {
            expect(isSafeDeviceId('5766B994-5500-4522-84F5-BD5BAC2B9630')).to.equal(true);
            expect(isSafeDeviceId('Qaaq_Phone')).to.equal(true);
            expect(isSafeDeviceId('emulator-5554')).to.equal(true);
        });

        it('refuses leading dashes, spaces, empty and overlong ids', () => {
            expect(isSafeDeviceId('-x')).to.equal(false);
            expect(isSafeDeviceId('a b')).to.equal(false);
            expect(isSafeDeviceId('')).to.equal(false);
            expect(isSafeDeviceId('a'.repeat(129))).to.equal(false);
            expect(isSafeDeviceId(undefined)).to.equal(false);
        });
    });

    describe('readImageSize', () => {
        it('reads PNG dimensions from IHDR', () => {
            const png = Buffer.alloc(24);
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
            png.writeUInt32BE(402, 16);
            png.writeUInt32BE(874, 20);
            expect(readImageSize(png)).to.deep.equal({ width: 402, height: 874 });
        });

        it('reads JPEG dimensions from the SOF0 segment after an APP0 segment', () => {
            const jpeg = Buffer.from([
                0xff, 0xd8,
                0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
                0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x2e, 0x04, 0xb0, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0x03, 0x11, 0x01
            ]);
            expect(readImageSize(jpeg)).to.deep.equal({ width: 1200, height: 814 });
        });

        it('returns undefined for other data', () => {
            expect(readImageSize(Buffer.from('hello world, not an image at all'))).to.equal(undefined);
        });
    });

    describe('apps & install parsers', () => {
        it('validates safe URLs and app ids', () => {
            expect(isSafeDeviceUrl('https://qaaq.dev/path?a=1')).to.equal(true);
            expect(isSafeDeviceUrl('myapp+dev://open/home')).to.equal(true);
            expect(isSafeDeviceUrl('no-scheme')).to.equal(false);
            expect(isSafeDeviceUrl('https://bad url')).to.equal(false);
            expect(isSafeDeviceUrl('https://bad\u0007url')).to.equal(false);

            expect(isSafeAppId('com.example.my-app_1')).to.equal(true);
            expect(isSafeAppId('-bad')).to.equal(false);
            expect(isSafeAppId('com.example; rm -rf /')).to.equal(false);
        });

        it('validates install package paths per platform', () => {
            expect(validateInstallPackagePath('/tmp/Build/MyApp.app', 'ios')).to.deep.equal({ ok: true, path: '/tmp/Build/MyApp.app' });
            expect(validateInstallPackagePath('/tmp/Build/MyApp.app/', 'ios')).to.deep.equal({ ok: true, path: '/tmp/Build/MyApp.app' });
            expect(validateInstallPackagePath('/tmp/Build/app-debug.apk', 'android')).to.deep.equal({ ok: true, path: '/tmp/Build/app-debug.apk' });
            expect(validateInstallPackagePath('/tmp/Build/app-debug.apk', 'ios').ok).to.equal(false);
            expect(validateInstallPackagePath('/tmp/Build/MyApp.app', 'android').ok).to.equal(false);
            expect(validateInstallPackagePath('relative/MyApp.app', 'ios').ok).to.equal(false);
            expect(validateInstallPackagePath('/tmp/../etc/MyApp.app', 'ios').ok).to.equal(false);
        });

        it('parses simctl listapps OpenStep plist and keeps only ApplicationType = User', () => {
            const plist = `{
                "com.apple.mobilesafari" = {
                    ApplicationType = System;
                    CFBundleDisplayName = Safari;
                    CFBundleIdentifier = "com.apple.mobilesafari";
                };
                "com.example.beta" = {
                    ApplicationType = User;
                    CFBundleDisplayName = "Beta App";
                    CFBundleIdentifier = "com.example.beta";
                    CFBundleShortVersionString = "2.1.0";
                    GroupContainers = {
                        "group.com.example" = "file:///tmp/group";
                    };
                    SBAppTags = ( "tag1" );
                };
                "com.example.alpha" = {
                    ApplicationType = User;
                    CFBundleName = Alpha;
                    CFBundleIdentifier = "com.example.alpha";
                };
            }`;
            expect(parseSimctlListAppsOutput(plist)).to.deep.equal([
                { id: 'com.example.alpha', name: 'Alpha' },
                { id: 'com.example.beta', name: 'Beta App', version: '2.1.0' }
            ]);
        });

        it('parses adb pm list packages -3 output', () => {
            const output = 'package:com.zeta.app\r\npackage:com.alpha.demo\npackage:com.zeta.app\nnoise line\n';
            expect(parseAdbPmPackagesOutput(output)).to.deep.equal([
                { id: 'com.alpha.demo', name: 'com.alpha.demo' },
                { id: 'com.zeta.app', name: 'com.zeta.app' }
            ]);
        });
    });
});
