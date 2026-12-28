// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

const UNITS = ['B', 'KiB', 'MiB', 'GiB'];

/** Human readable size of a workspace, in binary units. */
export function formatStorageSize(bytes: number): string {
    let value = bytes;
    let unit = 0;
    while (value >= 1000 && unit < UNITS.length - 1) {
        value /= 1000;
        unit++;
    }
    return `${Math.round(value * 10) / 10} ${UNITS[unit]}`;
}
