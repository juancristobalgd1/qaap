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

import { injectable } from '@theia/core/shared/inversify';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapDevicePlatform } from '../common/qaap-device-protocol';
import { processStartedAt } from './qaap-device-process';

/** `ps -o lstart` has one-second precision and `ownerStartedAt` is approximate: this much drift is the same process. */
const OWNER_START_TOLERANCE_MS = 5_000;

/**
 * A device Qaaq booted, recorded on disk so that a crash (SIGKILL, OOM, power loss) does not leave a simulator or
 * emulator running for ever. Entries carry the pid of the Qaaq process that booted the device.
 */
export interface QaapDeviceLedgerEntry {
    readonly platform: QaapDevicePlatform;
    /** iOS UDID or AVD name. */
    readonly deviceId: string;
    /** Android: the running serial, when known. */
    readonly serial?: string;
    /** Android: pid of the `emulator` process Qaaq started. */
    readonly emulatorPid?: number;
    /** Created by Qaaq (name prefix / AVD prefix / `qaap.owner` property): only these are shut down at startup. */
    readonly ownedByQaaq: boolean;
    readonly ownerPid: number;
    /** Epoch ms when the owner process started (approximate). */
    readonly ownerStartedAt: number;
}

/**
 * JSON file under the Qaaq devices directory. Writes are atomic (temporary file + rename) and serialized inside the
 * process. Several Qaaq processes may share the directory (desktop app, browser instance, tests): each only
 * reaps entries whose owner pid is dead and leaves the others alone.
 */
@injectable()
export class QaapDeviceLedger {

    private queue: Promise<unknown> = Promise.resolve();

    /** Overridable in tests. */
    protected ledgerFile(): string {
        return path.join(os.homedir(), '.qaap', 'devices', 'qaaq-devices-ledger.json');
    }

    /** Overridable in tests. */
    protected isProcessAlive(pid: number): boolean {
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
    }

    async entries(): Promise<QaapDeviceLedgerEntry[]> {
        return this.serialize(() => this.readEntries());
    }

    /** Records a device booted by this process. Replaces any entry for the same device. */
    async add(entry: QaapDeviceLedgerEntry): Promise<void> {
        await this.serialize(async () => {
            const entries = (await this.readEntries()).filter(existing => !sameDevice(existing, entry));
            entries.push(entry);
            await this.writeEntries(entries);
        });
    }

    /** Forgets a device (after it was shut down, or its session released it for good). */
    async remove(platform: QaapDevicePlatform, deviceId: string): Promise<void> {
        await this.serialize(async () => {
            const entries = await this.readEntries();
            const kept = entries.filter(entry => !sameDevice(entry, { platform, deviceId }));
            if (kept.length !== entries.length) {
                await this.writeEntries(kept);
            }
        });
    }

    /**
     * Removes and returns the entries whose owner process is no longer alive. Live owners' entries stay. The caller
     * decides what to do with the returned ones (shut down what is still booted and owned by Qaaq).
     */
    async takeDeadEntries(): Promise<QaapDeviceLedgerEntry[]> {
        return this.serialize(async () => {
            const entries = await this.readEntries();
            const dead = entries.filter(entry => this.isOwnerDead(entry));
            if (dead.length > 0) {
                await this.writeEntries(entries.filter(entry => !dead.includes(entry)));
            }
            return dead;
        });
    }

    /**
     * An owner is dead when its pid is gone, or when the pid is alive but its start time differs from the entry's
     * `ownerStartedAt` (the pid was reused by another process). An unknown start time never counts as dead.
     */
    protected isOwnerDead(entry: QaapDeviceLedgerEntry): boolean {
        if (entry.ownerPid === process.pid) {
            return false;
        }
        if (!this.isProcessAlive(entry.ownerPid)) {
            return true;
        }
        const started = this.processStartedAt(entry.ownerPid);
        return started !== undefined && Math.abs(started - entry.ownerStartedAt) > OWNER_START_TOLERANCE_MS;
    }

    /** Overridable in tests. Start time of a live process, or `undefined` when unknown. */
    protected processStartedAt(pid: number): number | undefined {
        return processStartedAt(pid);
    }

    /** The entry for this process, with its start time (for `add`). */
    static ownEntry(entry: Omit<QaapDeviceLedgerEntry, 'ownerPid' | 'ownerStartedAt'>): QaapDeviceLedgerEntry {
        return { ...entry, ownerPid: process.pid, ownerStartedAt: Date.now() - process.uptime() * 1000 };
    }

    protected async readEntries(): Promise<QaapDeviceLedgerEntry[]> {
        let text: string;
        try {
            text = await fs.promises.readFile(this.ledgerFile(), 'utf8');
        } catch {
            return [];
        }
        try {
            const parsed = JSON.parse(text) as { entries?: unknown };
            return Array.isArray(parsed.entries) ? parsed.entries.filter(isLedgerEntry) : [];
        } catch {
            return [];
        }
    }

    protected async writeEntries(entries: QaapDeviceLedgerEntry[]): Promise<void> {
        const file = this.ledgerFile();
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
        await fs.promises.writeFile(temporary, JSON.stringify({ version: 1, entries }, undefined, 2), 'utf8');
        await fs.promises.rename(temporary, file);
    }

    private serialize<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.queue.then(operation, operation);
        this.queue = next.catch(() => undefined);
        return next;
    }
}

function sameDevice(left: { platform: QaapDevicePlatform; deviceId: string }, right: { platform: QaapDevicePlatform; deviceId: string }): boolean {
    return left.platform === right.platform && left.deviceId === right.deviceId;
}

function isLedgerEntry(value: unknown): value is QaapDeviceLedgerEntry {
    if (typeof value !== 'object' || !value) {
        return false;
    }
    const entry = value as Record<string, unknown>;
    return (entry.platform === 'ios' || entry.platform === 'android')
        && typeof entry.deviceId === 'string'
        && typeof entry.ownedByQaaq === 'boolean'
        && typeof entry.ownerPid === 'number'
        && typeof entry.ownerStartedAt === 'number';
}
