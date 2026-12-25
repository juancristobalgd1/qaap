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
import { QaapDevice, QaapDeviceError } from '../common/qaap-device-protocol';
import { QaapAgentDeviceCli } from './qaap-agent-device-cli';
import { QaapDeviceCommandResult, QaapDeviceCommandRunner } from './qaap-device-command-runner';

const IOS_DEVICE: QaapDevice = {
    hostId: 'local', id: '5766B994-5500-4522-84F5-BD5BAC2B9630', platform: 'ios', name: 'iPhone 17', booted: true, ownedByQaaq: false
};
const ANDROID_DEVICE: QaapDevice = {
    hostId: 'local', id: 'Qaaq_Phone', platform: 'android', name: 'Qaaq Phone', booted: true, serial: 'emulator-5554', ownedByQaaq: true
};

function cliWith(calls: { args: readonly string[]; env?: Readonly<Record<string, string>> }[], stdout = 'ok'): QaapAgentDeviceCli {
    const runner = {
        run: async (_command: string, args: readonly string[], options?: { env?: Readonly<Record<string, string>> }): Promise<QaapDeviceCommandResult> => {
            calls.push({ args, env: options?.env });
            return { exitCode: 0, stdout, stderr: '' };
        }
    };
    const cli = new QaapAgentDeviceCli();
    Object.assign(cli, {
        runner: runner as unknown as QaapDeviceCommandRunner,
        stateDirectory: () => '/tmp/qaap-cli-spec-state'
    });
    return cli;
}

