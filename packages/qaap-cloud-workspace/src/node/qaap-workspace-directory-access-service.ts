// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { resolveQaapReposRoot, resolveUserReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapWorkspaceDirectoryAccess } from '@theia/qaap-shared-core/lib/node/qaap-workspace-directory-access';
import * as fs from 'fs';
import * as path from 'path';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';

/**
 * Grants the agent uid of a hosted user access to directories the backend created after the tenant sweep (for example a
 * new local project). The directories must lie strictly inside `users/<login>/`; every path segment is checked with
 * `lstat` so a symlink cannot lead the grant outside that tree. Delegates the grant itself to
 * {@link QaapTenantSpawnService.grantAgentWorkspaceDirectories}, which uses the sweep's own ACL or group entries.
 */
@injectable()
export class QaapWorkspaceDirectoryAccessService implements QaapWorkspaceDirectoryAccess {

    @inject(QaapTenantSpawnService)
    protected readonly tenantSpawn: QaapTenantSpawnService;

    /** Grants `directories` (parent first) to the agent uid of `ownerLogin`; a no-op outside hosted tenant backends. */
    async grantAgentAccess(ownerLogin: string, directories: readonly string[]): Promise<void> {
        if (!this.tenantSpawn.isAgentWorkspaceDirectoryGrantApplicable()) {
            return;
        }
        const userRoot = resolveUserReposRoot(resolveQaapReposRoot(), ownerLogin);
        const checked = directories.map(directory => this.checkedDirectory(userRoot, directory));
        this.tenantSpawn.grantAgentWorkspaceDirectories(userRoot, checked);
    }

    /**
     * The absolute `directory` when it is a real directory strictly under `userRoot` with no symlink on the way; throws
     * otherwise. Protected so the spec can exercise it directly.
     */
    protected checkedDirectory(userRoot: string, directory: string): string {
        const resolved = path.resolve(directory);
        const relative = path.relative(userRoot, resolved);
        const outside = !relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`);
        if (outside) {
            throw new Error(`Refusing to grant the agent access outside its workspace: ${directory}`);
        }
        let current = userRoot;
        for (const segment of relative.split(path.sep)) {
            current = path.join(current, segment);
            if (fs.lstatSync(current).isSymbolicLink()) {
                throw new Error(`Refusing to grant the agent access through a symbolic link: ${current}`);
            }
        }
        if (!fs.lstatSync(resolved).isDirectory()) {
            throw new Error(`Refusing to grant the agent access to a path that is not a directory: ${resolved}`);
        }
        const realRoot = fs.realpathSync(userRoot);
        const realTarget = fs.realpathSync(resolved);
        if (path.relative(realRoot, realTarget).startsWith(`..${path.sep}`) || path.isAbsolute(path.relative(realRoot, realTarget))) {
            throw new Error(`Refusing to grant the agent access outside its workspace: ${directory}`);
        }
        return resolved;
    }
}
