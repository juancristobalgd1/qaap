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
    QAAP_DEVICE_PANEL_CONVERSATION_ID,
    QaapDevice,
    QaapDeviceCaller,
    QaapDeviceError,
    QaapDevicePlatformStatus
} from '../common/qaap-device-protocol';
import { QaapAgentDeviceCli } from './qaap-agent-device-cli';
import { QaapAndroidEmulatorBackend } from './qaap-android-emulator-backend';
import { QaapDeviceLedger, QaapDeviceLedgerEntry } from './qaap-device-ledger';
import { QaapIosNativeSession } from './qaap-device-native-bridge';
import { QaapDeviceService, humanizeAgentDeviceError } from './qaap-device-service';
import { QaapIosSimulatorBackend } from './qaap-ios-simulator-backend';

/** Records every call made to a fake backend, so tests can assert what was (not) spawned. */
type Calls = string[];

const CONVERSATION_A: QaapDeviceCaller = { kind: 'agent', conversationId: 'conv-a', cwd: '/work' };
const CONVERSATION_B: QaapDeviceCaller = { kind: 'agent', conversationId: 'conv-b', cwd: '/work' };

const USER_BOOTED: QaapDevice = { hostId: 'local', id: 'USER-UDID', platform: 'ios', name: 'iPhone 17', booted: true, ownedByQaaq: false };
const SHUTDOWN_USER: QaapDevice = { ...USER_BOOTED, booted: false };
const OWNED: QaapDevice = { hostId: 'local', id: 'OWNED-UDID', platform: 'ios', name: 'Qaaq iPhone', booted: false, ownedByQaaq: true };

interface FakeIos {
    devices: QaapDevice[];
}

function fakeIos(state: FakeIos, calls: Calls): Partial<QaapIosSimulatorBackend> {
    const find = (id: string): QaapDevice | undefined => state.devices.find(device => device.id === id);
    return {
        status: async (): Promise<QaapDevicePlatformStatus> => ({ platform: 'ios', available: true }),
        list: async (): Promise<QaapDevice[]> => state.devices.map(device => ({ ...device })),
        boot: async (id: string): Promise<{ alreadyRunning: boolean }> => {
            calls.push(`ios.boot ${id}`);
            const device = find(id);
            if (device) {
                state.devices[state.devices.indexOf(device)] = { ...device, booted: true };
            }
            return { alreadyRunning: false };
        },
        shutdown: async (id: string): Promise<void> => {
            calls.push(`ios.shutdown ${id}`);
            const device = find(id);
            if (device) {
                state.devices[state.devices.indexOf(device)] = { ...device, booted: false };
            }
        },
        screenshot: async (id: string, type: 'png' | 'jpeg'): Promise<Buffer> => {
            calls.push(`ios.screenshot ${id} ${type}`);
            return Buffer.from('image');
        },
        resize: async (image: Buffer, mimeType: 'image/png' | 'image/jpeg', maxEdge: number) => {
            calls.push(`ios.resize ${maxEdge}`);
            return { data: image, mimeType };
        },
        createOwned: async (): Promise<QaapDevice> => {
            calls.push('ios.createOwned');
            state.devices.push({ ...OWNED });
            return { ...OWNED };
        }
    };
}

function fakeAndroid(calls: Calls): Partial<QaapAndroidEmulatorBackend> {
    return {
        status: async (): Promise<QaapDevicePlatformStatus> => ({ platform: 'android', available: false, detail: 'no SDK' }),
        list: async (): Promise<QaapDevice[]> => [],
        boot: async (): Promise<never> => { calls.push('android.boot'); throw new Error('must not boot'); },
        shutdown: async (): Promise<boolean> => { calls.push('android.shutdown'); return true; }
    };
}

function fakeCli(calls: Calls): Partial<QaapAgentDeviceCli> {
    return {
        isAvailable: (): boolean => true,
        buildCommand: (device: QaapDevice): string => `agent-device --udid ${device.id}`,
        run: async (device: QaapDevice, args: readonly string[]) => {
            calls.push(`cli.run ${device.id} ${args.join(' ')}`);
            return { exitCode: 0, stdout: 'ok', stderr: '', truncated: false };
        },
        closeSession: async (device: QaapDevice): Promise<void> => { calls.push(`cli.closeSession ${device.id}`); },
        shutdownDaemon: async (): Promise<void> => { calls.push('cli.shutdownDaemon'); },
        shutdownDaemonSync: (): void => { calls.push('cli.shutdownDaemon'); }
    };
}

function fakeLedger(): Partial<QaapDeviceLedger> {
    const entries: QaapDeviceLedgerEntry[] = [];
    return {
        add: async (entry: QaapDeviceLedgerEntry): Promise<void> => { entries.push(entry); },
        remove: async (): Promise<void> => undefined,
        takeDeadEntries: async (): Promise<QaapDeviceLedgerEntry[]> => []
    };
}

function serviceWith(options: { enabled: boolean; ios: FakeIos }): { service: QaapDeviceService; calls: Calls } {
    const calls: Calls = [];
    const service = new QaapDeviceService();
    Object.assign(service, {
        enablementInput: () => ({
            env: {},
            platform: 'darwin',
            desktopRuntime: options.enabled,
            hostedEnvironment: false,
            tenantBackend: false,
            publicMultiTenant: false
        }),
        ios: fakeIos(options.ios, calls),
        android: fakeAndroid(calls),
        cli: fakeCli(calls),
        ledger: fakeLedger()
    });
    return { service, calls };
}

