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
import { QaapDeviceCommandResult, QaapDeviceCommandRunner } from './qaap-device-command-runner';
import { QaapIosSimulatorBackend, chooseRuntimeAndDeviceType } from './qaap-ios-simulator-backend';

const RUNTIMES = JSON.stringify({
    runtimes: [
        {
            identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-6', name: 'iOS 18.6', version: '18.6', isAvailable: true,
            supportedDeviceTypes: [{ name: 'iPhone 16', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16' }]
        },
        {
            identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-2', name: 'iOS 26.2', version: '26.2', isAvailable: true,
            supportedDeviceTypes: [
                { name: 'iPhone 17', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17' },
                { name: 'iPhone 17 Pro', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro' },
                { name: 'iPhone 17e', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17e' },
                { name: 'iPad Pro 13-inch', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro' },
                { name: 'iPhone 16', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16' }
            ]
        },
        {
            identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0', name: 'iOS 27.0', version: '27.0', isAvailable: false,
            supportedDeviceTypes: [{ name: 'iPhone 18', identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-18' }]
        }
    ]
});

interface FakeCall { readonly command: string; readonly args: readonly string[] }

/** Answers simctl calls from a table keyed by the joined args; records every call. */
class FakeRunner {
    readonly calls: FakeCall[] = [];
    constructor(private readonly answers: Record<string, Partial<QaapDeviceCommandResult>>) { }
    async run(command: string, args: readonly string[]): Promise<QaapDeviceCommandResult> {
        this.calls.push({ command, args });
        const answer = this.answers[args.join(' ')] ?? {};
        return { exitCode: answer.exitCode ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
    }
}

function backendWith(runner: FakeRunner, platform: NodeJS.Platform = 'darwin'): QaapIosSimulatorBackend {
    const backend = new QaapIosSimulatorBackend();
    Object.assign(backend, { runner: runner as unknown as QaapDeviceCommandRunner, platform: () => platform });
    return backend;
}

describe('QaapIosSimulatorBackend', () => {

    it('chooses the newest iOS runtime and the newest plain iPhone it supports', () => {
        expect(chooseRuntimeAndDeviceType(RUNTIMES)).to.deep.equal({
            runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-26-2',
            runtimeName: 'iOS 26.2',
            deviceTypeId: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17'
        });
    });

    it('returns undefined when no runtime has an iPhone', () => {
        expect(chooseRuntimeAndDeviceType(JSON.stringify({ runtimes: [] }))).to.equal(undefined);
        expect(chooseRuntimeAndDeviceType('garbage')).to.equal(undefined);
    });

    it('creates an owned simulator with the Qaaq name, runtime and device type', async () => {
        const runner = new FakeRunner({
            'simctl list runtimes -j': { stdout: RUNTIMES },
            'simctl create Qaaq iPhone com.apple.CoreSimulator.SimDeviceType.iPhone-17 com.apple.CoreSimulator.SimRuntime.iOS-26-2': { stdout: 'NEW-UDID\n' }
        });
        const device = await backendWith(runner).createOwned();
        expect(device).to.deep.include({ id: 'NEW-UDID', platform: 'ios', name: 'Qaaq iPhone', ownedByQaaq: true, booted: false });
        const createCall = runner.calls.find(call => call.args[1] === 'create');
        expect(createCall?.args).to.deep.equal([
            'simctl', 'create', 'Qaaq iPhone',
            'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
            'com.apple.CoreSimulator.SimRuntime.iOS-26-2'
        ]);
    });

    it('lists available iOS devices from simctl JSON', async () => {
        const devices = JSON.stringify({
            devices: {
                'com.apple.CoreSimulator.SimRuntime.iOS-26-2': [{ udid: 'U1', name: 'iPhone 17', state: 'Shutdown', isAvailable: true }]
            }
        });
        const runner = new FakeRunner({
            'simctl help': {},
            'simctl list devices available -j': { stdout: devices },
            'simctl list runtimes -j': { stdout: RUNTIMES }
        });
        const listed = await backendWith(runner).list();
        expect(listed.map(device => device.id)).to.deep.equal(['U1']);
        expect(listed[0].version).to.equal('iOS 26.2');
    });

    it('is unavailable off macOS without calling xcrun', async () => {
        const runner = new FakeRunner({});
        const status = await backendWith(runner, 'linux').status();
        expect(status.available).to.equal(false);
        expect(runner.calls).to.deep.equal([]);
    });

    it('treats "already booted" as success and waits with bootstatus', async () => {
        const runner = new FakeRunner({
            'simctl boot U1': { exitCode: 149, stderr: 'Unable to boot device in current state: Booted' },
            'simctl bootstatus U1 -b': {}
        });
        const result = await backendWith(runner).boot('U1');
        expect(result).to.deep.equal({ alreadyRunning: true });
        expect(runner.calls.map(call => call.args.join(' '))).to.deep.equal(['simctl boot U1', 'simctl bootstatus U1 -b']);
    });

    it('reports alreadyRunning false when simctl boot started the simulator', async () => {
        const runner = new FakeRunner({});
        const result = await backendWith(runner).boot('U1');
        expect(result).to.deep.equal({ alreadyRunning: false });
    });

    it('shuts down a simulator it started when the readiness wait fails', async () => {
        const runner = new FakeRunner({ 'simctl bootstatus U1 -b': { exitCode: 1, stderr: 'timed out' } });
        const error = await backendWith(runner).boot('U1').catch(reason => reason);
        expect(error.code).to.equal('failed');
        expect(runner.calls.map(call => call.args.join(' '))).to.include('simctl shutdown U1');
    });

    it('never shuts down a simulator that was already running, even when the readiness wait fails', async () => {
        const runner = new FakeRunner({
            'simctl boot U1': { exitCode: 149, stderr: 'Unable to boot device in current state: Booted' },
            'simctl bootstatus U1 -b': { exitCode: 1, stderr: 'timed out' }
        });
        const error = await backendWith(runner).boot('U1').catch(reason => reason);
        expect(error.code).to.equal('failed');
        expect(runner.calls.map(call => call.args.join(' '))).to.not.include('simctl shutdown U1');
    });

    it('never erases or deletes a device', async () => {
        const runner = new FakeRunner({ 'simctl shutdown U1': {} });
        await backendWith(runner).shutdown('U1');
        const verbs = runner.calls.map(call => call.args[1]);
        expect(verbs).to.deep.equal(['shutdown']);
    });

    it('lists user apps, launches, terminates and installs .app bundles through simctl', async () => {
        const plist = '{ "com.example.app" = { ApplicationType = User; CFBundleDisplayName = "Demo"; CFBundleIdentifier = "com.example.app"; }; }';
        const runner = new FakeRunner({
            'simctl listapps U1': { stdout: plist },
            'simctl launch U1 com.example.app': {},
            'simctl terminate U1 com.example.app': {},
            'simctl install U1 /tmp/Demo.app': {}
        });
        const backend = backendWith(runner);
        expect(await backend.listApps('U1')).to.deep.equal([{ id: 'com.example.app', name: 'Demo' }]);
        await backend.launchApp('U1', 'com.example.app');
        await backend.terminateApp('U1', 'com.example.app');
        await backend.installApp('U1', '/tmp/Demo.app');
        expect(runner.calls.map(call => call.args.join(' '))).to.deep.equal([
            'simctl listapps U1',
            'simctl launch U1 com.example.app',
            'simctl terminate U1 com.example.app',
            'simctl install U1 /tmp/Demo.app'
        ]);
    });
});
