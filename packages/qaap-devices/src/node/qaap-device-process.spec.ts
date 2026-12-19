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

import { expect } from 'chai';
import { ChildProcess, spawn } from 'child_process';
import { terminateOwnedEmulatorsSync } from './qaap-device-process';

function exited(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
}

describe('terminateOwnedEmulatorsSync', () => {

    it('signals only the emulator of this AVD carrying this instance\'s owner token', async () => {
        const owned = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
        const foreign = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
        try {
            const qemu = '/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless';
            const listing = [
                `  ${owned.pid} ${qemu} -avd Qaaq_Phone -no-window -prop qaap.owner=token-a`,
                // Same AVD, another Qaaq instance's token: never touched.
                `  ${foreign.pid} ${qemu} -avd Qaaq_Phone -no-window -prop qaap.owner=token-b`,
                // Same token, another AVD: never touched.
                `  ${foreign.pid} ${qemu} -avd Medium_Phone_API_36.1 -prop qaap.owner=token-a`,
                // Not an emulator binary even if the arguments match.
                `  ${foreign.pid} /bin/sh -c echo -avd Qaaq_Phone qaap.owner=token-a`,
            ].join('\n');
            const ownedExit = exited(owned);
            expect(terminateOwnedEmulatorsSync('Qaaq_Phone', 'token-a', listing)).to.deep.equal([owned.pid]);
            const result = await ownedExit;
            if (process.platform === 'win32') {
                // Windows terminates via TerminateProcess, so Node reports a non-null exit code and signal null.
                expect(result.code !== null || result.signal !== null).to.equal(true);
            } else {
                expect(result.signal).to.equal('SIGTERM');
            }
            expect(foreign.exitCode).to.equal(null);
            expect(foreign.signalCode).to.equal(null);
        } finally {
            owned.kill();
            foreign.kill();
            await Promise.all([exited(owned), exited(foreign)]);
        }
    });
});
