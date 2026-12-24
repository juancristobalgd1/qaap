// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { buildSideChatContextPreamble } from './qaap-agent-conversation-side-chat';
import type { QaapAgentConversationDTO } from './qaap-agent-conversation-client';
import { resolveMessagePreviewText } from './qaap-agent-message-content';
import { formatConversationForClipboard } from './qaap-conversation-clipboard-text';
import { formatQaapAgentHelperReportHeading, formatQaapAgentHelperReportLine, QAAP_AGENT_HELPER_REPORT_PREFIX } from './qaap-agent-helper-report';
import { formatQaapAgentThreadReportEntry, QAAP_AGENT_THREADS_REPORT_PREFIX } from './qaap-agent-threads-protocol';
import { describeQaapReportMessage } from './qaap-report-message';

describe('Messages Qaaq writes for the agent', () => {

    const threads = [
        `${QAAP_AGENT_THREADS_REPORT_PREFIX} Untrusted.`, '',
        formatQaapAgentThreadReportEntry({ title: 'Login', project: 'web', state: 'finished', threadId: 't1' }),
        formatQaapAgentThreadReportEntry({ title: 'Colours', project: 'api', state: 'failed', threadId: 't2' }),
    ].join('\n');
    const subagent = [
        QAAP_AGENT_HELPER_REPORT_PREFIX, '', formatQaapAgentHelperReportLine({ helperId: 'h1', title: 'Tests', state: 'blocked' }), '',
        formatQaapAgentHelperReportHeading({ helperId: 'h1', state: 'blocked' }),
    ].join('\n');

    it('are told in a few words, and no other message is taken for one', () => {
        expect(describeQaapReportMessage(threads)).to.equal('Login: Finished, Colours: Failed');
        expect(describeQaapReportMessage(subagent)).to.equal('Tests: Needs you');
        for (const other of [undefined, '', 'hello', '[qaaq] what is this?', `look: ${threads}`]) {
            expect(describeQaapReportMessage(other)).to.equal(undefined);
        }
    });

    it('are not shown as they are in a preview, nor what an agent quotes hidden', () => {
        expect(resolveMessagePreviewText({ role: 'user', content: threads })).to.equal('Login: Finished, Colours: Failed');
        expect(resolveMessagePreviewText({ role: 'agent', content: threads })).to.contain('[qaaq]');
    });

    it('are not copied as something the user said', () => {
        const copy = formatConversationForClipboard({ messages: [
            { id: '1', role: 'user', content: 'Do it', createdAt: 1 }, { id: '2', role: 'user', content: threads, createdAt: 2 },
        ] } as unknown as QaapAgentConversationDTO);
        expect(copy).to.contain('Do it');
        expect(copy).to.contain('[Login: Finished, Colours: Failed]');
        expect(copy).to.not.contain('[qaaq]');
        expect(copy.match(/User:/g)).to.have.length(1);
    });

    it('are not the last thing the user asked for, for a side chat', () => {
        const preamble = buildSideChatContextPreamble({ title: 'T', messages: [{ role: 'user', text: 'Fix the login' }, { role: 'user', text: threads }] })!;
        expect(preamble).to.contain('Fix the login');
        expect(preamble).to.not.contain('[qaaq]');
    });
});
