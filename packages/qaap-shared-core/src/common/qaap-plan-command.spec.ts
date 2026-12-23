// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { currentQaapPromptSuggestion, type QaapPromptSuggestionConversationView } from './qaap-prompt-suggestion';
import { isQaapPlanCommand, withoutQaapPlanCommand } from './qaap-plan-command';

describe('qaap-plan-command', () => {

    it('is the first word of the message only', () => {
        for (const message of ['/plan', '/plan add a login page', '  /PLAN\nadd a login page']) {
            expect(isQaapPlanCommand(message), message).to.equal(true);
        }
        for (const message of ['', undefined, 'make a /plan', '/planning', '/plans/a.md is wrong', '/plan/a.md is wrong']) {
            expect(isQaapPlanCommand(message), message).to.equal(false);
        }
        expect(withoutQaapPlanCommand(' /plan  add a login page')).to.equal('add a login page');
    });

    it('offers to carry out a finished plan, instead of what the agent predicted', () => {
        const conv = (last: string, overrides: Partial<QaapPromptSuggestionConversationView> = {}): QaapPromptSuggestionConversationView => ({
            status: 'idle',
            messages: [{ role: 'user', taskId: 't0', content: 'hi' }, { role: 'user', taskId: 't1', content: last }, { role: 'agent', content: '1. …' }],
            promptSuggestion: { text: 'predicted', taskId: 't1' }, ...overrides,
        });
        expect(currentQaapPromptSuggestion(conv('/plan a login page'))).to.deep.equal({ text: 'Carry out the plan', taskId: 't1' });
        expect(currentQaapPromptSuggestion(conv('/plan a login page', { status: 'streaming' }))).to.equal(undefined);
        expect(currentQaapPromptSuggestion(conv('/plan a login page', { status: 'failed', promptSuggestion: undefined }))).to.equal(undefined);
        expect(currentQaapPromptSuggestion(conv('build it'))?.text).to.equal('predicted');
    });
});
