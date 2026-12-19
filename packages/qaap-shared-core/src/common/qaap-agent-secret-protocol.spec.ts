// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_SECRET_MAX_TIMEOUT_SEC,
    isQaapAgentSecretToolCall,
    parseQaapSecretRequest,
    validateQaapSecretValues,
} from './qaap-agent-secret-protocol';

describe('qaap-agent-secret-protocol', () => {
    const server = 'qaaq_0123456789abcdef';

    it('recognizes request_secret of the task\'s own server only', () => {
        expect(isQaapAgentSecretToolCall(`mcp__${server}__request_secret`, server)).to.equal(true);
        expect(isQaapAgentSecretToolCall(`${server}.request_secret`, server)).to.equal(false);
        expect(isQaapAgentSecretToolCall(`${server}/request_secret`, server)).to.equal(true);
        expect(isQaapAgentSecretToolCall('mcp__qaaq_fedcba9876543210__request_secret', server)).to.equal(false);
        expect(isQaapAgentSecretToolCall(`mcp__${server}__request_secret_x`, server)).to.equal(false);
        expect(isQaapAgentSecretToolCall('request_secret', undefined)).to.equal(false);
    });

    it('normalizes a single request into one masked field and clamps the timeout', () => {
        const parsed = parseQaapSecretRequest({ label: 'API token', reason: 'Call the test API', placeholder: 'Paste it here', timeoutSec: 9999 });
        expect(parsed.ok).to.equal(true);
        if (parsed.ok) {
            expect(parsed.value.single).to.equal(true);
            expect(parsed.value.timeoutSec).to.equal(QAAP_SECRET_MAX_TIMEOUT_SEC);
            expect(parsed.value.fields).to.deep.equal([{ name: 'value', label: 'API token', secret: true, placeholder: 'Paste it here' }]);
        }
    });

    it('refuses unknown arguments, duplicate field names and multi-line labels', () => {
        expect(parseQaapSecretRequest({ label: 'a', reason: 'b', value: 'x' }).ok).to.equal(false);
        expect(parseQaapSecretRequest({ label: 'a', reason: 'b', fields: [{ name: 'p', label: 'P' }, { name: 'p', label: 'Q' }] }).ok).to.equal(false);
        expect(parseQaapSecretRequest({ label: 'a\nb', reason: 'b' }).ok).to.equal(false);
    });

    it('validates submitted values without echoing them', () => {
        const fields = [{ name: 'email' }, { name: 'password' }];
        expect(validateQaapSecretValues(fields, { values: { email: 'a@b.test', password: 'qaap-pass' } }).ok).to.equal(true);
        const missing = validateQaapSecretValues(fields, { values: { email: 'a@b.test' } });
        const multiline = validateQaapSecretValues(fields, { values: { email: 'a@b.test', password: 'qaap\npass' } });
        const extra = validateQaapSecretValues(fields, { values: { email: 'a@b.test', password: 'x', other: 'y' } });
        const tooLong = validateQaapSecretValues(fields, { values: { email: 'a@b.test', password: 'x'.repeat(2049) } });
        for (const result of [missing, multiline, extra, tooLong]) {
            expect(result.ok).to.equal(false);
            expect(JSON.stringify(result)).to.not.contain('qaap');
        }
    });
});
