// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    beginTurnUserDecisionWait,
    isTurnUserDecisionPending,
    resetTurnUserDecisionWait,
} from './qaap-turn-user-decision-wait';

describe('qaap-turn-user-decision-wait', () => {
    beforeEach(() => resetTurnUserDecisionWait());
    afterEach(() => resetTurnUserDecisionWait());

    it('is not pending until a wait begins, and settles when it ends', () => {
        expect(isTurnUserDecisionPending()).to.equal(false);

        const end = beginTurnUserDecisionWait();
        expect(isTurnUserDecisionPending()).to.equal(true);

        end();
        expect(isTurnUserDecisionPending()).to.equal(false);
    });

    it('stays pending until the last of several overlapping waits ends', () => {
        const first = beginTurnUserDecisionWait();
        const second = beginTurnUserDecisionWait();
        first();
        expect(isTurnUserDecisionPending()).to.equal(true);
        second();
        expect(isTurnUserDecisionPending()).to.equal(false);
    });

    it('ending the same wait twice does not release another wait', () => {
        const first = beginTurnUserDecisionWait();
        const second = beginTurnUserDecisionWait();
        first();
        first();
        expect(isTurnUserDecisionPending()).to.equal(true);
        second();
        expect(isTurnUserDecisionPending()).to.equal(false);
    });
});