describe('QaapDeviceService', () => {

    it('spawns nothing and throws "disabled" while the runtime is not allowed', async () => {
        const { service, calls } = serviceWith({ enabled: false, ios: { devices: [USER_BOOTED] } });
        const error = await service.open(CONVERSATION_A, {}).catch(reason => reason);
        expect(error).to.be.instanceOf(QaapDeviceError);
        expect(error.code).to.equal('disabled');
        await service.onStart();
        await service.onStop();
        expect(calls).to.deep.equal([]);
        expect((await service.config()).enabled).to.equal(false);
    });

    it('never shuts down a device the user had already booted, only releases the session', async () => {
        const state = { devices: [USER_BOOTED] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        const closed = await service.close(CONVERSATION_A, {});
        expect(closed.shutDown).to.deep.equal([]);
        expect(calls.filter(call => call.startsWith('ios.shutdown'))).to.deep.equal([]);
        expect(calls).to.include('cli.closeSession USER-UDID');
    });

    it('shuts down a device Qaaq booted only after the last conversation closes it', async () => {
        const state = { devices: [SHUTDOWN_USER] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });

        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        expect(calls).to.include('ios.boot USER-UDID');
        await service.open(CONVERSATION_B, { deviceId: 'USER-UDID' });

        const first = await service.close(CONVERSATION_A, {});
        expect(first.shutDown).to.deep.equal([]);
        expect(calls.filter(call => call.startsWith('ios.shutdown'))).to.deep.equal([]);

        const second = await service.close(CONVERSATION_B, {});
        expect(second.shutDown).to.deep.equal(['USER-UDID']);
        expect(calls.filter(call => call.startsWith('ios.shutdown'))).to.deep.equal(['ios.shutdown USER-UDID']);
    });

    it('creates and boots a Qaaq-owned simulator when no deviceId is given', async () => {
        const state = { devices: [] as QaapDevice[] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });
        const response = await service.open(CONVERSATION_A, { platform: 'ios' });
        expect(calls).to.include('ios.createOwned');
        expect(calls).to.include('ios.boot OWNED-UDID');
        expect(response.device).to.deep.include({ id: 'OWNED-UDID', booted: true, ownedByQaaq: true });
        expect(response.command).to.contain('--udid OWNED-UDID');
    });

    it('asks for a platform when both platforms are available', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [] } });
        Object.assign(service, { android: { ...fakeAndroid([]), status: async () => ({ platform: 'android', available: true }), list: async () => [] } });
        const error = await service.open(CONVERSATION_A, {}).catch(reason => reason);
        expect(error.code).to.equal('invalid');
    });

    it('refuses read-only turns for device_run and device_open', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const readOnly: QaapDeviceCaller = { kind: 'agent', conversationId: 'conv-a', readOnly: true };
        expect((await service.run(readOnly, { args: ['snapshot'] }).catch(reason => reason)).code).to.equal('forbidden');
        expect((await service.open(readOnly, {}).catch(reason => reason)).code).to.equal('forbidden');
    });

    it('asks for device_open before device_run', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const error = await service.run(CONVERSATION_A, { args: ['snapshot'] }).catch(reason => reason);
        expect(error.code).to.equal('not-found');
    });

    it('pins device_run to the device open in the calling conversation', async () => {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        const output = await service.run(CONVERSATION_A, { args: ['press', '@e3', '--settle'] });
        expect(output.exitCode).to.equal(0);
        expect(calls).to.include('cli.run USER-UDID press @e3 --settle');
        const other = await service.run(CONVERSATION_B, { args: ['snapshot'] }).catch(reason => reason);
        expect(other.code).to.equal('not-found');
    });

    it('takes the agent screenshot at the default 1000 px edge and the panel at full size', async () => {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        const agentShot = await service.screenshot(CONVERSATION_A, {});
        expect(agentShot.image.mimeType).to.equal('image/png');
        expect(calls).to.include('ios.resize 1000');
        const panelShot = await service.screenshot({ kind: 'user', conversationId: 'panel' }, {});
        expect(panelShot.deviceId).to.equal('USER-UDID');
        expect(calls.filter(call => call.startsWith('ios.resize'))).to.deep.equal(['ios.resize 1000']);
    });

    it('closes the agent-device session of a device only when its last session ends', async () => {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        await service.open(CONVERSATION_B, { deviceId: 'USER-UDID' });
        await service.closeConversation('conv-a');
        expect(calls).to.not.include('cli.closeSession USER-UDID');
        await service.closeConversation('conv-b');
        expect(calls).to.include('cli.closeSession USER-UDID');
    });

    it('stops the daemon on shutdown', async () => {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        await service.onStop();
        expect(calls).to.include('cli.shutdownDaemon');
    });

    it('keeps the device ids well-formed', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [] } });
        const error = await service.open(CONVERSATION_A, { deviceId: '--udid' }).catch(reason => reason);
        expect(error.code).to.equal('invalid');
    });

    it('does not claim a simulator another tool booted in the meantime, and never shuts it down', async () => {
        const state = { devices: [SHUTDOWN_USER] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });
        Object.assign(service, {
            ios: {
                ...fakeIos(state, calls),
                boot: async (id: string): Promise<{ alreadyRunning: boolean }> => {
                    calls.push(`ios.boot ${id}`);
                    return { alreadyRunning: true };
                }
            }
        });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        const closed = await service.close(CONVERSATION_A, { shutdown: true });
        expect(closed.shutDown).to.deep.equal([]);
        expect(calls.filter(call => call.startsWith('ios.shutdown'))).to.deep.equal([]);
    });

    it('refuses an agent the shutdown of a foreign device that another tool booted', async () => {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        const refused = await service.close(CONVERSATION_A, { shutdown: true });
        expect(refused.shutDown).to.deep.equal([]);
        expect(calls.filter(call => call.startsWith('ios.shutdown'))).to.deep.equal([]);
    });

    it('lets the user shut down a device another tool booted', async () => {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        const closed = await service.close({ kind: 'user', conversationId: 'qaaq-device-panel' }, { deviceId: 'USER-UDID', shutdown: true });
        expect(closed.shutDown).to.deep.equal(['USER-UDID']);
        expect(calls).to.include('ios.shutdown USER-UDID');
    });

    it('lets an agent shut down a Qaaq-owned device', async () => {
        const state = { devices: [] as QaapDevice[] };
        const { service } = serviceWith({ enabled: true, ios: state });
        await service.open(CONVERSATION_A, { platform: 'ios' });
        const closed = await service.close(CONVERSATION_A, { shutdown: true });
        expect(closed.shutDown).to.deep.equal(['OWNED-UDID']);
    });

    it('signals the agent-device daemon synchronously before awaiting anything, then shuts down what Qaaq booted', async () => {
        const state = { devices: [SHUTDOWN_USER] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        const stopping = service.onStop();
        // The backend may exit at the first await of onStop: the daemon must already be signalled by then.
        expect(calls).to.include('cli.shutdownDaemon');
        await stopping;
        expect(calls).to.include('ios.shutdown USER-UDID');
    });

    it('ends the frame stream when the device stops answering, so the panel can re-subscribe', async function (): Promise<void> {
        this.timeout(10_000);
        const state = { devices: [USER_BOOTED] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });
        Object.assign(service, {
            ios: {
                ...fakeIos(state, calls),
                screenshot: async (): Promise<Buffer> => { throw new QaapDeviceError('failed', 'no screen'); }
            }
        });
        await service.list(CONVERSATION_A, {});
        const ended = await new Promise<boolean>(resolve => {
            service.subscribeFrames('USER-UDID', () => undefined, () => resolve(true));
        });
        expect(ended).to.equal(true);
    });

    it('reports opening devices while boot is in progress and clears them when open resolves', async () => {
        const state = { devices: [SHUTDOWN_USER] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });
        let finishBoot!: () => void;
        let bootStarted!: () => void;
        const bootStartedPromise = new Promise<void>(resolve => { bootStarted = resolve; });
        Object.assign(service, {
            ios: {
                ...fakeIos(state, calls),
                boot: async (id: string): Promise<{ alreadyRunning: boolean }> => {
                    bootStarted();
                    await new Promise<void>(resolve => { finishBoot = resolve; });
                    state.devices[0] = { ...state.devices[0], booted: true };
                    calls.push(`ios.boot ${id}`);
                    return { alreadyRunning: false };
                }
            }
        });
        await service.list(CONVERSATION_A, {});
        const openingPromise = service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        await bootStartedPromise;
        const midList = await service.list({ kind: 'user', conversationId: 'qaaq-device-panel' }, { sessionsOnly: true });
        expect(midList.opening?.map(entry => entry.deviceId)).to.deep.equal(['USER-UDID']);
        finishBoot();
        await openingPromise;
        const afterList = await service.list({ kind: 'user', conversationId: 'qaaq-device-panel' }, { sessionsOnly: true });
        expect(afterList.opening).to.deep.equal([]);
    });

    it('routes iOS tap, touch, swipe and home through the native bridge without invoking agent-device', async () => {
        const state = { devices: [USER_BOOTED] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });
        const nativeCalls: string[] = [];
        Object.assign(service, {
            nativeBridge: {
                isSupported: () => true,
                warmUp: () => undefined,
                disposeAllSync: () => undefined,
                openIosSession: async () => ({
                    onFrame: () => undefined,
                    onExit: () => undefined,
                    sendTap: (x: number, y: number) => { nativeCalls.push(`tap:${x},${y}`); return true; },
                    sendTouch: (phase: string, x: number, y: number) => { nativeCalls.push(`touch:${phase}:${x},${y}`); return true; },
                    sendSwipe: (x1: number, y1: number, x2: number, y2: number, ms?: number) => { nativeCalls.push(`swipe:${x1},${y1},${x2},${y2},${ms}`); return true; },
                    sendHome: () => { nativeCalls.push('home'); return true; },
                    requestFrame: () => true,
                    setPaused: () => true,
                    isAlive: () => true,
                    close: () => { nativeCalls.push('close'); }
                })
            }
        });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        await service.input({ deviceId: 'USER-UDID', kind: 'tap', x: 0.5, y: 0.25 });
        await service.input({ deviceId: 'USER-UDID', kind: 'touch', phase: 'down', x: 0.2, y: 0.3 });
        await service.input({ deviceId: 'USER-UDID', kind: 'touch', phase: 'move', x: 0.4, y: 0.5 });
        await service.input({ deviceId: 'USER-UDID', kind: 'touch', phase: 'up', x: 0.4, y: 0.5 });
        await service.input({ deviceId: 'USER-UDID', kind: 'swipe', x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, durationMs: 150 });
        await service.input({ deviceId: 'USER-UDID', kind: 'home' });

        expect(nativeCalls).to.deep.equal([
            'tap:0.5,0.25',
            'touch:down:0.2,0.3',
            'touch:move:0.4,0.5',
            'touch:up:0.4,0.5',
            'swipe:0.5,0.8,0.5,0.2,150',
            'home'
        ]);
        // The iOS runner warm-up (`prepare ios-runner`, started by open) is the only agent-device call allowed here.
        expect(calls.filter(call => call.startsWith('cli.run') && !call.includes('prepare ios-runner'))).to.deep.equal([]);
    });

    describe('native iOS bridge fallback', () => {

        /** A native session that never emits frames; `exitAfterResumeMs` makes the helper die once the viewer attaches. */
        function silentNativeSession(options: { exitAfterResumeMs?: number; stderr?: string; onClose?: () => void }): QaapIosNativeSession {
            let alive = true;
            const exitListeners: (() => void)[] = [];
            const exit = (): void => {
                if (!alive) {
                    return;
                }
                alive = false;
                for (const listener of exitListeners.splice(0)) {
                    listener();
                }
            };
            return {
                onFrame: () => undefined,
                onExit: listener => {
                    if (alive) {
                        exitListeners.push(listener);
                    } else {
                        listener();
                    }
                },
                sendTap: () => true,
                sendTouch: () => true,
                sendSwipe: () => true,
                sendHome: () => true,
                requestFrame: () => true,
                setPaused: (paused: boolean) => {
                    if (!paused && options.exitAfterResumeMs !== undefined) {
                        setTimeout(exit, options.exitAfterResumeMs);
                    }
                    return true;
                },
                isAlive: () => alive,
                stderrTail: () => options.stderr ?? '',
                close: () => {
                    options.onClose?.();
                    exit();
                }
            };
        }

        /** Captures console warnings for the duration of `run`. */
        async function captureWarnings(run: () => Promise<void>): Promise<string[]> {
            const warnings: string[] = [];
            const originalWarn = console.warn;
            console.warn = (...args: unknown[]): void => { warnings.push(args.map(String).join(' ')); };
            try {
                await run();
            } finally {
                console.warn = originalWarn;
            }
            return warnings;
        }

        /** Subscribes and resolves with the first frame delivered to the listener (a cached frame arrives synchronously). */
        function firstFrame(service: QaapDeviceService, deviceId: string): Promise<unknown> {
            return new Promise(resolve => {
                const state: { finished: boolean; subscription?: { dispose(): void } } = { finished: false };
                const finish = (frame: unknown): void => {
                    if (state.finished) {
                        return;
                    }
                    state.finished = true;
                    resolve(frame);
                    state.subscription?.dispose();
                };
                state.subscription = service.subscribeFrames(deviceId, finish);
                if (state.finished) {
                    state.subscription.dispose();
                }
            });
        }

        it('kills a native session that gives no frame in time and falls back to simctl screenshots', async function (): Promise<void> {
            this.timeout(5_000);
            const state = { devices: [USER_BOOTED] };
            const { service, calls } = serviceWith({ enabled: true, ios: state });
            let closed = false;
            let opened = 0;
            Object.assign(service, {
                nativeFirstFrameTimeoutMs: 50,
                nativeBridge: {
                    isSupported: () => true,
                    disposeAllSync: () => undefined,
                    openIosSession: async () => {
                        opened++;
                        return silentNativeSession({ stderr: 'Main display descriptor not found', onClose: () => { closed = true; } });
                    }
                }
            });
            await service.list(CONVERSATION_A, {});
            let frame: unknown;
            const warnings = await captureWarnings(async () => {
                frame = await firstFrame(service, 'USER-UDID');
            });
            expect(frame).to.not.equal(undefined);
            expect(closed).to.equal(true);
            expect(calls).to.include('ios.screenshot USER-UDID jpeg');
            expect(warnings.join('\n')).to.contain('gave no frame within 50 ms');
            expect(warnings.join('\n')).to.contain('Main display descriptor not found');
            expect(opened).to.equal(1);
        });

        it('falls back without waiting for the timeout when the helper exits early, then skips the native bridge for a while', async function (): Promise<void> {
            this.timeout(5_000);
            const state = { devices: [USER_BOOTED] };
            const { service, calls } = serviceWith({ enabled: true, ios: state });
            let opened = 0;
            Object.assign(service, {
                nativeFirstFrameTimeoutMs: 60_000,
                nativeBridge: {
                    isSupported: () => true,
                    disposeAllSync: () => undefined,
                    openIosSession: async () => {
                        opened++;
                        return silentNativeSession({ exitAfterResumeMs: 10, stderr: 'SimulatorKit load failed' });
                    }
                }
            });
            await service.list(CONVERSATION_A, {});
            const started = Date.now();
            let warnings = await captureWarnings(async () => {
                await firstFrame(service, 'USER-UDID');
            });
            expect(Date.now() - started).to.be.lessThan(3_000);
            expect(calls).to.include('ios.screenshot USER-UDID jpeg');
            expect(warnings.join('\n')).to.contain('exited before it produced a frame');
            expect(warnings.join('\n')).to.contain('SimulatorKit load failed');

            // Within the cooldown a second viewer goes straight to simctl without opening another helper.
            warnings = await captureWarnings(async () => {
                await firstFrame(service, 'USER-UDID');
            });
            expect(opened).to.equal(1);
            expect(warnings).to.deep.equal([]);
        });
    });
});

