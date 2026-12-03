// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { RemoteCopyRegistryImpl } from '@theia/remote/lib/electron-node/setup/remote-copy-contribution';

/**
 * Theia's registry can only register files below the application directory: `file(path, target)` joins
 * `target` onto `path`, and `glob`/`directory` cannot filter. Qaap's files live outside it when the app runs from a
 * source checkout (hoisted `node_modules`) and must be filtered (specs, type declarations, source maps), so this
 * registry adds one thing: a file at an absolute path with an exact target.
 *
 * The archive step (`RemoteCopyService.copyToRemote`) already accepts absolute paths and uses `target` as the entry name.
 */
@injectable()
export class QaapRemoteCopyRegistry extends RemoteCopyRegistryImpl {

    /** Registers the file at `source` (absolute) to be written to `target` (POSIX path inside the remote application directory). */
    addFile(source: string, target: string): void {
        this.files.push({ path: source, target });
    }

    /**
     * Leaves source maps out of what Theia's `glob`/`directory` register (`lib/frontend` alone has ~200 MB of them, more
     * than half of the archive each new build uploads through the SSH connection). The remote window runs without them;
     * stack traces still name the bundle and line.
     */
    override async doGlob(pattern: string, cwd: string, target?: string): Promise<void> {
        const before = this.files.length;
        await super.doGlob(pattern, cwd, target);
        for (let index = this.files.length - 1; index >= before; index--) {
            if (this.files[index].target.endsWith('.map')) {
                this.files.splice(index, 1);
            }
        }
    }
}
