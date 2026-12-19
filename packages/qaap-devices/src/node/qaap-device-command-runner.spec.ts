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
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';

describe('QaapDeviceCommandRunner', () => {

    const runner = new QaapDeviceCommandRunner();

    it('returns stdout and exit code of a finished process', async () => {
        const result = await runner.run(process.execPath, ['-e', 'process.stdout.write("hi")']);
        expect(result.exitCode).to.equal(0);
        expect(result.stdout).to.equal('hi');
    });

    it('returns binary stdout unchanged when asked', async () => {
        const result = await runner.run(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0xff, 0x00, 0x7f]))'], { binary: true });
        expect(Buffer.isBuffer(result.stdout)).to.equal(true);
        expect([...(result.stdout as Buffer)]).to.deep.equal([0xff, 0x00, 0x7f]);
    });

    it('does not reject on a non-zero exit', async () => {
        const result = await runner.run(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(3)']);
        expect(result.exitCode).to.equal(3);
        expect(result.stderr).to.equal('boom');
    });

    it('reports a missing binary as exit 127 instead of throwing', async () => {
        const result = await runner.run('/nonexistent/qaap-device-binary', []);
        expect(result.exitCode).to.equal(127);
    });

    it('starts a detached process and returns its pid', async () => {
        const pid = await runner.spawnDetached(process.execPath, ['-e', 'setTimeout(() => {}, 50)']);
        expect(pid).to.be.greaterThan(0);
    });
});
