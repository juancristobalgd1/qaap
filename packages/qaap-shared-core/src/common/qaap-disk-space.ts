// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** `GET`, desktop app only: free space of the volume where Qaap keeps its data and worktrees → {@link QaapDiskSpaceStatus}. */
export const QAAP_DISK_SPACE_API_PATH = '/qaap/api/system/disk-space';

const BYTES_PER_GIGABYTE = 1_000_000_000;
/** Below this the notice is a warning. */
export const QAAP_DISK_SPACE_WARNING_BYTES = 10 * BYTES_PER_GIGABYTE;
/** Below this the notice is an error: agents start failing. */
export const QAAP_DISK_SPACE_ERROR_BYTES = 3 * BYTES_PER_GIGABYTE;

export interface QaapDiskSpaceStatus {
    readonly freeBytes: number;
    readonly totalBytes: number;
    /** Name of this computer, when the backend knows it. */
    readonly hostName?: string;
}

export type QaapDiskSpaceLevel = 'ok' | 'warning' | 'error';

export namespace QaapDiskSpace {

    export function evaluate(freeBytes: number): QaapDiskSpaceLevel {
        if (!Number.isFinite(freeBytes) || freeBytes < 0) {
            return 'ok';
        }
        if (freeBytes < QAAP_DISK_SPACE_ERROR_BYTES) {
            return 'error';
        }
        return freeBytes < QAAP_DISK_SPACE_WARNING_BYTES ? 'warning' : 'ok';
    }

    /** Gigabytes (10^9 bytes, what the operating systems show) with 2 decimals: `2.35 GB`. */
    export function formatGigabytes(bytes: number): string {
        return `${(Math.max(0, bytes) / BYTES_PER_GIGABYTE).toFixed(2)} GB`;
    }

    /** Validates the endpoint's answer (`undefined` for anything else). */
    export function parseStatus(raw: unknown): QaapDiskSpaceStatus | undefined {
        if (!raw || typeof raw !== 'object') {
            return undefined;
        }
        const { freeBytes, totalBytes, hostName } = raw as { freeBytes?: unknown; totalBytes?: unknown; hostName?: unknown };
        if (typeof freeBytes !== 'number' || !Number.isFinite(freeBytes) || freeBytes < 0) {
            return undefined;
        }
        return {
            freeBytes,
            totalBytes: typeof totalBytes === 'number' && Number.isFinite(totalBytes) ? totalBytes : 0,
            ...(typeof hostName === 'string' && hostName.trim() ? { hostName: hostName.trim() } : {}),
        };
    }
}
