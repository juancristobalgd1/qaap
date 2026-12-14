// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    currentQaapPromptSuggestion,
    offerableQaapPromptSuggestion,
    parseQaapClaudePromptSuggestionLine,
    promptSuggestionSummaryField,
    QAAP_PROMPT_SUGGESTION_MAX_LENGTH,
    type QaapPromptSuggestionConversationView,
} from './qaap-prompt-suggestion';

describe('qaap-prompt-suggestion', () => {

    it('collapses whitespace and drops empty, symbol-only, delegated and over-long predictions', () => {
        expect(offerableQaapPromptSuggestion('  run the\n tests  ')).to.equal('run the tests');
        expect(offerableQaapPromptSuggestion('')).to.equal(undefined);
        expect(offerableQaapPromptSuggestion(' — … ')).to.equal(undefined);
        expect(offerableQaapPromptSuggestion('Delegated task finished: ok')).to.equal(undefined);
        expect(offerableQaapPromptSuggestion('a'.repeat(QAAP_PROMPT_SUGGESTION_MAX_LENGTH + 1))).to.equal(undefined);
        expect(offerableQaapPromptSuggestion(42)).to.equal(undefined);
    });

    it('reads only prompt_suggestion lines of a Claude stream-json stdout', () => {
        expect(parseQaapClaudePromptSuggestionLine('{"type":"prompt_suggestion","suggestion":"commit this","uuid":"u","session_id":"s"}'))
            .to.equal('commit this');
        expect(parseQaapClaudePromptSuggestionLine('{"type":"result","result":"prompt_suggestion"}')).to.equal(undefined);
        expect(parseQaapClaudePromptSuggestionLine('{"type":"prompt_suggestion"')).to.equal(undefined);
        expect(parseQaapClaudePromptSuggestionLine('prompt_suggestion')).to.equal(undefined);
    });

    const conv = (overrides: Partial<QaapPromptSuggestionConversationView> = {}): QaapPromptSuggestionConversationView => ({
        status: 'settled',
        messages: [
            { role: 'user', taskId: 't1' },
            { role: 'agent' },
        ],
        promptSuggestion: { text: 'run the tests', taskId: 't1' },
        ...overrides,
    });

    it('offers the suggestion while its turn is the latest and nothing runs', () => {
        expect(currentQaapPromptSuggestion(conv())).to.deep.equal({ text: 'run the tests', taskId: 't1' });
        expect(promptSuggestionSummaryField(conv())).to.deep.equal({ promptSuggestion: { text: 'run the tests', taskId: 't1' } });
    });

    it('hides it once a newer user message, a running turn, a queue or a delegation exists', () => {
        const newer = conv({ messages: [{ role: 'user', taskId: 't1' }, { role: 'agent' }, { role: 'user', taskId: 't2' }] });
        expect(currentQaapPromptSuggestion(newer)).to.equal(undefined);
        expect(currentQaapPromptSuggestion(conv({ status: 'streaming' }))).to.equal(undefined);
        expect(currentQaapPromptSuggestion(conv({ pendingUserMessages: [{}] }))).to.equal(undefined);
        expect(currentQaapPromptSuggestion(conv({ delegation: {} }))).to.equal(undefined);
        expect(currentQaapPromptSuggestion(conv({ paused: true }))).to.equal(undefined);
        expect(promptSuggestionSummaryField(newer)).to.deep.equal({});
    });

    it('hides it when a retry moved the latest user message to another task', () => {
        expect(currentQaapPromptSuggestion(conv({ messages: [{ role: 'user', taskId: 't1-retry' }] }))).to.equal(undefined);
    });
});
