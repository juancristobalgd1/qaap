// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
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

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PluginBuild } from 'esbuild';
import { nativeDependenciesPlugin } from './esbuild-plugin';

/**
 * Captures the `onEnd` callback that the native dependencies plugin registers, so the test can run it
 * the way esbuild does after a build, without running esbuild itself.
 */
function captureOnEnd(outdir: string): () => unknown {
    let onEnd: (() => unknown) | undefined;
    const build = {
        initialOptions: { outdir },
        onResolve: (): void => undefined,
        onLoad: (): void => undefined,
        onStart: (): void => undefined,
        onEnd: (callback: () => unknown): void => { onEnd = callback; },
    } as unknown as PluginBuild;
    nativeDependenciesPlugin({ trash: false, ripgrep: true, pty: false, nativeBindings: {} }).setup(build);
    assert.ok(onEnd, 'the plugin must register an onEnd callback');
    return onEnd!;
}

describe('nativeDependenciesPlugin', function (this: Mocha.Suite): void {

    // Writes temporary folders: a loaded CI machine can take longer than mocha's 2 s default.
    this.timeout(10000);

    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-plugin-spec-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('fails the build when a native copy fails, instead of reporting success and losing the error', async () => {
        // A regular file in place of the output folder makes every copy into it fail.
        const blocker = path.join(tempDir, 'blocker');
        fs.writeFileSync(blocker, '');
        const onEnd = captureOnEnd(path.join(blocker, 'out'));

        await assert.rejects(async () => onEnd(), 'a failed native copy must reject the onEnd promise');
    });
});
