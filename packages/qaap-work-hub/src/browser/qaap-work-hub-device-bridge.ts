// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The Work Hub right panel's "Device" view hosts the iOS Simulator / Android Emulator panel of
// `@theia/qaap-devices`. The panel itself is DOM-only (no DI), so the DI side registers how to mount
// the device widget here and the panel asks for it.

/** How the right panel mounts the device widget into its own element. */
export interface QaapWorkHubDeviceViewHost {
    /** `true` when device support runs in this app (desktop with Xcode or the Android SDK). */
    isEnabled(): boolean;
    /** Mounts the device widget into `container` (moving it out of any Theia shell area). No-op when already there. */
    attach(container: HTMLElement): void;
    /** Unmounts it when it is mounted in `container` (the widget stops its live stream while detached). */
    detach(container: HTMLElement): void;
}

let deviceViewHost: QaapWorkHubDeviceViewHost | undefined;

export function setQaapWorkHubDeviceViewHost(host: QaapWorkHubDeviceViewHost | undefined): void {
    deviceViewHost = host;
}

export function getQaapWorkHubDeviceViewHost(): QaapWorkHubDeviceViewHost | undefined {
    return deviceViewHost;
}
