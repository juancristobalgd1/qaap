// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { EventEmitter } from 'events';
import {
    qaapCloudHandoffInProcessControl,
    type QaapCloudHandoffBridgeMessage,
    type QaapCloudHandoffPowerEvent,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapCloudHandoffMainBridge } from './qaap-cloud-handoff-main-bridge';
import { QaapCloudHandoffPowerMonitor, type QaapCloudHandoffPowerSource } from './qaap-cloud-handoff-power-monitor';

class FakePowerSource implements QaapCloudHandoffPowerSource {
    readonly emitter = new EventEmitter();
    readonly names: string[] = [];
    readonly blockers: Array<'start' | 'stop'> = [];
    nextId = 7;
    ready = Promise.resolve();
    whenReady(): Promise<void> {
        return this.ready;
    }
    on(event: QaapCloudHandoffPowerEvent, listener: () => void): void {
        this.names.push(event);
        this.emitter.on(event, listener);
    }
    startBlocker(): number {
        this.blockers.push('start');
        return this.nextId++;
    }
    stopBlocker(): void {
        this.blockers.push('stop');
    }
}

function createBridge(linked = true): QaapCloudHandoffMainBridge {
    const bridge = new QaapCloudHandoffMainBridge() as unknown as Record<string, unknown>;
    bridge.link = { isLinked: () => linked, linkStatus: () => ({ linked }), sendTransfer: async () => ({ status: 0, error: 'not_linked' }) };
    return bridge as unknown as QaapCloudHandoffMainBridge;
}

function createChild(): { child: EventEmitter & { connected: boolean; send(message: unknown): boolean }; sent: QaapCloudHandoffBridgeMessage[] } {
    const sent: QaapCloudHandoffBridgeMessage[] = [];
    const child = Object.assign(new EventEmitter(), { connected: true, send: (message: unknown): boolean => { sent.push(message as QaapCloudHandoffBridgeMessage); return true; } });
    return { child, sent };
}

describe('QaapCloudHandoffPowerMonitor and the main bridge (power, status, busy)', () => {
    let source: FakePowerSource;
    let bridge: QaapCloudHandoffMainBridge;
    let monitor: QaapCloudHandoffPowerMonitor;
    let control: ReturnType<typeof qaapCloudHandoffInProcessControl>;
    const target: Record<string, unknown> = {};

    beforeEach(() => {
        for (const key of Object.keys(target)) {
            delete target[key];
        }
        source = new FakePowerSource();
        bridge = createBridge();
        const raw = new QaapCloudHandoffPowerMonitor() as unknown as Record<string, unknown>;
        raw.bridge = bridge;
        raw.source = source;
        monitor = raw as unknown as QaapCloudHandoffPowerMonitor;
        control = qaapCloudHandoffInProcessControl();
        control.powerListeners.clear();
    });

    afterEach(() => control.powerListeners.clear());

    it('subscribes after the app is ready, to suspend, resume and unlock-screen only (never lock-screen)', async () => {
        let release: () => void = () => undefined;
        source.ready = new Promise(resolve => { release = resolve; });
        const starting = monitor.start();
        expect(source.names).to.deep.equal([]);
        release();
        await starting;
        expect(source.names).to.deep.equal(['suspend', 'resume', 'unlock-screen']);
        expect(source.names).to.not.include('lock-screen');
        await monitor.start();
        expect(source.names).to.have.length(3);
    });

    it('forwards each event to the retained backend child as { qaapCloudHandoff: "power", event }', async () => {
        const { child, sent } = createChild();
        bridge.attachToBackendProcess(child as never);
        await monitor.start();
        source.emitter.emit('suspend');
        source.emitter.emit('resume');
        source.emitter.emit('unlock-screen');
        source.emitter.emit('lock-screen');
        expect(sent.map(message => [message.qaapCloudHandoff, message.event])).to.deep.equal([['power', 'suspend'], ['power', 'resume'], ['power', 'unlock-screen']]);
        expect(sent.every(message => typeof message.id === 'string')).to.equal(true);
    });

    it('forwards to in-process listeners for a backend running under --no-cluster', async () => {
        const seen: string[] = [];
        control.powerListeners.add(event => seen.push(event));
        await monitor.start();
        source.emitter.emit('suspend');
        source.emitter.emit('lock-screen');
        source.emitter.emit('unlock-screen');
        expect(seen).to.deep.equal(['suspend', 'unlock-screen']);
    });

    it('stops sending to a child that went away', async () => {
        const { child, sent } = createChild();
        bridge.attachToBackendProcess(child as never);
        child.connected = false;
        await monitor.start();
        source.emitter.emit('suspend');
        expect(sent).to.deep.equal([]);
    });

    it('answers the cheap status question from the token vault, over IPC and in-process', async () => {
        const { child, sent } = createChild();
        bridge.attachToBackendProcess(child as never);
        child.emit('message', { qaapCloudHandoff: 'status', id: 's1' });
        expect(sent).to.deep.equal([{ qaapCloudHandoff: 'status-response', id: 's1', status: { linked: true } }]);
        const unlinked = createBridge(false);
        unlinked.installInProcess(target);
        expect(qaapCloudHandoffInProcessControl(target).status?.()).to.deep.equal({ linked: false });
    });

    it('holds the system awake only while the backend reports a transfer in progress', async () => {
        const { child } = createChild();
        bridge.attachToBackendProcess(child as never);
        await monitor.start();
        child.emit('message', { qaapCloudHandoff: 'busy', id: 'b1', busy: true });
        child.emit('message', { qaapCloudHandoff: 'busy', id: 'b2', busy: true });
        expect(source.blockers).to.deep.equal(['start']);
        child.emit('message', { qaapCloudHandoff: 'busy', id: 'b3', busy: false });
        child.emit('message', { qaapCloudHandoff: 'busy', id: 'b4', busy: false });
        expect(source.blockers).to.deep.equal(['start', 'stop']);
        // In-process backends report through the installed hook.
        bridge.installInProcess(target);
        qaapCloudHandoffInProcessControl(target).setBusy?.(true);
        expect(source.blockers).to.deep.equal(['start', 'stop', 'start']);
    });

    it('ignores messages that are not part of the bridge protocol', () => {
        const { child, sent } = createChild();
        bridge.attachToBackendProcess(child as never);
        child.emit('message', { something: 'else' });
        child.emit('message', 'ready');
        child.emit('message', { qaapCloudHandoff: 'nope', id: 'x' });
        expect(sent).to.deep.equal([]);
    });
});
