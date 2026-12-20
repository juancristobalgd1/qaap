// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import type { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { isQaapCloudHandoffEnabled } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QAAP_CLOUD_HANDOFF_POWER_EVENTS, type QaapCloudHandoffPowerEvent } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapCloudHandoffMainBridge } from './qaap-cloud-handoff-main-bridge';

/** The slice of Electron this class uses, injectable so specs run without Electron. */
export const QaapCloudHandoffPowerSource = Symbol('QaapCloudHandoffPowerSource');
export interface QaapCloudHandoffPowerSource {
    /** Resolves once the app is ready (`powerMonitor` cannot be used before). */
    whenReady(): Promise<void>;
    on(event: QaapCloudHandoffPowerEvent, listener: () => void): void;
    startBlocker(): number;
    stopBlocker(id: number): void;
}

/** Electron is loaded on first use, so this file (and its spec) never needs the Electron runtime. */
export function createElectronQaapCloudHandoffPowerSource(): QaapCloudHandoffPowerSource {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const electron = (): typeof import('electron') => require('electron');
    return {
        whenReady: () => electron().app.whenReady(),
        on: (event, listener) => { (electron().powerMonitor as unknown as { on(name: string, handler: () => void): void }).on(event, listener); },
        startBlocker: () => electron().powerSaveBlocker.start('prevent-app-suspension'),
        stopBlocker: id => electron().powerSaveBlocker.stop(id),
    };
}

/**
 * Forwards the computer's sleep / wake to the desktop backend for the automatic cloud handoff
 * (`doc/qaap-auto-cloud-handoff.md`): `suspend`, `resume` and `unlock-screen` (never `lock-screen`) become
 * `{ qaapCloudHandoff: 'power', event }`. While the backend reports a mirror upload or bring-back in progress, the app
 * holds a `prevent-app-suspension` blocker so an idle sleep does not cut the transfer (it cannot stop a lid close).
 */
@injectable()
export class QaapCloudHandoffPowerMonitor implements ElectronMainApplicationContribution {

    @inject(QaapCloudHandoffMainBridge)
    protected readonly bridge: QaapCloudHandoffMainBridge;

    @inject(QaapCloudHandoffPowerSource) @optional()
    protected readonly source: QaapCloudHandoffPowerSource | undefined;

    protected blockerId: number | undefined;
    protected started = false;

    onStart(): void {
        if (!isQaapCloudHandoffEnabled()) {
            console.info('[qaap-power] not monitoring: QAAP_CLOUD_HANDOFF is off');
            return;
        }
        this.start().catch(error => console.warn('[qaap-power] power monitor failed', error instanceof Error ? error.message : String(error)));
    }

    /** Subscribes once the app is ready. Idempotent. */
    async start(): Promise<void> {
        if (this.started) {
            return;
        }
        this.started = true;
        const source = this.source ?? createElectronQaapCloudHandoffPowerSource();
        await source.whenReady();
        for (const event of QAAP_CLOUD_HANDOFF_POWER_EVENTS) {
            source.on(event, () => {
                console.info(`[qaap-power] ${event}`);
                this.bridge.sendPower(event);
            });
        }
        console.info(`[qaap-power] monitoring ${QAAP_CLOUD_HANDOFF_POWER_EVENTS.join(', ')}`);
        this.bridge.onDidChangeBusy(busy => this.setBlocker(source, busy));
    }

    protected setBlocker(source: QaapCloudHandoffPowerSource, busy: boolean): void {
        if (busy && this.blockerId === undefined) {
            this.blockerId = source.startBlocker();
            console.info('[qaap-power] keeping the system awake: a handoff transfer is running');
        } else if (!busy && this.blockerId !== undefined) {
            console.info('[qaap-power] transfer finished, releasing the wake lock');
            source.stopBlocker(this.blockerId);
            this.blockerId = undefined;
        }
    }
}
