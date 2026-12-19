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
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapDeviceLedger, QaapDeviceLedgerEntry } from './qaap-device-ledger';

const DEAD_PID = 999_999;

describe('QaapDeviceLedger', () => {

    let directory: string;
    let ledger: QaapDeviceLedger;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ledger-spec-'));
        ledger = new QaapDeviceLedger();
        const file = path.join(directory, 'qaaq-devices-ledger.json');
        Object.assign(ledger, {
            ledgerFile: () => file,
            isProcessAlive: (pid: number) => pid !== DEAD_PID,
            // Unknown start time: a live owner is then never reaped by the start-time rule.
            processStartedAt: () => undefined
        });
    });

    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    function entry(deviceId: string, ownerPid: number, ownedByQaaq = true): QaapDeviceLedgerEntry {
        return { platform: 'ios', deviceId, ownedByQaaq, ownerPid, ownerStartedAt: 1 };
    }

    it('adds, replaces and removes entries', async () => {
        await ledger.add(entry('A', process.pid));
        await ledger.add(entry('A', process.pid, false));
        await ledger.add(entry('B', process.pid));
        expect((await ledger.entries()).map(item => [item.deviceId, item.ownedByQaaq])).to.deep.equal([['A', false], ['B', true]]);
        await ledger.remove('ios', 'A');
        expect((await ledger.entries()).map(item => item.deviceId)).to.deep.equal(['B']);
    });

    it('takes only the entries whose owner process is dead and leaves live owners alone', async () => {
        await ledger.add(entry('dead-owner', DEAD_PID));
        await ledger.add(entry('live-owner', process.pid));
        await ledger.add(entry('dead-user-device', DEAD_PID, false));

        const dead = await ledger.takeDeadEntries();
        expect(dead.map(item => item.deviceId)).to.deep.equal(['dead-owner', 'dead-user-device']);
        expect((await ledger.entries()).map(item => item.deviceId)).to.deep.equal(['live-owner']);
    });

    it('treats a live owner whose start time differs as dead (the pid was reused)', async () => {
        const started = Date.now() - 60_000;
        Object.assign(ledger, { processStartedAt: () => started + 100_000 });
        // process.ppid is alive (isProcessAlive is overridden to true for it), and is not this process.
        await ledger.add({ ...entry('reused-pid', process.ppid), ownerStartedAt: started });
        expect((await ledger.takeDeadEntries()).map(item => item.deviceId)).to.deep.equal(['reused-pid']);
    });

    it('keeps a live owner whose start time matches within the tolerance', async () => {
        const started = Date.now() - 60_000;
        Object.assign(ledger, { processStartedAt: () => started + 1_000 });
        await ledger.add({ ...entry('same-process', process.ppid), ownerStartedAt: started });
        expect(await ledger.takeDeadEntries()).to.deep.equal([]);
        expect((await ledger.entries()).map(item => item.deviceId)).to.deep.equal(['same-process']);
    });

    it('reads a missing or corrupt file as empty', async () => {
        expect(await ledger.entries()).to.deep.equal([]);
        fs.writeFileSync(path.join(directory, 'qaaq-devices-ledger.json'), '{ not json');
        expect(await ledger.entries()).to.deep.equal([]);
    });

    it('writes atomically: no temporary file is left behind', async () => {
        await ledger.add(entry('A', process.pid));
        expect(fs.readdirSync(directory).filter(name => name.endsWith('.tmp'))).to.deep.equal([]);
    });
});
