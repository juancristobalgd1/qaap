// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isQaapRejectedApiKeyError } from './qaap-commit-message-ai';

describe('isQaapRejectedApiKeyError', () => {

    it('recognises a provider refusing the configured key', () => {
        // The production log line of the QA round (OpenAI SDK, BYOK key no longer valid).
        expect(isQaapRejectedApiKeyError(new Error('401 Incorrect API key provided: sk-proj-****'))).to.equal(true);
        expect(isQaapRejectedApiKeyError(new Error('Invalid API key'))).to.equal(true);
        expect(isQaapRejectedApiKeyError(new Error('authentication_error: invalid x-api-key'))).to.equal(true);
        expect(isQaapRejectedApiKeyError('Unauthorized')).to.equal(true);
    });

    it('ignores other failures (rate limits, timeouts, cancellations)', () => {
        expect(isQaapRejectedApiKeyError(new Error('429 Rate limit reached'))).to.equal(false);
        expect(isQaapRejectedApiKeyError(new Error('Request timed out'))).to.equal(false);
        expect(isQaapRejectedApiKeyError(new Error('Canceled'))).to.equal(false);
        expect(isQaapRejectedApiKeyError(undefined)).to.equal(false);
        expect(isQaapRejectedApiKeyError(new Error('took 4010 ms'))).to.equal(false);
    });
});
