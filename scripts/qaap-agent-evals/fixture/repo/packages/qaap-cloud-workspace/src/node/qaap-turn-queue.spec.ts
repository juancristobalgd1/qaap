// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { TurnQueue } from './qaap-turn-queue';

describe('TurnQueue', () => {

    it('serves turns in order', () => {
        const queue = new TurnQueue();
        queue.enqueue('a');
        queue.enqueue('b');
        expect(queue.next()).to.equal('a');
        expect(queue.size).to.equal(1);
    });

    it('ignores duplicate turns', () => {
        const queue = new TurnQueue();
        queue.enqueue('a');
        queue.enqueue('a');
        expect(queue.size).to.equal(1);
    });
});
