// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
FrontendApplicationConfigProvider.set({});

import { expect } from 'chai';
import type { QaapAgentConversationDTO, QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { materializeAgentMessageForCompactApi, materializeConversationForApiWithChanges } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-backfill';
import { trimConversationMessagesText } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-text-trim';
import { conversationEverRequestedDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { conversationLikelyNeedsVisualVerification, parseQaapCaptureDirective } from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import { deriveVisualFlowSteps } from '@theia/qaap-shared-core/lib/common/qaap-visual-flow-plan';
// Loaded first: the preview frame module and the mini browser import each other.
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { QaapAgentDevPreviewAutopilotContribution } from './qaap-agent-dev-preview-autopilot-contribution';

disableJSDOM();

interface Autopilot {
    readRecentConversation(id: string): Promise<QaapAgentConversationDTO>;
    everRequestedDevPreview(recent: QaapAgentConversationDTO): Promise<boolean>;
    readWholeTurnHistory(recent: QaapAgentConversationDTO, target: string): Promise<QaapAgentConversationDTO>;
    maybeAutopilotPreview(summary: unknown, turnKey: string): Promise<void>;
    reloadProjectPreviewAfterTurn(summary: unknown): Promise<void>;
}

/** After a turn the autopilot reads the newest messages, not the whole conversation, and decides the same. */
describe('dev preview autopilot reads', () => {

    const originalFetch = globalThis.fetch;
    let requests: string[];
    let conversation: QaapAgentConversationDTO;
    let flag: boolean;
    let seed = 7;
    let ids = 0;

    const random = (n: number): number => {
        seed = (seed * 48271) % 2147483647;
        return seed % n;
    };
    const pick = <T>(list: T[]): T => list[random(list.length)];

    function makeConversation(turns: number): QaapAgentConversationDTO {
        const messages: QaapAgentMessageDTO[] = [];
        for (let turn = 0; turn < turns; turn++) {
            messages.push({ id: `u${turn}`, role: 'user', content: pick(['fix the parser', 'add a test', 'run the app and show me the preview']), createdAt: turn * 10 });
            const answer = pick(['done', '[QAAP capture: /settings, /about]', '[QAAP record]', 'ok '.repeat(900)]);
            messages.push({
                id: `a${turn}`, role: 'agent', content: random(2) ? answer : '', createdAt: turn * 10 + 1,
                traceEvents: [
                    { id: `t${turn}`, type: 'thought', content: 'think '.repeat(random(600)), status: 'completed' },
                    {
                        id: `c${turn}`, type: 'tool_call', name: pick(['Edit', 'Write', 'Bash', 'Read']), status: 'completed', result: 'line\n'.repeat(random(900)),
                        args: JSON.stringify({ file_path: pick(['src/pages/billing.tsx', 'app/team/page.tsx', 'src/util.ts', 'src/app.css']) }),
                    },
                    { id: `x${turn}`, type: 'assistant_text', content: answer, status: 'completed' },
                ],
            });
        }
        return { id: `conv-${ids++}`, cwd: '/repo', agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 1, messages };
    }

    /** What `GET /:id` answers, built with the functions the endpoint uses. */
    function serve(url: string): unknown {
        const full = materializeConversationForApiWithChanges(conversation).conversation;
        if (!url.includes('limit=')) {
            return full;
        }
        const from = Math.max(0, conversation.messages.length - 30);
        return {
            ...conversation,
            messages: trimConversationMessagesText(conversation.id, conversation.messages.slice(from).map(materializeAgentMessageForCompactApi), { streaming: false }),
            totalMessageCount: conversation.messages.length, oldestLoadedIndex: from, hasOlderMessages: from > 0,
            ...(flag ? { devPreviewRequested: conversationEverRequestedDevPreview(conversation) } : {}),
        };
    }

    beforeEach(() => {
        requests = [];
        flag = true;
        globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
            const url = String(input);
            requests.push(url.replace(/.*agent-conversations\/conv-\d+/, ''));
            return new Response(JSON.stringify(serve(url)), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    const autopilot = (inWorkspace = true): Autopilot => {
        const instance = Object.create(QaapAgentDevPreviewAutopilotContribution.prototype) as Autopilot;
        Object.assign(instance, {
            workspaceService: { roots: Promise.resolve(inWorkspace ? [{ resource: { path: '/repo' } }] : []) },
            resolveSurfacesToReloadAfterTurn: () => [],
        });
        return instance;
    };

    const summary = (): unknown => ({ id: conversation.id, cwd: conversation.cwd, status: 'idle' });

    it('decides from the tail exactly what it decided from the whole document', async () => {
        for (let round = 0; round < 60; round++) {
            conversation = makeConversation(1 + random(25));
            flag = round % 2 === 0;
            const full = materializeConversationForApiWithChanges(conversation).conversation;
            const pilot = autopilot();
            const recent = await pilot.readRecentConversation(conversation.id);
            const lastAgent = (c: QaapAgentConversationDTO): QaapAgentMessageDTO | undefined => [...c.messages].reverse().find(m => m.role === 'agent');
            expect(await pilot.everRequestedDevPreview(recent)).to.equal(conversationEverRequestedDevPreview(full));
            expect(conversationLikelyNeedsVisualVerification(recent)).to.equal(conversationLikelyNeedsVisualVerification(full));
            expect(parseQaapCaptureDirective(lastAgent(recent))).to.deep.equal(parseQaapCaptureDirective(lastAgent(full)));
            const history = await pilot.readWholeTurnHistory(recent, lastAgent(recent)!.id);
            expect(deriveVisualFlowSteps(history)).to.deep.equal(deriveVisualFlowSteps(full));
        }
    });

    it('reads only the tail after a settled turn of a long conversation', async () => {
        conversation = makeConversation(40);
        conversation = { ...conversation, messages: conversation.messages.map(m => m.role === 'user' ? { ...m, content: 'fix it' } : { ...m, content: 'done', traceEvents: [] }) };
        await autopilot().maybeAutopilotPreview(summary(), 'k');
        expect(requests).to.deep.equal(['?limit=30&compact=1&trim=1']);
    });

    it('reads nothing for a thread of another project, or to reload the preview after an edit', async () => {
        conversation = makeConversation(3);
        await autopilot(false).maybeAutopilotPreview(summary(), 'k');
        await autopilot().reloadProjectPreviewAfterTurn(summary());
        expect(requests).to.deep.equal([]);
    });
});
