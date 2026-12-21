// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapCloudHandoffMainBridge } from './qaap-cloud-handoff-main-bridge';
import { QaapCloudHandoffPowerMonitor, type QaapCloudHandoffPowerSource } from './qaap-cloud-handoff-power-monitor';
import { QaapDesktopCaffeinate, type QaapDesktopCaffeinateSource } from './qaap-desktop-caffeinate';
import type { QaapBatteryReading } from './qaap-desktop-power-policy';
import { QaapDesktopSettingsStore } from './qaap-desktop-settings-store';

class FakeSource implements QaapDesktopCaffeinateSource {
    /** Ids currently held, as Electron would track them. */
    readonly held = new Set<number>();
    readonly log: string[] = [];
    battery: QaapBatteryReading | undefined = { percent: 80, onBattery: true };
    nextId: number;
    /** Currently registered power-source listeners, as `powerMonitor` would track them. */
    readonly powerListeners = new Set<() => void>();
    sourceChange: (() => void) | undefined = () => this.powerListeners.forEach(listener => listener());
    constructor(firstId: number) {
        this.nextId = firstId;
    }
    startBlocker(): number {
        const id = this.nextId++;
        this.held.add(id);
        this.log.push(`start:${id}`);
        return id;
    }
    stopBlocker(id: number): void {
        this.held.delete(id);
        this.log.push(`stop:${id}`);
    }
    async readBattery(): Promise<QaapBatteryReading | undefined> {
        return this.battery;
    }
    onPowerSourceChange(listener: () => void): () => void {
        this.powerListeners.add(listener);
        return () => { this.powerListeners.delete(listener); };
    }
}

function createBridge(): QaapCloudHandoffMainBridge {
    const bridge = new QaapCloudHandoffMainBridge() as unknown as Record<string, unknown>;
    bridge.link = { isLinked: () => false };
    return bridge as unknown as QaapCloudHandoffMainBridge;
}

function createSettings(initial: { caffeinateWhileAgentsRunning: boolean }): QaapDesktopSettingsStore {
    const store = new QaapDesktopSettingsStore();
    Object.assign(store, { file: { filePath: '/nonexistent/qaap-desktop-settings.json' }, current: { ...initial, restartAutomaticallyOnUpdate: true } });
    (store as unknown as { write(): void }).write = () => undefined;
    return store;
}

describe('QaapDesktopCaffeinate', () => {
    let bridge: QaapCloudHandoffMainBridge;
    let settings: QaapDesktopSettingsStore;
    let source: FakeSource;
    let caffeinate: QaapDesktopCaffeinate;
    const reportTurns = (running: number): void => (bridge as unknown as { reportAgentTurns(n: number): void }).reportAgentTurns(running);

    function create(enabled: boolean): void {
        bridge = createBridge();
        settings = createSettings({ caffeinateWhileAgentsRunning: enabled });
        source = new FakeSource(100);
        caffeinate = new QaapDesktopCaffeinate();
        Object.assign(caffeinate, { bridge, settings, injectedSource: source });
        caffeinate.start();
    }

    afterEach(() => {
        caffeinate.onStop();
    });

    const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('holds the blocker while a turn runs and releases it when the last one ends', async () => {
        create(true);
        await settle();
        expect(source.held.size).to.equal(0);
        reportTurns(1);
        await settle();
        reportTurns(2);
        await settle();
        expect(source.log).to.deep.equal(['start:100']);
        reportTurns(0);
        await settle();
        expect(source.held.size).to.equal(0);
    });

    it('does nothing while the option is off, and follows the option live', async () => {
        create(false);
        reportTurns(1);
        await settle();
        expect(source.held.size).to.equal(0);
        settings.set({ caffeinateWhileAgentsRunning: true });
        await settle();
        expect(source.held.size).to.equal(1);
        settings.set({ caffeinateWhileAgentsRunning: false });
        await settle();
        expect(source.held.size).to.equal(0);
    });

    it('releases below 10 % on battery and takes the lock again once plugged in', async () => {
        create(true);
        source.battery = { percent: 9, onBattery: true };
        reportTurns(1);
        await settle();
        expect(source.held.size).to.equal(0);
        source.battery = { percent: 9, onBattery: false };
        source.sourceChange?.();
        await settle();
        expect(source.held.size).to.equal(1);
        source.battery = { percent: 7, onBattery: true };
        source.sourceChange?.();
        await settle();
        expect(source.held.size).to.equal(0);
    });

    it('registers a single power-source subscription across turn cycles and removes it when the turns end', async () => {
        create(true);
        for (let cycle = 0; cycle < 3; cycle++) {
            reportTurns(1);
            await settle();
            reportTurns(2);
            await settle();
            expect(source.powerListeners.size).to.equal(1);
            reportTurns(0);
            await settle();
            expect(source.powerListeners.size).to.equal(0);
        }
        reportTurns(1);
        await settle();
        caffeinate.onStop();
        expect(source.powerListeners.size).to.equal(0);
    });

    it('reports the power status, including the release for a low battery', async () => {
        create(true);
        expect(caffeinate.getPowerStatus()).to.deep.equal({ caffeinateEnabled: true, agentTurns: 0, releasedForLowBattery: false });
        source.battery = { percent: 9, onBattery: true };
        reportTurns(2);
        await settle();
        expect(caffeinate.getPowerStatus()).to.deep.equal({ caffeinateEnabled: true, agentTurns: 2, batteryPercent: 9, releasedForLowBattery: true });
        source.battery = { percent: 40, onBattery: true };
        source.sourceChange?.();
        await settle();
        expect(caffeinate.getPowerStatus()).to.deep.equal({ caffeinateEnabled: true, agentTurns: 2, batteryPercent: 40, releasedForLowBattery: false });
        reportTurns(0);
        await settle();
        expect(caffeinate.getPowerStatus().releasedForLowBattery).to.equal(false);
        expect(caffeinate.getPowerStatus().batteryPercent).to.equal(undefined);
    });

    it('keeps its blocker independent of the handoff transfer blocker', async () => {
        create(true);
        // The handoff power monitor shares the same Electron: its blocker ids come from the same counter.
        const handoffHeld = new Set<number>();
        const handoffSource: QaapCloudHandoffPowerSource = {
            whenReady: async () => undefined,
            on: () => undefined,
            startBlocker: () => { const id = source.nextId++; handoffHeld.add(id); return id; },
            stopBlocker: id => { handoffHeld.delete(id); },
        };
        const monitor = new QaapCloudHandoffPowerMonitor();
        Object.assign(monitor, { bridge, source: handoffSource });
        await monitor.start();

        const bridgeInternals = bridge as unknown as { reportBusy(busy: boolean): void };
        reportTurns(1);
        await settle();
        bridgeInternals.reportBusy(true);
        expect(source.held.size).to.equal(1);
        expect(handoffHeld.size).to.equal(1);

        // The transfer ends while a turn still runs: caffeinate keeps its own lock.
        bridgeInternals.reportBusy(false);
        expect(handoffHeld.size).to.equal(0);
        expect(source.held.size).to.equal(1);

        // And the other way round: the turns end while a transfer runs.
        bridgeInternals.reportBusy(true);
        reportTurns(0);
        await settle();
        expect(source.held.size).to.equal(0);
        expect(handoffHeld.size).to.equal(1);
    });
});
