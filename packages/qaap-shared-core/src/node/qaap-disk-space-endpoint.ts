// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inject, injectable } from '@theia/core/shared/inversify';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { resolveQaapReposRoot, resolveQaapWorktreesRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QAAP_DISK_SPACE_API_PATH, type QaapDiskSpaceStatus } from '../common/qaap-disk-space';
import { QaapGithubAuthGuard } from './qaap-github-auth-guard';

/** The part of `fs.promises` this class needs, so specs do not need a real volume. */
export interface QaapDiskSpaceFileSystem {
    statfs(target: string): Promise<{ readonly bavail: number; readonly bsize: number; readonly blocks: number }>;
    exists(target: string): Promise<boolean>;
}

const nodeFileSystem: QaapDiskSpaceFileSystem = {
    statfs: target => fs.promises.statfs(target),
    exists: target => fs.promises.access(target).then(() => true, () => false),
};

/** The nearest ancestor of `target` that exists (the data root may not have been created yet). */
export async function findQaapExistingAncestor(target: string, fileSystem: QaapDiskSpaceFileSystem = nodeFileSystem): Promise<string> {
    let current = path.resolve(target);
    for (; ;) {
        if (await fileSystem.exists(current)) {
            return current;
        }
        const parent = path.dirname(current);
        if (parent === current) {
            return current;
        }
        current = parent;
    }
}

/**
 * Free space where Qaap keeps its clones and task worktrees. When they sit on different volumes the one with the least
 * free space is reported: it is the one that fills up first. `undefined` when no volume can be read.
 */
export async function readQaapDiskSpace(
    roots: readonly string[],
    hostName: string | undefined,
    fileSystem: QaapDiskSpaceFileSystem = nodeFileSystem,
): Promise<QaapDiskSpaceStatus | undefined> {
    let worst: { free: number; total: number } | undefined;
    for (const root of roots) {
        try {
            const stats = await fileSystem.statfs(await findQaapExistingAncestor(root, fileSystem));
            const free = stats.bavail * stats.bsize;
            if (!worst || free < worst.free) {
                worst = { free, total: stats.blocks * stats.bsize };
            }
        } catch {
            /* this volume cannot be read: the others still count */
        }
    }
    return worst ? { freeBytes: worst.free, totalBytes: worst.total, ...(hostName ? { hostName } : {}) } : undefined;
}

/**
 * `GET /qaap/api/system/disk-space` (desktop app only; 404 on the web build and on tenant backends): the free space of
 * the volume(s) holding the Qaap clones and task worktrees, for the Work Hub notice "almost out of disk space".
 */
@injectable()
export class QaapDiskSpaceEndpoint implements BackendApplicationContribution {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    configure(app: Application): void {
        app.get(QAAP_DISK_SPACE_API_PATH, (req, res) => { void this.handle(req, res); });
    }

    protected isServed(): boolean {
        return isQaapDesktopRuntime() && !isQaapTenantBackendMode();
    }

    protected async handle(req: Request, res: Response): Promise<void> {
        if (!this.isServed()) {
            res.status(404).json({ error: 'Not found' });
            return;
        }
        if (this.auth.authenticate(req).kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return;
        }
        const status = await readQaapDiskSpace(
            [resolveQaapReposRoot(), resolveQaapWorktreesRoot()],
            os.hostname().replace(/\.local$/i, '').trim() || undefined,
        );
        if (!status) {
            res.status(503).json({ error: 'Disk space is not available' });
            return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json(status);
    }
}
