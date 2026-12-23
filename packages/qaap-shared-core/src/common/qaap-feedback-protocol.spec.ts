// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_FEEDBACK_API_PATH,
    QAAP_HANDOFF_FEEDBACK_PATH,
    parseQaapFeedbackRequest,
} from './qaap-feedback-protocol';

describe('qaap-feedback-protocol', () => {

    it('keeps the public and the handoff paths', () => {
        expect(QAAP_FEEDBACK_API_PATH).to.equal('/qaap/api/feedback');
        expect(QAAP_HANDOFF_FEEDBACK_PATH).to.equal('/qaap/api/handoff/feedback');
    });

    it('accepts a valid message and trims the text', () => {
        const parsed = parseQaapFeedbackRequest({ kind: 'idea', text: '  Add dark mode  ' });
        expect(parsed).to.deep.equal({ ok: true, value: { kind: 'idea', text: 'Add dark mode' } });
    });

    it('refuses an unknown kind, a missing text and a whitespace-only text', () => {
        expect(parseQaapFeedbackRequest({ kind: 'praise', text: 'x' }).ok).to.equal(false);
        expect(parseQaapFeedbackRequest({ kind: 'problem' }).ok).to.equal(false);
        expect(parseQaapFeedbackRequest({ kind: 'problem', text: '   \n\t ' }).ok).to.equal(false);
    });

    it('refuses a body that is not a JSON object', () => {
        expect(parseQaapFeedbackRequest(undefined).ok).to.equal(false);
        expect(parseQaapFeedbackRequest(null).ok).to.equal(false);
        expect(parseQaapFeedbackRequest(['problem']).ok).to.equal(false);
        expect(parseQaapFeedbackRequest('problem').ok).to.equal(false);
    });

    it('accepts exactly 4000 characters and refuses 4001', () => {
        expect(parseQaapFeedbackRequest({ kind: 'other', text: 'a'.repeat(4000) }).ok).to.equal(true);
        expect(parseQaapFeedbackRequest({ kind: 'other', text: 'a'.repeat(4001) }).ok).to.equal(false);
    });

    it('removes control characters but keeps line feeds and tabs', () => {
        const parsed = parseQaapFeedbackRequest({ kind: 'problem', text: 'line one\nline\ttwo\u0000\u0007\r\u001b end' });
        expect(parsed).to.deep.equal({ ok: true, value: { kind: 'problem', text: 'line one\nline\ttwo end' } });
    });

    it('drops unknown top-level fields, so a body cannot set an author', () => {
        const parsed = parseQaapFeedbackRequest({ kind: 'problem', text: 'x', login: 'someone-else', source: 'desktop' });
        expect(parsed).to.deep.equal({ ok: true, value: { kind: 'problem', text: 'x' } });
    });

    it('keeps the known context fields, drops the unknown ones and caps each at 300 characters', () => {
        const parsed = parseQaapFeedbackRequest({
            kind: 'problem',
            text: 'x',
            context: { build: 'abc1234', surface: 'phone', userAgent: 'u'.repeat(400), extra: 'dropped' },
        });
        expect(parsed.ok).to.equal(true);
        if (parsed.ok) {
            expect(parsed.value.context).to.deep.equal({ build: 'abc1234', surface: 'phone', userAgent: 'u'.repeat(300) });
        }
    });

    it('omits the context when it is absent, null or empty after cleaning', () => {
        expect(parseQaapFeedbackRequest({ kind: 'problem', text: 'x' })).to.deep.equal({ ok: true, value: { kind: 'problem', text: 'x' } });
        expect(parseQaapFeedbackRequest({ kind: 'problem', text: 'x', context: null })).to.deep.equal({ ok: true, value: { kind: 'problem', text: 'x' } });
        const blank = parseQaapFeedbackRequest({ kind: 'problem', text: 'x', context: { build: '  ' } });
        expect(blank).to.deep.equal({ ok: true, value: { kind: 'problem', text: 'x' } });
    });

    it('refuses a context that is not an object or has a field that is not text', () => {
        expect(parseQaapFeedbackRequest({ kind: 'problem', text: 'x', context: 'web' }).ok).to.equal(false);
        expect(parseQaapFeedbackRequest({ kind: 'problem', text: 'x', context: { build: 42 } }).ok).to.equal(false);
    });
});
