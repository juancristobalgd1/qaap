// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as path from 'path';
import { findQaapExistingAncestor, QaapDiskSpaceFileSystem, readQaapDiskSpace } from './qaap-disk-space-endpoint';

function createFileSystem(existing: string[], volumes: Record<string, { free: number; total: number }>): QaapDiskSpaceFileSystem {
    return {
        exists: async target => existing.includes(target),
        statfs: async target => {
            const volume = volumes[target];
            if (!volume) {
                throw new Error(`no volume at ${target}`);
            }
            return { bavail: volume.free, bsize: 1, blocks: volume.total };
        },
    };
}

describe('qaap-disk-space-endpoint', () => {

    // Native absolute paths, so the expectations hold on Windows (path.resolve('/home/u') is a drive path there).
    const home = path.resolve('/home/u');
    const data = path.resolve('/data');

    it('measures the nearest existing ancestor of a root that was not created yet', async () => {
        const fileSystem = createFileSystem([home], {});
        expect(await findQaapExistingAncestor(path.join(home, '.qaap', 'workspaces'), fileSystem)).to.equal(home);
        expect(await findQaapExistingAncestor(home, fileSystem)).to.equal(home);
    });

    it('stops at the file system root when nothing exists', async () => {
        const fileSystem = createFileSystem([], {});
        expect(await findQaapExistingAncestor(path.resolve('/a/b'), fileSystem)).to.equal(path.resolve('/'));
    });

    it('reports free and total bytes of the volume', async () => {
        const fileSystem = createFileSystem([home], { [home]: { free: 5, total: 20 } });
        expect(await readQaapDiskSpace([path.join(home, '.qaap', 'workspaces'), path.join(home, '.qaap', 'qaap-worktrees')], 'My Mac', fileSystem))
            .to.deep.equal({ freeBytes: 5, totalBytes: 20, hostName: 'My Mac' });
    });

    it('reports the volume with the least free space when the roots live on different volumes', async () => {
        const fileSystem = createFileSystem([home, data], { [home]: { free: 50, total: 100 }, [data]: { free: 4, total: 80 } });
        expect(await readQaapDiskSpace([path.join(home, '.qaap', 'workspaces'), path.join(data, 'worktrees')], undefined, fileSystem))
            .to.deep.equal({ freeBytes: 4, totalBytes: 80 });
    });

    it('ignores a volume it cannot read and gives up when none can be read', async () => {
        const partial = createFileSystem([home, data], { [home]: { free: 7, total: 9 } });
        expect((await readQaapDiskSpace([path.join(data, 'x'), path.join(home, 'y')], undefined, partial))?.freeBytes).to.equal(7);
        const none = createFileSystem([data], {});
        expect(await readQaapDiskSpace([path.join(data, 'x')], undefined, none)).to.equal(undefined);
    });
});
