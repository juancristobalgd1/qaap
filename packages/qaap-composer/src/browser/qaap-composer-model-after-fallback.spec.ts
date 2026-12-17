// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapCreateAgentTaskQaiqModel } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { resolveComposerModelAfterFallback } from './qaap-composer-model-after-fallback';

const model = (modelId: string): QaapCreateAgentTaskQaiqModel => ({ provider: 'openai', vendor: 'opencode', modelId });
const deepseek = model('opencode/deepseek-v4.1-flash-free');
const flint = model('opencode/flint-v1.1-free');

const turn = (extra: Partial<QaapAgentMessageDTO>): QaapAgentMessageDTO[] => [
    { id: 'u1', role: 'user', content: 'go', createdAt: 1, ...extra } as QaapAgentMessageDTO,
    { id: 'a1', role: 'agent', content: 'done', createdAt: 2 },
];

describe('resolveComposerModelAfterFallback', () => {
    it('switches to the model that ran the turn when the composer still shows the one that did not answer', () => {
        expect(resolveComposerModelAfterFallback(turn({ fallbackFromModel: deepseek, turnAgentModel: flint }), deepseek)).to.equal(flint);
    });

    it('keeps a model the user picked after the fallback', () => {
        const picked = model('opencode/big-pickle');
        expect(resolveComposerModelAfterFallback(turn({ fallbackFromModel: deepseek, turnAgentModel: flint }), picked)).to.equal(undefined);
    });

    it('does nothing without a fallback, or once the composer already shows it', () => {
        expect(resolveComposerModelAfterFallback(turn({ turnAgentModel: deepseek }), deepseek)).to.equal(undefined);
        expect(resolveComposerModelAfterFallback(turn({ fallbackFromModel: deepseek, turnAgentModel: flint }), flint)).to.equal(undefined);
        expect(resolveComposerModelAfterFallback(undefined, deepseek)).to.equal(undefined);
    });
});
