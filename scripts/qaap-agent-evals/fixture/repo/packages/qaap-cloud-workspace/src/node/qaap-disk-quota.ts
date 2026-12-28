// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export interface DiskQuota {
    limitBytes: number;
    usedBytes: number;
}

export function remainingBytes(quota: DiskQuota): number {
    return Math.max(0, quota.limitBytes - quota.usedBytes);
}

export function canWrite(quota: DiskQuota, bytes: number): boolean {
    return bytes <= remainingBytes(quota);
}
