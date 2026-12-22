// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const STORAGE_KEY = 'qaap.handoff.runNewTasksOn';
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * "Run new tasks on" (Settings → Remote, web / phone): the linked computer new tasks run on by default in this browser.
 * A per-browser convenience only, never shared between devices. Unset means Cloud. Storage can be unavailable (private
 * windows, blocked site data): then the choice is simply not kept.
 */
export class QaapRunNewTasksOnDefault {

    /** The device id of the default computer, or `undefined` for Cloud. */
    static read(): string | undefined {
        try {
            const value = window.localStorage.getItem(STORAGE_KEY);
            return value && DEVICE_ID_PATTERN.test(value) ? value : undefined;
        } catch {
            return undefined;
        }
    }

    /** Saves the default computer; `undefined` restores Cloud. */
    static write(deviceId: string | undefined): void {
        try {
            if (deviceId && DEVICE_ID_PATTERN.test(deviceId)) {
                window.localStorage.setItem(STORAGE_KEY, deviceId);
            } else {
                window.localStorage.removeItem(STORAGE_KEY);
            }
        } catch {
            // Storage blocked: the choice is not kept.
        }
    }
}