describe('QaapAgentDeviceCli', () => {

    it('resolves the bundled agent-device binary', () => {
        const bin = new QaapAgentDeviceCli().binPath();
        expect(bin).to.match(/agent-device[\\/]bin[\\/]agent-device\.mjs$/);
    });

    it('uses one session per device, named from a hash of the device id', () => {
        const cli = new QaapAgentDeviceCli();
        expect(cli.sessionName(IOS_DEVICE.id)).to.match(/^qaaq-[0-9a-f]{8}$/);
        expect(cli.sessionName(IOS_DEVICE.id)).to.equal(cli.sessionName(IOS_DEVICE.id));
        expect(cli.sessionName('other')).to.not.equal(cli.sessionName(IOS_DEVICE.id));
    });

    it('builds a quoted command pinned to the iOS device and its session', () => {
        const cli = cliWith([]);
        const command = cli.buildCommand(IOS_DEVICE);
        expect(command).to.contain('AGENT_DEVICE_STATE_DIR=\'/tmp/qaap-cli-spec-state\'');
        expect(command).to.contain('AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS=');
        expect(command).to.contain(`--platform ios --udid ${IOS_DEVICE.id} --session ${cli.sessionName(IOS_DEVICE.id)}`);
        expect(command).to.contain(`'${process.execPath}'`);
        expect(command).to.contain('AGENT_DEVICE_HOME=\'/tmp/qaap-cli-spec-state\'');
    });

    it('runs agent-device with a minimal environment: no tokens, no user config (AGENT_DEVICE_HOME is Qaaq\'s)', async () => {
        const saved = process.env.QAAP_CLI_SPEC_SECRET;
        process.env.QAAP_CLI_SPEC_SECRET = 'must-not-leak';
        try {
            const calls: { args: readonly string[]; env?: Readonly<Record<string, string>> }[] = [];
            const cli = cliWith(calls);
            await cli.run(IOS_DEVICE, ['snapshot'], undefined);
            const env = calls[0].env ?? {};
            expect(env).to.not.have.property('QAAP_CLI_SPEC_SECRET');
            expect(env.AGENT_DEVICE_HOME).to.equal('/tmp/qaap-cli-spec-state');
            expect(env.AGENT_DEVICE_STATE_DIR).to.equal('/tmp/qaap-cli-spec-state');
            expect(env).to.not.have.property('ELECTRON_RUN_AS_NODE');
            if (process.env.PATH !== undefined) {
                expect(env.PATH).to.equal(process.env.PATH);
            }
        } finally {
            if (saved === undefined) {
                delete process.env.QAAP_CLI_SPEC_SECRET;
            } else {
                process.env.QAAP_CLI_SPEC_SECRET = saved;
            }
        }
    });

    it('adds Android SDK platform-tools to PATH and ANDROID_HOME for Android runs when present', async () => {
        const tempSdk = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-android-sdk-spec-'));
        const platformTools = path.join(tempSdk, 'platform-tools');
        fs.mkdirSync(platformTools, { recursive: true });
        fs.writeFileSync(path.join(platformTools, 'adb'), '#!/bin/sh\n', { mode: 0o755 });
        const savedHome = process.env.ANDROID_HOME;
        const savedRoot = process.env.ANDROID_SDK_ROOT;
        process.env.ANDROID_HOME = tempSdk;
        delete process.env.ANDROID_SDK_ROOT;
        try {
            const calls: { args: readonly string[]; env?: Readonly<Record<string, string>> }[] = [];
            const cli = cliWith(calls);
            await cli.run(
                { hostId: 'local', id: 'Pixel_9', platform: 'android', name: 'Pixel 9', booted: true, serial: 'emulator-5554', ownedByQaaq: false },
                ['open', 'com.android.settings'],
                undefined
            );
            const env = calls[0].env ?? {};
            expect(env.ANDROID_HOME).to.equal(tempSdk);
            expect(env.ANDROID_SDK_ROOT).to.equal(tempSdk);
            expect(env.PATH?.split(path.delimiter)).to.include(platformTools);
        } finally {
            if (savedHome === undefined) { delete process.env.ANDROID_HOME; } else { process.env.ANDROID_HOME = savedHome; }
            if (savedRoot === undefined) { delete process.env.ANDROID_SDK_ROOT; } else { process.env.ANDROID_SDK_ROOT = savedRoot; }
            fs.rmSync(tempSdk, { recursive: true, force: true });
        }
    });

    it('refuses a run timeout above 300 s instead of clamping it', async () => {
        const calls: { args: readonly string[] }[] = [];
        const cli = cliWith(calls);
        const error = await cli.run(IOS_DEVICE, ['snapshot'], undefined, 300_001).catch(reason => reason);
        expect(error).to.be.instanceOf(QaapDeviceError);
        expect(error.code).to.equal('invalid');
        expect(calls).to.deep.equal([]);
        await cli.run(IOS_DEVICE, ['snapshot'], undefined, 300_000);
        expect(calls).to.have.length(1);
    });

    it('pins Android devices by serial', () => {
        const cli = cliWith([]);
        expect(cli.buildCommand(ANDROID_DEVICE)).to.contain('--platform android --serial emulator-5554 --session');
    });

    it('refuses to build an Android command for a device that is not running', () => {
        const cli = cliWith([]);
        expect(() => cli.buildCommand({ ...ANDROID_DEVICE, serial: undefined })).to.throw(QaapDeviceError);
    });

    it('refuses forbidden arguments before running anything', async () => {
        const calls: { args: readonly string[] }[] = [];
        const cli = cliWith(calls);
        const error = await cli.run(IOS_DEVICE, ['press', '@e3', '--udid=X'], undefined).catch(reason => reason);
        expect(error).to.be.instanceOf(QaapDeviceError);
        expect(error.code).to.equal('invalid');
        expect(calls).to.deep.equal([]);
    });

    it('appends the device selectors after the agent arguments', async () => {
        const calls: { args: readonly string[] }[] = [];
        const cli = cliWith(calls);
        await cli.run(IOS_DEVICE, ['press', '@e3', '--settle'], undefined, 5000);
        const args = calls[0].args;
        expect(args.slice(1, 4)).to.deep.equal(['press', '@e3', '--settle']);
        expect(args.slice(4, 8)).to.deep.equal(['--platform', 'ios', '--udid', IOS_DEVICE.id]);
    });

    it('truncates long output and says so', async () => {
        const calls: { args: readonly string[] }[] = [];
        const cli = cliWith(calls, 'x'.repeat(70_000));
        const output = await cli.run(IOS_DEVICE, ['snapshot'], undefined);
        expect(output.truncated).to.equal(true);
        expect(output.stdout.length).to.equal(60_000);
    });
    it('runs every call from one fixed workspace so agent-device never sees two workspaces for a device', async () => {
        const cwds: (string | undefined)[] = [];
        const cli = new QaapAgentDeviceCli();
        Object.assign(cli, {
            runner: {
                run: async (_command: string, _args: readonly string[], options?: { cwd?: string }): Promise<QaapDeviceCommandResult> => {
                    cwds.push(options?.cwd);
                    return { exitCode: 0, stdout: '', stderr: '' };
                }
            } as unknown as QaapDeviceCommandRunner,
            stateDirectory: () => path.join(os.tmpdir(), 'qaap-cli-spec-ws', 'agent-device')
        });
        await cli.run(IOS_DEVICE, ['snapshot'], '/tmp');
        await cli.run(IOS_DEVICE, ['snapshot'], undefined);
        expect(cwds).to.deep.equal([cli.workspaceDirectory(), cli.workspaceDirectory()]);
        expect(cli.buildCommand(IOS_DEVICE).startsWith(`cd '${cli.workspaceDirectory()}' && `)).to.equal(true);
    });

    it('makes relative path arguments absolute against the task cwd, leaving refs, ids and text alone', () => {
        const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cli-abs-'));
        fs.mkdirSync(path.join(cwd, 'App.app'));
        const cli = new QaapAgentDeviceCli();
        expect(cli.absolutizeArgs(['install', './App.app'], cwd)).to.deep.equal(['install', path.join(cwd, 'App.app')]);
        expect(cli.absolutizeArgs(['install', 'App.app'], cwd)).to.deep.equal(['install', path.join(cwd, 'App.app')]);
        expect(cli.absolutizeArgs(['open', 'dev.qaaq.app', '--foreground'], cwd)).to.deep.equal(['open', 'dev.qaaq.app', '--foreground']);
        expect(cli.absolutizeArgs(['fill', '@e2', 'a/b c'], cwd)).to.deep.equal(['fill', '@e2', 'a/b c']);
        expect(cli.absolutizeArgs(['open', 'https://x.dev/a'], cwd)).to.deep.equal(['open', 'https://x.dev/a']);
        fs.rmSync(cwd, { recursive: true, force: true });
    });
    it('retires a daemon record whose pid is dead, and never one whose pid is alive', () => {
        const state = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-cli-daemon-'));
        const cli = new QaapAgentDeviceCli();
        Object.assign(cli, { stateDirectory: () => state });
        fs.writeFileSync(path.join(state, 'daemon.json'), JSON.stringify({ pid: process.pid }));
        expect(cli.recoverStaleDaemon()).to.equal(false);
        expect(fs.existsSync(path.join(state, 'daemon.json'))).to.equal(true);
        fs.writeFileSync(path.join(state, 'daemon.json'), JSON.stringify({ pid: 2 ** 22 + 12345 }));
        fs.mkdirSync(path.join(state, 'daemon.lock'));
        expect(cli.recoverStaleDaemon()).to.equal(true);
        expect(fs.existsSync(path.join(state, 'daemon.json'))).to.equal(false);
        expect(fs.existsSync(path.join(state, 'daemon.lock'))).to.equal(false);
        expect(cli.recoverStaleDaemon()).to.equal(false);
        fs.rmSync(state, { recursive: true, force: true });
    });
});

