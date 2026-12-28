// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRpcMessageLog } from './qaap-rpc-message-log';

describe('QaapRpcMessageLog', () => {

    const message = (size: number, fill = 0): Uint8Array => new Uint8Array(size).fill(fill);

    it('repeats only what the other side did not confirm', () => {
        const log = new QaapRpcMessageLog();
        [1, 2, 3].forEach(fill => log.append(message(1, fill), true));
        log.append(message(1, 4), false);
        log.acknowledge(1);
        expect(log.canResumeFrom(0)).to.equal(false);
        expect(log.resumeFrom(2).map(entry => entry[0])).to.deep.equal([3, 4]);
        expect(log.resumeFrom(4)).to.deep.equal([]);
        expect(log.canResumeFrom(5)).to.equal(false);
        expect(log.canResumeFrom(undefined)).to.equal(false);
    });

    it('bounds what is written while disconnected, and frees the bound on resume', () => {
        const log = new QaapRpcMessageLog();
        log.append(message(QaapRpcMessageLog.MAX_UNSENT_BYTES), false);
        expect(() => log.append(message(1), false)).to.throw('Max disconnected buffer size exceeded');
        expect(log.resumeFrom(0)).to.have.length(1);
        expect(() => log.append(message(1), false)).not.to.throw();
    });

    it('bounds what was sent without confirmation, and then refuses to resume from before it', () => {
        const log = new QaapRpcMessageLog();
        for (let index = 0; index < 5; index++) {
            log.append(message(QaapRpcMessageLog.MAX_UNCONFIRMED_BYTES / 4), true);
        }
        expect(log.canResumeFrom(0)).to.equal(false);
        expect(log.canResumeFrom(1)).to.equal(true);
        expect(log.resumeFrom(1)).to.have.length(4);
    });

    it('asks for a confirmation after enough messages or bytes', () => {
        const log = new QaapRpcMessageLog();
        const reports = Array.from({ length: 130 }, () => log.receive(10)).filter(report => report !== undefined);
        expect(reports).to.deep.equal([64, 128]);
        expect(log.receive(300 * 1024)).to.equal(131);
        expect(log.received).to.equal(131);
    });
});
