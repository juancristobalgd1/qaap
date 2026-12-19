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
import { QaapDevice, QaapDeviceCaller, QaapDeviceError, QaapDevicePlatformStatus } from '../common/qaap-device-protocol';
import { QaapAgentDeviceCli } from './qaap-agent-device-cli';
import { QaapAndroidEmulatorBackend } from './qaap-android-emulator-backend';
import { QaapDeviceLedger, QaapDeviceLedgerEntry } from './qaap-device-ledger';
import { QaapIosNativeSession } from './qaap-device-native-bridge';
import { QaapDeviceService } from './qaap-device-service';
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
        expect(calls.filter(call => call.startsWith('cli.run'))).to.deep.equal([]);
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
