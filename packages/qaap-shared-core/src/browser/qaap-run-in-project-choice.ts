// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** The part of `Storage` this store uses, so a spec can pass a plain object. */
export interface QaapRunInProjectChoiceStorage {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

/** The last "Run in" choice of one project: a linked computer, or `deviceId: undefined` for an explicit Cloud. */
export interface QaapRunInProjectChoiceValue {
    readonly deviceId: string | undefined;
}

const STORAGE_KEY = 'qaap.handoff.runInByProject';
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
/** Stored for an explicit Cloud: an empty string, which no device id can be. */
const CLOUD_MARK = '';

/**
 * "Run in" per project (web / phone): the computer, or Cloud, the person picked last for a project in this browser, so
 * a reopened app keeps it. A per-browser convenience only. Whether the computer is still linked and online is checked by
 * the composer against the device list, not here. Storage can be unavailable (private windows, blocked site data): then
 * the choice is simply not kept.
 */
export class QaapRunInProjectChoice {

    constructor(protected readonly resolveStorage: () => QaapRunInProjectChoiceStorage | undefined = () => window.localStorage) { }

    /** The project's saved choice, or `undefined` when the person never chose one here. */
    read(projectId: string): QaapRunInProjectChoiceValue | undefined {
        const saved = this.readAll()[projectId];
        if (saved === undefined) {
            return undefined;
        }
        return { deviceId: saved === CLOUD_MARK ? undefined : saved };
    }

    /** Saves the project's choice; `undefined` saves an explicit Cloud. An id that is not a device id is not saved. */
    write(projectId: string, deviceId: string | undefined): void {
        if (deviceId !== undefined && !DEVICE_ID_PATTERN.test(deviceId)) {
            return;
        }
        this.writeAll({ ...this.readAll(), [projectId]: deviceId ?? CLOUD_MARK });
    }

    /** Drops the project's saved choice (a local place was picked, or the choice is no longer wanted). */
    forget(projectId: string): void {
        const all = { ...this.readAll() };
        if (!(projectId in all)) {
            return;
        }
        delete all[projectId];
        this.writeAll(all);
    }

    protected readAll(): Record<string, string> {
        try {
            const raw = this.resolveStorage()?.getItem(STORAGE_KEY);
            if (!raw) {
                return {};
            }
            const parsed: unknown = JSON.parse(raw);
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                return {};
            }
            const result: Record<string, string> = {};
            for (const [projectId, value] of Object.entries(parsed as Record<string, unknown>)) {
                if (typeof value === 'string' && (value === CLOUD_MARK || DEVICE_ID_PATTERN.test(value))) {
                    result[projectId] = value;
                }
            }
            return result;
        } catch {
            return {};
        }
    }

    protected writeAll(all: Record<string, string>): void {
        try {
            const storage = this.resolveStorage();
            if (!storage) {
                return;
            }
            if (Object.keys(all).length === 0) {
                storage.removeItem(STORAGE_KEY);
            } else {
                storage.setItem(STORAGE_KEY, JSON.stringify(all));
            }
        } catch {
            // Storage blocked: the choice is not kept.
        }
    }
}
