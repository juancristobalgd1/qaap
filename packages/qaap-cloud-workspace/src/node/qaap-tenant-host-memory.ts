// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import { injectable } from '@theia/core/shared/inversify';

export interface QaapHostMemory {
    readonly totalMb: number;
    readonly availableMb: number;
}

/**
 * Memory of the machine this process runs on. A Linux container without lxcfs reads the host's `/proc/meminfo`,
 * not its own cgroup limit, so the control plane sees the machine its tenants share. Whether that is also the
 * machine of the Docker daemon is checked by the caller against the daemon's own `MemTotal`.
 */
@injectable()
export class QaapTenantHostMemory {

    async read(): Promise<QaapHostMemory | undefined> {
        try {
            return this.parse(await this.readMeminfo());
        } catch {
            return undefined;
        }
    }

    protected readMeminfo(): Promise<string> {
        return fs.promises.readFile('/proc/meminfo', 'utf8');
    }

    protected parse(meminfo: string): QaapHostMemory | undefined {
        const megabytes = (field: string): number | undefined => {
            const match = new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm').exec(meminfo);
            return match ? Math.floor(Number(match[1]) / 1024) : undefined;
        };
        const totalMb = megabytes('MemTotal');
        const availableMb = megabytes('MemAvailable');
        return totalMb && availableMb !== undefined ? { totalMb, availableMb } : undefined;
    }
}
