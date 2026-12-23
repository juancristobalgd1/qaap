// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { trimAgentMessageText } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-text-trim';
import { formatConversationForClipboard } from '@theia/qaap-shared-core/lib/common/qaap-conversation-clipboard-text';
import { renderHeaderOverflowMenuItems, resolveConversationSummaryForCopy } from './mobile-projects-panel-helpers';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('renderHeaderOverflowMenuItems', () => {

    useSuiteJSDOM();

    it('keeps empty-chat actions visible while disabling conversation-only copy', () => {
        const menu = document.createElement('div');
        renderHeaderOverflowMenuItems(menu, {
            closeHeaderOverflowMenu: () => undefined,
            openHeaderNewChat: () => undefined,
            isHeaderNewChatVisible: () => true,
            copyActiveConversationToClipboard: async () => undefined,
            isCopyConversationEnabled: () => false,
            openAiConfigurationSheet: () => undefined,
            appendHeaderOverflowSeparator: () => undefined,
            isHeaderOverflowMenuItemVisible: () => true,
            isHeaderOverflowMenuItemEnabled: () => true,
            commands: { executeCommand: () => undefined },
        });

        const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('.qaap-work-hub-toolbar-menu-item'));
        expect(items.map(item => item.textContent?.trim())).to.include.members([
            'New task',
            'Copy full conversation',
            'AI Settings',
        ]);
        const copy = items.find(item => item.textContent?.includes('Copy full conversation'));
        expect(copy?.disabled).to.equal(true);
        expect(copy?.getAttribute('aria-disabled')).to.equal('true');
    });
});

describe('resolveConversationSummaryForCopy', () => {
    const originalFetch = globalThis.fetch;
    const LONG = Array.from({ length: 400 }, (_, index) => `line ${index} of a long log`).join('\n');
    const whole = {
        id: 'copy-1', cwd: '/w', agentId: 'claude', title: 'T', status: 'idle', createdAt: 1, updatedAt: 1,
        messages: [
            { id: 'u0', role: 'user', content: 'An older question', createdAt: 1 },
            {
                id: 'g1', role: 'agent', content: 'Done', createdAt: 2,
                traceEvents: [{ type: 'tool_call', id: 't1', name: 'Bash', args: '{}', status: 'completed', result: LONG }],
            },
        ],
    } as QaapAgentConversationDTO;
    let requests: string[];
    const copy = (open: QaapAgentConversationDTO): Promise<QaapAgentConversationDTO | undefined> => resolveConversationSummaryForCopy(
        { id: open.id, source: undefined },
        { state: { transcriptLastConv: open } } as unknown as Parameters<typeof resolveConversationSummaryForCopy>[1],
        new Map(), undefined);

    beforeEach(() => {
        requests = [];
        globalThis.fetch = (async (url: unknown) => {
            requests.push(String(url));
            return { ok: true, json: async () => whole } as unknown as Response;
        }) as unknown as typeof fetch;
    });

    afterEach(() => { globalThis.fetch = originalFetch; });

    it('copies the full tool output of a conversation opened trimmed, and only its loaded messages', async () => {
        const open = { ...whole, messages: [trimAgentMessageText('copy-1', whole.messages[1])] };
        expect(formatConversationForClipboard(open)).to.not.include('line 200 of');
        const text = formatConversationForClipboard((await copy(open))!);
        expect(requests).to.deep.equal(['/qaap/api/agent-conversations/copy-1']);
        expect(text).to.include(LONG);
        expect(text).to.not.include('An older question');
    });

    it('does not ask the server for a conversation that is already whole', async () => {
        expect(await copy(whole)).to.equal(whole);
        expect(requests).to.deep.equal([]);
    });
});