describe('QaapAgentDeviceCli batch and snapshot', () => {

    interface Recorded {
        readonly args: readonly string[];
        readonly maxBuffer?: number;
        readonly stepsFile?: { content: string; mode: number };
    }

    function cliReturning(stdout: string, recorded: Recorded[]): QaapAgentDeviceCli {
        const runner = {
            run: async (_command: string, args: readonly string[], options?: { maxBuffer?: number }): Promise<QaapDeviceCommandResult> => {
                const index = args.indexOf('--steps-file');
                const stepsFile = index >= 0 ? {
                    content: fs.readFileSync(args[index + 1], 'utf8'),
                    mode: fs.statSync(args[index + 1]).mode & 0o777
                } : undefined;
                recorded.push({ args, maxBuffer: options?.maxBuffer, stepsFile });
                return { exitCode: 0, stdout, stderr: '' };
            }
        };
        const cli = new QaapAgentDeviceCli();
        Object.assign(cli, {
            runner: runner as unknown as QaapDeviceCommandRunner,
            stateDirectory: () => path.join(os.tmpdir(), 'qaap-cli-batch-spec', 'agent-device')
        });
        return cli;
    }

    it('runs the steps from a private 0600 file, deletes it, and sends an 8 MB buffer', async () => {
        const recorded: Recorded[] = [];
        const cli = cliReturning(JSON.stringify({ success: true, data: { results: [] } }), recorded);
        const output = await cli.runBatchInternal(IOS_DEVICE, [{ stepIndex: 0, command: 'wait', input: { text: 'Hi' } }], 90_000);
        const call = recorded[0];
        expect(call.args).to.include('batch');
        expect(call.args).to.include('--on-error');
        expect(call.args).to.include('--json');
        // Qaaq's own arguments reach the CLI as they are: a bare word such as "stop" is never made absolute.
        const at = call.args.indexOf('batch');
        expect(call.args.slice(at, at + 6)).to.deep.equal(['batch', '--steps-file', call.args[at + 2], '--on-error', 'stop', '--json']);
        expect(call.maxBuffer).to.equal(8 * 1024 * 1024);
        if (process.platform !== 'win32') {
            // POSIX permission bits only; Windows reports 0666 whatever was asked (devices are off there anyway).
            expect(call.stepsFile?.mode).to.equal(0o600);
        }
        expect(JSON.parse(call.stepsFile?.content ?? 'null')).to.deep.equal([{ command: 'wait', input: { text: 'Hi' } }]);
        const file = call.args[call.args.indexOf('--steps-file') + 1];
        expect(fs.existsSync(file)).to.equal(false);
        expect(output.json).to.deep.equal({ success: true, data: { results: [] } });
    });

    it('refuses a command outside the flow allowlist before running anything', async () => {
        const recorded: Recorded[] = [];
        const cli = cliReturning('{}', recorded);
        const error = await cli.runBatchInternal(IOS_DEVICE, [{ stepIndex: 0, command: 'close', input: { shutdown: true } }], 1000)
            .catch(reason => reason);
        expect(error).to.be.instanceOf(QaapDeviceError);
        expect(error.code).to.equal('invalid');
        expect(recorded).to.deep.equal([]);
    });

    it('reads the JSON from the last line that starts with "{" when stdout has text before it', async () => {
        const recorded: Recorded[] = [];
        const cli = cliReturning('Preparing runner...\n{"success":true,"data":{"nodes":[]}}\n', recorded);
        const output = await cli.snapshotInternal(IOS_DEVICE);
        expect(output.json).to.deep.equal({ success: true, data: { nodes: [] } });
    });

    it('leaves the JSON undefined when no line of stdout is JSON', async () => {
        const recorded: Recorded[] = [];
        const cli = cliReturning('plain text\n{not json\n', recorded);
        const output = await cli.snapshotInternal(IOS_DEVICE);
        expect(output.json).to.equal(undefined);
    });

    it('parses a batch JSON larger than the display limit in full', async () => {
        const nodes = Array.from({ length: 2000 }, (_, index) => ({ ref: `e${index}`, kind: 'cell', label: `Row ${index} `.repeat(4), hittable: true }));
        const recorded: Recorded[] = [];
        const cli = cliReturning(JSON.stringify({ success: true, data: { nodes } }), recorded);
        const output = await cli.snapshotInternal(IOS_DEVICE);
        expect(output.stdout.length).to.be.lessThan(JSON.stringify({ nodes }).length);
        expect(((output.json as { data: { nodes: unknown[] } }).data.nodes)).to.have.length(2000);
        expect(recorded[0].args).to.include('snapshot');
        expect(recorded[0].args).to.include('-i');
    });
});
