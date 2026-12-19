// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { QaapDevicesFrontendContribution, type QaapDevicePanelHost } from '@theia/qaap-devices/lib/browser/qaap-devices-frontend-contribution';
import { setQaapWorkHubDeviceViewHost } from './qaap-work-hub-device-bridge';
import { resolveWorkHubAuxPanelForSettingsToggle } from './mobile-projects-execution-surface-tabs-ui';

/**
 * Puts the `@theia/qaap-devices` panel in the Work Hub right panel's "Device" view: registers how the view mounts the
 * device widget, and lets the device contribution reveal that view when an agent opens a simulator or emulator.
 */
@injectable()
export class QaapWorkHubDeviceContribution implements FrontendApplicationContribution, QaapDevicePanelHost {

    /** Optional: an app (or entry, e.g. the mobile bundle) without `@theia/qaap-devices` simply has no Device view. */
    @inject(QaapDevicesFrontendContribution) @optional()
    protected readonly devices?: QaapDevicesFrontendContribution;

    onStart(): void {
        const devices = this.devices;
        if (!devices) {
            return;
        }
        devices.setPanelHost(this);
        setQaapWorkHubDeviceViewHost({
            isEnabled: () => devices.isEnabled(),
            attach: container => devices.attachTo(container),
            detach: container => devices.detachFrom(container),
        });
    }

    /** Opens the right panel on its "Device" view; `false` when the Work Hub desktop layout is not on screen. */
    reveal(): boolean {
        return resolveWorkHubAuxPanelForSettingsToggle()?.openDevice() ?? false;
    }
}