describe('QaapDeviceService device_flow and device_find', () => {

    const SNAPSHOT_NODES = [
        { ref: 'e7', kind: 'cell', label: 'Versión de iOS, 26.2', hittable: true },
        { ref: 'e9', kind: 'button', label: 'General', hittable: true }
    ];

    async function openedService(): Promise<{ service: QaapDeviceService; calls: Calls }> {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        return { service, calls };
    }

    it('runs a flow in one batch with the snapshot, and reports the outcomes and the tree', async () => {
        const { service } = await openedService();
        const batches: number[] = [];
        Object.assign(service['cli'], {
            runBatchInternal: async (_device: QaapDevice, steps: { command: string }[]) => {
                batches.push(steps.length);
                return {
                    exitCode: 0,
                    stderr: '',
                    stdout: '',
                    json: {
                        success: true,
                        data: {
                            results: [
                                { step: 1, command: 'open', ok: true, data: {}, durationMs: 900 },
                                { step: 2, command: 'press', ok: true, data: { message: 'Tapped label=General (201, 424)' }, durationMs: 120 },
                                { step: 3, command: 'snapshot', ok: true, data: { nodes: SNAPSHOT_NODES }, durationMs: 80 }
                            ]
                        }
                    }
                };
            }
        });
        const result = await service.flow(CONVERSATION_A, {
            deviceId: 'USER-UDID',
            steps: [{ op: 'open', app: 'Settings' }, { op: 'tap', target: 'General' }]
        });
        expect(batches).to.deep.equal([3]);
        expect(result.ok).to.equal(true);
        expect(result.completedSteps).to.equal(2);
        expect(result.totalSteps).to.equal(2);
        expect(result.app).to.equal('Settings');
        expect(result.steps.map(step => [step.op, step.ok, step.detail])).to.deep.equal([
            ['open', true, undefined],
            ['tap', true, 'Tapped label=General (201, 424)']
        ]);
        expect(result.tree).to.deep.equal(['@e7 [cell] "Versión de iOS, 26.2"', '@e9 [button] "General"']);
        expect(result.image).to.equal(undefined);
    });

    it('stops at a failing step 2: ok false, no screenshot by default, and the tree from a fresh snapshot', async () => {
        const { service, calls } = await openedService();
        Object.assign(service['cli'], {
            runBatchInternal: async () => ({
                exitCode: 1,
                stderr: '',
                stdout: '',
                json: {
                    success: false,
                    error: {
                        code: 'WAIT_TIMEOUT',
                        message: 'Timed out waiting for text="Gone".',
                        details: {
                            results: [{ step: 1, command: 'press', ok: true, data: { message: 'Tapped' }, durationMs: 50 }]
                        }
                    }
                }
            }),
            snapshotInternal: async () => ({ exitCode: 0, stderr: '', stdout: '', json: { success: true, data: { nodes: SNAPSHOT_NODES } } })
        });
        const result = await service.flow(CONVERSATION_A, {
            deviceId: 'USER-UDID',
            steps: [{ op: 'tap', target: 'General' }, { op: 'assert', text: 'Gone' }, { op: 'type', text: 'x' }]
        });
        expect(result.ok).to.equal(false);
        expect(result.deviceId).to.equal('USER-UDID');
        expect(result.completedSteps).to.equal(1);
        expect(result.steps.map(step => [step.index, step.ok])).to.deep.equal([[0, true], [1, false]]);
        expect(result.steps[1].error).to.equal('Timed out waiting for text="Gone".');
        expect(result.image).to.equal(undefined);
        expect(result.tree).to.have.length(2);
        expect(calls).to.not.include('ios.screenshot USER-UDID png');

        const withShot = await service.flow(CONVERSATION_A, {
            deviceId: 'USER-UDID',
            steps: [{ op: 'tap', target: 'General' }, { op: 'assert', text: 'Gone' }],
            screenshot: true
        });
        expect(withShot.image).to.deep.equal({ data: Buffer.from('image').toString('base64'), mimeType: 'image/png' });
        expect(calls).to.include('ios.screenshot USER-UDID png');
    });

    it('auto-attaches device_flow to the open Device panel simulator in a single turn without rebooting', async () => {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const panelCaller: QaapDeviceCaller = { kind: 'user', conversationId: QAAP_DEVICE_PANEL_CONVERSATION_ID };
        expect(service.hasOpenSessions()).to.equal(false);
        await service.open(panelCaller, { deviceId: 'USER-UDID' });
        expect(service.hasOpenSessions()).to.equal(true);
        calls.length = 0;

        Object.assign(service['cli'], {
            runBatchInternal: async () => ({
                exitCode: 0,
                stderr: '',
                stdout: '',
                json: {
                    success: true,
                    data: {
                        results: [
                            { step: 1, command: 'press', ok: true, data: { message: 'Tapped General' }, durationMs: 80 },
                            { step: 2, command: 'snapshot', ok: true, data: { nodes: SNAPSHOT_NODES }, durationMs: 40 }
                        ]
                    }
                }
            })
        });

        const result = await service.flow(CONVERSATION_A, {
            steps: [{ op: 'tap', target: 'General' }]
        });
        expect(result.ok).to.equal(true);
        expect(result.deviceId).to.equal('USER-UDID');
        expect(result.tree).to.have.length(2);
        expect(result.image).to.equal(undefined);
        expect(calls.some(call => call.startsWith('ios.boot'))).to.equal(false);
    });

    it('auto-opens a device when device_flow runs without an open session', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        expect(service.hasOpenSessions()).to.equal(false);
        Object.assign(service['cli'], {
            runBatchInternal: async () => ({
                exitCode: 0,
                stderr: '',
                stdout: '',
                json: {
                    success: true,
                    data: {
                        results: [
                            { step: 1, command: 'open', ok: true, data: {}, durationMs: 500 },
                            { step: 2, command: 'snapshot', ok: true, data: { nodes: SNAPSHOT_NODES }, durationMs: 40 }
                        ]
                    }
                }
            })
        });

        const result = await service.flow(CONVERSATION_A, {
            platform: 'ios',
            steps: [{ op: 'open', app: 'Settings' }]
        });
        expect(result.ok).to.equal(true);
        expect(result.deviceId).to.equal('OWNED-UDID');
        expect(service.hasOpenSessions()).to.equal(true);
    });

    it('lets device_find inspect the open Device panel simulator without calling device_open first', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const panelCaller: QaapDeviceCaller = { kind: 'user', conversationId: QAAP_DEVICE_PANEL_CONVERSATION_ID };
        await service.open(panelCaller, { deviceId: 'USER-UDID' });
        Object.assign(service['cli'], {
            snapshotInternal: async () => ({ exitCode: 0, stderr: '', stdout: '', json: { success: true, data: { nodes: SNAPSHOT_NODES } } })
        });

        const result = await service.find(CONVERSATION_A, { query: 'General' });
        expect(result.total).to.equal(1);
        expect(result.lines).to.deep.equal(['@e9 [button] "General"']);
    });

    it('runs native steps through the panel input path and never calls agent-device for them', async () => {
        const { service } = await openedService();
        const inputs: string[] = [];
        Object.assign(service, {
            performInput: async (_device: QaapDevice, request: { kind: string }) => { inputs.push(request.kind); }
        });
        const batchCalls: number[] = [];
        Object.assign(service['cli'], {
            runBatchInternal: async () => { batchCalls.push(1); return { exitCode: 0, stderr: '', stdout: '', json: { success: true, data: { results: [] } } }; }
        });
        const result = await service.flow(CONVERSATION_A, {
            deviceId: 'USER-UDID',
            steps: [{ op: 'tap', x: 0.5, y: 0.5 }, { op: 'swipe', x: 0.5, y: 0.8, x2: 0.5, y2: 0.2 }, { op: 'home' }, { op: 'wait', waitMs: 1 }],
            includeTree: false
        });
        expect(inputs).to.deep.equal(['tap', 'swipe', 'home']);
        expect(batchCalls).to.deep.equal([]);
        expect(result.ok).to.equal(true);
        expect(result.completedSteps).to.equal(4);
    });

    it('refuses device_flow in a read-only turn and refuses an invalid plan before running anything', async () => {
        const { service, calls } = await openedService();
        const readOnly: QaapDeviceCaller = { kind: 'agent', conversationId: 'conv-a', cwd: '/work', readOnly: true };
        expect((await service.flow(readOnly, { deviceId: 'USER-UDID', steps: [{ op: 'back' }] }).catch(reason => reason)).code).to.equal('forbidden');
        const invalid = await service.flow(CONVERSATION_A, { deviceId: 'USER-UDID', steps: [{ op: 'tap' }] }).catch(reason => reason);
        expect(invalid.code).to.equal('invalid');
        // The iOS runner warm-up (`prepare ios-runner`, started by open) is the only agent-device call allowed here.
        expect(calls.filter(call => call.startsWith('cli.run') && !call.includes('prepare ios-runner'))).to.deep.equal([]);
    });

    it('find lists the matching elements of the snapshot, with the total before the limit', async () => {
        const { service } = await openedService();
        Object.assign(service['cli'], {
            snapshotInternal: async () => ({ exitCode: 0, stderr: '', stdout: '', json: { success: true, data: { nodes: SNAPSHOT_NODES } } })
        });
        const result = await service.find(CONVERSATION_A, { deviceId: 'USER-UDID', query: 'e', limit: 1 });
        expect(result.total).to.equal(2);
        expect(result.lines).to.deep.equal(['@e7 [cell] "Versión de iOS, 26.2"']);
        const byRole = await service.find(CONVERSATION_A, { deviceId: 'USER-UDID', role: 'button' });
        expect(byRole.lines).to.deep.equal(['@e9 [button] "General"']);
    });
});

