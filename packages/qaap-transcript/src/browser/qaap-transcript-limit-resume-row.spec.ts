// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { createTranscriptLimitResumeRow } from './qaap-transcript-limit-resume-row';

describe('createTranscriptLimitResumeRow', () => {

    useSuiteJSDOM();

    const conv = (error: string, limitResume?: QaapAgentConversationDTO['limitResume']): QaapAgentConversationDTO => {
        const now = Date.now();
        return {
            id: 'c1', status: 'failed', limitResume,
            messages: [{ id: 'u1', role: 'user', content: 'x', createdAt: now }, { id: 'a1', role: 'agent', content: '', error, createdAt: now }],
        } as unknown as QaapAgentConversationDTO;
    };
    const LIMIT = "You've hit your session limit · resets in 3h";

    it('says that the task goes on by itself, and stops and restarts it', async () => {
        const scheduled = { at: Date.now() + 1000, messageId: 'u1', attempt: 1 };
        const saved: boolean[] = [];
        const row = createTranscriptLimitResumeRow(conv(LIMIT, scheduled), async (_id, enabled) => {
            saved.push(enabled);
            return conv(LIMIT, enabled ? scheduled : undefined);
        })!;
        const button = row.querySelector('button')!;
        expect([row.textContent!.startsWith('Continues by itself'), button.textContent]).to.deep.equal([true, 'Do not continue']);
        button.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect([saved, button.textContent, button.disabled]).to.deep.equal([[false], 'Continue then', false]);
    });

    it('shows nothing for a failure that no reset cures', () => {
        expect(createTranscriptLimitResumeRow(conv('Connection refused'))).to.equal(undefined);
        expect(createTranscriptLimitResumeRow(undefined)).to.equal(undefined);
    });
});
