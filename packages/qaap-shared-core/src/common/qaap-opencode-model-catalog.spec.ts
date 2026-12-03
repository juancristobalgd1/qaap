// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isOpenCodeFreeModelId,
    OPENCODE_DEFAULT_FREE_MODEL_ID,
    OPENCODE_FREE_MODEL_OPTIONS,
    openCodeFreeModelTrustRank,
} from './qaap-opencode-model-catalog';

describe('qaap-opencode-model-catalog', () => {
    it('curates the free models of the staging catalog (3 Dec 2026), without the ids OpenCode no longer serves', () => {
        expect(OPENCODE_FREE_MODEL_OPTIONS.map(model => model.modelId)).to.have.members([
            'opencode/big-pickle',
            'opencode/deepseek-v4.1-flash-free',
            'opencode/flint-40b-free',
            'opencode/hy4-flash-free',
            'opencode/iceman-free',
            'opencode/mimo-v2.6-flash-free',
            'opencode/nemotron-3.5-lightning-free',
            'opencode/nemotron-3.5-super-vl-free',
            'opencode/seaglass-alpha-free',
            'opencode/tidepool-alpha-free',
        ]);
        expect(OPENCODE_FREE_MODEL_OPTIONS.map(model => model.modelId)).to.not.include('opencode/beam-free');
    });

    it('treats every curated free model as free by the shared rule, the new ids included', () => {
        for (const model of OPENCODE_FREE_MODEL_OPTIONS) {
            expect(isOpenCodeFreeModelId(model.modelId), model.modelId).to.be.true;
        }
    });

    it('keeps big-pickle as the trusted free model, ranked before the rest', () => {
        expect(OPENCODE_DEFAULT_FREE_MODEL_ID).to.equal('opencode/big-pickle');
        expect(openCodeFreeModelTrustRank('opencode/big-pickle')).to.equal(0);
        expect(openCodeFreeModelTrustRank('opencode/hy4-flash-free')).to.equal(1);
    });
});
