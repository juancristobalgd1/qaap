// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapTextMemo } from './qaap-text-memo';

describe('QaapTextMemo', () => {

    it('computes each text once, an undefined result included', () => {
        const asked: string[] = [];
        const memo = new QaapTextMemo<number | undefined>(text => {
            asked.push(text);
            return text ? text.length : undefined;
        });
        expect([memo.get('abc'), memo.get('abc'), memo.get(''), memo.get('')]).to.deep.equal([3, 3, undefined, undefined]);
        expect(asked).to.deep.equal(['abc', '']);
    });

    it('stays bounded and still answers right after it forgets', () => {
        let computed = 0;
        const memo = new QaapTextMemo(text => { computed++; return text.length; });
        for (let index = 0; index < 2_001; index++) {
            memo.get(`text ${index}`);
        }
        expect(memo.get('text 0')).to.equal(6);
        expect(computed).to.equal(2_002);
        expect((memo as unknown as { results: Map<string, number> }).results.size).to.be.at.most(2_000);
    });
});