describe('QaapDeviceService flow deadline, queue and warm-up', () => {

    const SNAPSHOT_NODES = [{ ref: 'e9', kind: 'button', label: 'General', hittable: true }];
    const OK_BATCH = { exitCode: 0, stderr: '', stdout: '', json: { success: true, data: { results: [{ ok: true, data: {}, durationMs: 1 }] } } };
    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    async function openedService(): Promise<{ service: QaapDeviceService; calls: Calls }> {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        await service.open(CONVERSATION_A, { deviceId: 'USER-UDID' });
        return { service, calls };
    }

    /** Date.now under the test's control; `restore` puts the real clock back. */
    function fakeClock(start: number): { advance: (ms: number) => void; restore: () => void } {
        const realNow = Date.now;
        let now = start;
        Date.now = (): number => now;
        return { advance: ms => { now += ms; }, restore: () => { Date.now = realNow; } };
    }

    it('answers busy, without running anything, when the flow gets its queue slot more than 60 s after it arrived', async () => {
        const { service } = await openedService();
        const clock = fakeClock(1_000_000);
        let release: () => void = () => undefined;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const batches: number[] = [];
        Object.assign(service['cli'], {
            runBatchInternal: async (_device: QaapDevice, steps: { command: string }[]) => {
                batches.push(steps.length);
                await gate;
                return OK_BATCH;
            }
        });
        try {
            const first = service.flow(CONVERSATION_A, { deviceId: 'USER-UDID', steps: [{ op: 'type', text: 'a' }], includeTree: false });
            const second = service.flow(CONVERSATION_A, { deviceId: 'USER-UDID', steps: [{ op: 'type', text: 'b' }], includeTree: false });
            await flush();
            clock.advance(61_000);
            release();
            await first;
            const error = await second.catch(reason => reason);
            expect(error).to.be.instanceOf(QaapDeviceError);
            expect(error.code).to.equal('busy');
            expect(error.message).to.equal('device busy, retry later');
            expect(batches).to.deep.equal([1]);
        } finally {
            release();
            clock.restore();
        }
    });

    it('gives a failure snapshot only the time left of the deadline, never less than 5 s', async () => {
        const { service } = await openedService();
        const clock = fakeClock(2_000_000);
        const snapshotTimeouts: number[] = [];
        try {
            Object.assign(service['cli'], {
                runBatchInternal: async () => {
                    clock.advance(149_000);
                    return { exitCode: 1, stderr: '', stdout: '', json: { success: false, error: { message: 'boom' } } };
                },
                snapshotInternal: async (_device: QaapDevice, timeoutMs: number) => {
                    snapshotTimeouts.push(timeoutMs);
                    return { exitCode: 0, stderr: '', stdout: '', json: { success: true, data: { nodes: SNAPSHOT_NODES } } };
                }
            });
            const result = await service.flow(CONVERSATION_A, { deviceId: 'USER-UDID', steps: [{ op: 'tap', target: 'General' }] });
            expect(result.ok).to.equal(false);
            expect(snapshotTimeouts).to.deep.equal([5000]);
        } finally {
            clock.restore();
        }
    });

    it('marks the first real step of a batch that died without JSON, naming the range it may still be running', async () => {
        const { service } = await openedService();
        Object.assign(service['cli'], {
            runBatchInternal: async () => ({ exitCode: 1, stderr: 'killed', stdout: '', json: undefined }),
            snapshotInternal: async () => ({ exitCode: 1, stderr: '', stdout: '', json: undefined })
        });
        const result = await service.flow(CONVERSATION_A, {
            deviceId: 'USER-UDID',
            steps: [{ op: 'tap', target: 'General' }, { op: 'fill', target: 'Name', text: 'x' }]
        });
        expect(result.ok).to.equal(false);
        expect(result.completedSteps).to.equal(0);
        expect(result.steps).to.have.length(1);
        expect(result.steps[0].ok).to.equal(false);
        expect(result.steps[0].error).to.equal('timed out; the device may still be running steps from 0..1');
    });

    it('still succeeds when the final screen tree fails: the tree is left out and the note says so', async () => {
        const { service } = await openedService();
        Object.assign(service['cli'], {
            runBatchInternal: async () => ({
                exitCode: 1,
                stderr: '',
                stdout: '',
                json: {
                    success: false,
                    error: {
                        message: 'snapshot failed',
                        details: { results: [{ step: 1, command: 'press', ok: true, data: { message: 'Tapped' }, durationMs: 50 }] }
                    }
                }
            })
        });
        const result = await service.flow(CONVERSATION_A, { deviceId: 'USER-UDID', steps: [{ op: 'tap', target: 'General' }] });
        expect(result.ok).to.equal(true);
        expect(result.completedSteps).to.equal(1);
        expect(result.tree).to.equal(undefined);
        expect(result.note).to.equal('screen tree unavailable');
    });

    it('waits about 180 ms after a native tap when settle is on', async () => {
        const { service } = await openedService();
        Object.assign(service, { performInput: async () => undefined });
        const started = Date.now();
        const result = await service.flow(CONVERSATION_A, { deviceId: 'USER-UDID', steps: [{ op: 'tap', x: 0.5, y: 0.5 }], includeTree: false });
        expect(result.ok).to.equal(true);
        expect(Date.now() - started).to.be.at.least(170);
    });

    it('opens the agent-device session inside the queue slot when find runs without one', async () => {
        const { service } = await openedService();
        const order: string[] = [];
        Object.assign(service['cli'], {
            run: async (_device: QaapDevice, args: readonly string[]) => {
                order.push(`run ${args.join(' ')}`);
                return { exitCode: 0, stdout: '', stderr: '', truncated: false };
            },
            snapshotInternal: async () => {
                order.push('snapshot');
                return { exitCode: 0, stderr: '', stdout: '', json: { success: true, data: { nodes: SNAPSHOT_NODES } } };
            }
        });
        const result = await service.find(CONVERSATION_A, { deviceId: 'USER-UDID', limit: 5 });
        expect(order).to.deep.equal(['run open --no-snapshot', 'snapshot']);
        expect(result.total).to.equal(1);
    });

    it('starts the iOS runner warm-up once per device', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const prepares: string[] = [];
        Object.assign(service['cli'], {
            run: async (_device: QaapDevice, args: readonly string[]) => {
                prepares.push(args.join(' '));
                return { exitCode: 0, stdout: '', stderr: '', truncated: false };
            }
        });
        service['warmIosRunner']('ios-key', USER_BOOTED);
        service['warmIosRunner']('ios-key', USER_BOOTED);
        await flush();
        expect(prepares).to.deep.equal(['prepare ios-runner']);
    });

    it('runs the iOS runner warm-up while a queue slot is held, instead of waiting behind it', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        let release: () => void = () => undefined;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const prepares: string[] = [];
        Object.assign(service['cli'], {
            run: async (_device: QaapDevice, args: readonly string[]) => {
                prepares.push(args.join(' '));
                return { exitCode: 0, stdout: '', stderr: '', truncated: false };
            }
        });
        try {
            const holder = service['serializeAgentDevice']('ios-key', () => gate);
            service['warmIosRunner']('ios-key', USER_BOOTED);
            await flush();
            expect(prepares).to.deep.equal(['prepare ios-runner']);
            release();
            await holder;
        } finally {
            release();
        }
    });

    it('does not let background work launched from a queue slot inherit that slot', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const order: string[] = [];
        let background: Promise<void> | undefined;
        await service['serializeAgentDevice']('ios-key', async () => {
            background = service['heldAgentDeviceKeys'].exit(() => service['serializeAgentDevice']('ios-key', async () => {
                order.push('background');
            }));
            await new Promise(resolve => setTimeout(resolve, 20));
            order.push('holder-end');
        });
        await background;
        expect(order).to.deep.equal(['holder-end', 'background']);
    });

    it('lets close through while the plugin is off, and keeps the other device calls refused', async () => {
        const { service } = serviceWith({ enabled: false, ios: { devices: [USER_BOOTED] } });
        const closed = await service.close(CONVERSATION_A, {});
        expect(closed).to.be.an('object');
        const refused = await service.run(CONVERSATION_A, { deviceId: 'USER-UDID', args: ['snapshot'] }).catch(reason => reason);
        expect(refused.code).to.equal('disabled');
    });

    it('wakes an already-booted Android emulator on open and captures live frames from the host framebuffer', async () => {
        const androidDevice: QaapDevice = {
            hostId: 'local',
            id: 'Medium_Phone_API_36.1',
            platform: 'android',
            name: 'Medium Phone API 36.1',
            booted: true,
            serial: 'emulator-5554',
            ownedByQaaq: false
        };
        const { service } = serviceWith({ enabled: true, ios: { devices: [] } });
        const woken: string[] = [];
        const hostPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
        Object.assign(service['android'], {
            status: async () => ({ platform: 'android', available: true }),
            list: async () => [{ ...androidDevice }],
            ensureAwake: async (serial: string) => { woken.push(serial); },
            screenshotHost: async () => hostPng
        });

        await service.open(CONVERSATION_A, { deviceId: 'Medium_Phone_API_36.1' });
        expect(woken).to.deep.equal(['emulator-5554']);

        const captured = await service['captureLiveFrame']('android:Medium_Phone_API_36.1', androidDevice, undefined);
        expect(captured.fastAndroid).to.equal(true);
        expect(captured.unchanged).to.equal(false);
        expect(captured.frame?.mimeType).to.equal('image/png');
        expect(captured.frame?.data.equals(hostPng)).to.equal(true);
    });

    it('lets the user stop a running device directly from the Device list even without an open session', async () => {
        const state = { devices: [{ ...USER_BOOTED }] };
        const { service, calls } = serviceWith({ enabled: true, ios: state });
        const userCaller: QaapDeviceCaller = { kind: 'user', conversationId: QAAP_DEVICE_PANEL_CONVERSATION_ID };
        await service.list(userCaller, {});

        const stopped = await service.close(userCaller, { deviceId: 'USER-UDID', shutdown: true });
        expect(stopped.shutDown).to.deep.equal(['USER-UDID']);
        expect(calls).to.include('ios.shutdown USER-UDID');
        expect(state.devices[0].booted).to.equal(false);
    });

    it('routes panel quick actions (appearance, textSize, openUrl, openSettings, back) to the device backend', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const userCaller: QaapDeviceCaller = { kind: 'user', conversationId: QAAP_DEVICE_PANEL_CONVERSATION_ID };
        const actions: string[] = [];
        Object.assign(service['ios'], {
            setAppearance: async (_id: string, mode: string) => { actions.push(`appearance:${mode}`); },
            stepTextSize: async (_id: string, dir: string) => { actions.push(`textSize:${dir}`); },
            openUrl: async (_id: string, url: string) => { actions.push(`openUrl:${url}`); },
            openSettings: async () => { actions.push('openSettings'); }
        });

        await service.open(userCaller, { deviceId: 'USER-UDID' });
        await service.input({ deviceId: 'USER-UDID', kind: 'appearance', mode: 'toggle' });
        await service.input({ deviceId: 'USER-UDID', kind: 'textSize', direction: 'increment' });
        await service.input({ deviceId: 'USER-UDID', kind: 'openUrl', url: 'https://qaaq.dev' });
        await service.input({ deviceId: 'USER-UDID', kind: 'openSettings' });
        expect(actions).to.deep.equal([
            'appearance:toggle',
            'textSize:increment',
            'openUrl:https://qaaq.dev',
            'openSettings'
        ]);
    });

    it('runs openUrl natively inside device_flow and disambiguates by platform when iOS and Android are both open in the panel', async () => {
        const androidDevice: QaapDevice = {
            hostId: 'local',
            id: 'Pixel_API_36',
            platform: 'android',
            name: 'Pixel API 36',
            booted: true,
            serial: 'emulator-5554',
            ownedByQaaq: false
        };
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const openedUrls: string[] = [];
        Object.assign(service['ios'], {
            openUrl: async (id: string, url: string) => { openedUrls.push(`ios:${id}:${url}`); }
        });
        Object.assign(service['android'], {
            status: async () => ({ platform: 'android', available: true }),
            list: async () => [{ ...androidDevice }],
            ensureAwake: async () => undefined,
            openUrl: async (serial: string, url: string) => { openedUrls.push(`android:${serial}:${url}`); }
        });
        Object.assign(service['cli'], {
            runBatchInternal: async (_device: QaapDevice, steps: { command: string }[]) => ({
                exitCode: 0,
                stdout: '',
                stderr: '',
                json: {
                    success: true,
                    data: {
                        results: steps.map(step => ({
                            ok: true,
                            durationMs: 20,
                            data: step.command === 'snapshot' ? { nodes: [{ ref: '@e1', kind: 'button', label: 'Continue', hittable: true }] } : {}
                        }))
                    }
                }
            }),
            snapshotInternal: async (device: QaapDevice) => ({
                exitCode: 0,
                stdout: '',
                stderr: '',
                json: {
                    success: true,
                    data: {
                        nodes: [{ ref: '@e1', kind: 'button', label: device.platform === 'ios' ? 'iOS Button' : 'Android Button', hittable: true }]
                    }
                }
            })
        });

        const panelCaller: QaapDeviceCaller = { kind: 'user', conversationId: QAAP_DEVICE_PANEL_CONVERSATION_ID };
        await service.open(panelCaller, { deviceId: 'USER-UDID' });
        await service.open(panelCaller, { deviceId: 'Pixel_API_36' });

        // Without platform or deviceId, having both open in the panel is rejected as ambiguous.
        const ambiguousFlow = await service.flow(CONVERSATION_A, { steps: [{ op: 'openUrl', url: 'myapp://home' }], includeTree: false }).catch(e => e);
        expect(ambiguousFlow).to.be.instanceOf(QaapDeviceError);
        expect((ambiguousFlow as QaapDeviceError).code).to.equal('invalid');

        // With platform: 'ios', device_flow attaches cleanly to the iOS simulator and runs openUrl natively.
        const iosFlow = await service.flow(CONVERSATION_A, {
            platform: 'ios',
            steps: [{ op: 'openUrl', url: 'myapp://ios-link' }],
            includeTree: false
        });
        expect(iosFlow.ok).to.equal(true);
        expect(iosFlow.deviceId).to.equal('USER-UDID');
        expect(iosFlow.steps[0].detail).to.equal('myapp://ios-link');

        // With platform: 'android', device_flow attaches cleanly to the Android emulator and runs openUrl natively.
        const androidFlow = await service.flow(CONVERSATION_A, {
            platform: 'android',
            steps: [{ op: 'openUrl', url: 'myapp://android-link' }],
            includeTree: false
        });
        expect(androidFlow.ok).to.equal(true);
        expect(androidFlow.deviceId).to.equal('Pixel_API_36');

        expect(openedUrls).to.deep.equal([
            'ios:USER-UDID:myapp://ios-link',
            'android:emulator-5554:myapp://android-link'
        ]);

        // device_find also disambiguates cleanly by platform across both open devices.
        const iosFind = await service.find(CONVERSATION_A, { platform: 'ios', query: 'iOS' });
        expect(iosFind.lines[0]).to.contain('iOS Button');
        const androidFind = await service.find(CONVERSATION_A, { platform: 'android', query: 'Android' });
        expect(androidFind.lines[0]).to.contain('Android Button');
    });

    it('lists apps, runs app actions (launch/relaunch/terminate), and installs validated packages', async () => {
        const { service } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const ops: string[] = [];
        Object.assign(service['ios'], {
            listApps: async () => [{ id: 'com.example.demo', name: 'Demo' }],
            launchApp: async (_id: string, appId: string) => { ops.push(`launch:${appId}`); },
            terminateApp: async (_id: string, appId: string) => { ops.push(`terminate:${appId}`); },
            installApp: async (_id: string, appPath: string) => { ops.push(`install:${appPath}`); }
        });
        Object.assign(service, {
            verifyInstallPackagePathOnDisk: (p: string) => p
        });

        const panelCaller: QaapDeviceCaller = { kind: 'user', conversationId: QAAP_DEVICE_PANEL_CONVERSATION_ID };
        await service.open(panelCaller, { deviceId: 'USER-UDID' });

        const listed = await service.listApps('USER-UDID');
        expect(listed.apps).to.deep.equal([{ id: 'com.example.demo', name: 'Demo' }]);

        await service.appAction({ deviceId: 'USER-UDID', appId: 'com.example.demo', action: 'launch' });
        await service.appAction({ deviceId: 'USER-UDID', appId: 'com.example.demo', action: 'relaunch' });
        await service.appAction({ deviceId: 'USER-UDID', appId: 'com.example.demo', action: 'terminate' });
        const installed = await service.installApp({ deviceId: 'USER-UDID', path: '/tmp/Demo.app' });
        expect(installed).to.deep.equal({ deviceId: 'USER-UDID', installed: true, appName: 'Demo.app' });

        expect(ops).to.deep.equal([
            'launch:com.example.demo',
            'terminate:com.example.demo',
            'launch:com.example.demo',
            'terminate:com.example.demo',
            'install:/tmp/Demo.app'
        ]);

        // Rejects wrong extension (.apk on iOS).
        const wrongExt = await service.installApp({ deviceId: 'USER-UDID', path: '/tmp/app.apk' }).catch(e => e);
        expect(wrongExt).to.be.instanceOf(QaapDeviceError);
        expect((wrongExt as QaapDeviceError).code).to.equal('invalid');
    });

    it('humanizes raw agent-device CLI errors and strips internal log paths for the panel toast', () => {
        const raw = 'Error (TEXT_INPUT_NOT_FOCUSED): No focused text input was available for typing.'
            + ' Next: Run snapshot to check the screen. Log: /Users/jc/.qaap/devices/runner.log';
        expect(humanizeAgentDeviceError('type', raw)).to.equal('Tap a text field on the device before typing.');
        const generic = 'Error (TIMEOUT): Something went wrong. Next: retry later. Log: /Users/jc/.qaap/log.txt';
        expect(humanizeAgentDeviceError('tap', generic)).to.equal('Something went wrong.');
        expect(humanizeAgentDeviceError('tap', generic)).to.not.include('/Users/');
    });

    it('rotates an iOS simulator portrait <-> landscape-left and updates the native bridge orientation', async () => {
        const { service, calls } = serviceWith({ enabled: true, ios: { devices: [USER_BOOTED] } });
        const orientations: boolean[] = [];
        Object.assign(service, {
            nativeBridge: {
                isSupported: () => true,
                disposeAllSync: () => undefined,
                openIosSession: async () => ({
                    onFrame: () => undefined,
                    onExit: () => undefined,
                    sendTap: () => true,
                    sendTouch: () => true,
                    sendSwipe: () => true,
                    sendHome: () => true,
                    requestFrame: () => true,
                    setPaused: () => true,
                    setOrientation: (landscape: boolean) => { orientations.push(landscape); return true; },
                    isAlive: () => true,
                    stderrTail: () => '',
                    close: () => undefined
                })
            }
        });

        const panelCaller: QaapDeviceCaller = { kind: 'user', conversationId: QAAP_DEVICE_PANEL_CONVERSATION_ID };
        await service.open(panelCaller, { deviceId: 'USER-UDID' });
        await service.input({ deviceId: 'USER-UDID', kind: 'rotate' });
        await service.input({ deviceId: 'USER-UDID', kind: 'rotate' });

        expect(calls).to.include('cli.run USER-UDID orientation landscape-left');
        expect(calls).to.include('cli.run USER-UDID orientation portrait');
        expect(orientations).to.deep.equal([true, false]);
    });
});
