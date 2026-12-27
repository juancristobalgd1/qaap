// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversation, QaapAgentMessage } from '../common/qaap-agent-conversation';
import { AutoContinueDeps, maybeAutoContinueIncompleteTurn } from './qaap-agent-conversation-store-helpers';
import { buildAgentAutoContinuePrompt } from '@theia/qaap-transcript/lib/common/qaap-agent-turn-completion';

const TASK = 'Figure out how to build and run this project locally. Start the dev server and report the URL.';

interface RecordedDeps extends AutoContinueDeps {
    readonly posted: string[];
}

/** The backend always-on auto-continue with a budget that never runs out on its own. */
function createDeps(): RecordedDeps {
    const posted: string[] = [];
    return {
        posted,
        resolveLoopBudgetKey: (conv, userMessageId) =>
            conv.messages.find(message => message.id === userMessageId)?.autoContinueRootMessageId ?? userMessageId,
        // A prompt that lost its chain id (queued, then drained as a plain message) resets this count:
        // only the no-progress cap may stop that loop.
        countAutoContinueAttempts: () => 0,
        hasLoopSpawnBudget: () => true,
        recordLoopSpawn: () => undefined,
        postAutoContinueMessage: (_conversationId, prompt) => { posted.push(prompt); },
        reportPreviewBootstrapFailure: () => undefined,
    };
}

function conversation(messages: QaapAgentMessage[]): QaapAgentConversation {
    return {
        id: 'conv-1',
        cwd: '/tmp/app',
        agentId: 'antigravity',
        title: 'Run app',
        status: 'idle',
        createdAt: 0,
        updatedAt: messages.length,
        messages,
    };
}

function agentReply(id: string, content: string, createdAt: number, runUserMessageId: string): QaapAgentMessage {
    return { id, role: 'agent', content, createdAt, runUserMessageId, segments: [{ type: 'text', content }] };
}

function settle(conv: QaapAgentConversation, deps: AutoContinueDeps): void {
    const agent = conv.messages[conv.messages.length - 1];
    maybeAutoContinueIncompleteTurn(conv.id, conv, agent.runUserMessageId!, agent.id, conv.agentId, deps);
}

describe('backend auto-continue after usage limits and without progress', () => {

    it('never re-prompts after the Antigravity "Individual quota reached … Resets in …" notice', () => {
        const deps = createDeps();
        settle(conversation([
            { id: 'u1', role: 'user', content: TASK, createdAt: 1 },
            agentReply('a1', '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 108h4m27s.', 2, 'u1'),
        ]), deps);
        expect(deps.posted).to.deep.equal([]);
    });

    it('never re-prompts after Claude "You\'ve hit your weekly limit · resets 3am (UTC)"', () => {
        const deps = createDeps();
        settle(conversation([
            { id: 'u1', role: 'user', content: TASK, createdAt: 1 },
            agentReply('a1', 'You\'ve hit your weekly limit · resets 3am (UTC)', 2, 'u1'),
        ]), deps);
        expect(deps.posted).to.deep.equal([]);
    });

    it('never re-prompts when the persisted turn error is a limit', () => {
        const deps = createDeps();
        settle(conversation([
            { id: 'u1', role: 'user', content: TASK, createdAt: 1 },
            { ...agentReply('a1', 'I will start by exploring the repo.', 2, 'u1'), error: 'Your OpenCode account has no credits left.' },
        ]), deps);
        expect(deps.posted).to.deep.equal([]);
    });

    it('caps an unclassified no-progress loop at two auto-continues, even when the chain budget resets', () => {
        const deps = createDeps();
        const prompt = buildAgentAutoContinuePrompt(TASK);
        const unknownFailure = 'Something went wrong on our side.';
        const messages: QaapAgentMessage[] = [
            { id: 'u1', role: 'user', content: TASK, createdAt: 1 },
            agentReply('a1', unknownFailure, 2, 'u1'),
        ];
        // Each iteration: settle the turn, then (if a prompt was posted) append it and the same reply.
        for (let turn = 1; turn <= 6; turn++) {
            const before = deps.posted.length;
            settle(conversation(messages), deps);
            if (deps.posted.length === before) {
                break;
            }
            const userId = `auto-u${turn}`;
            // The prompt lost its chain id, as a drained queue message would.
            messages.push({ id: userId, role: 'user', content: prompt, createdAt: 10 * turn });
            messages.push(agentReply(`auto-a${turn}`, unknownFailure, 10 * turn + 1, userId));
        }
        expect(deps.posted.length).to.equal(2);
    });

    it('keeps auto-continuing while the agent makes progress (tools with new text)', () => {
        const deps = createDeps();
        const prompt = buildAgentAutoContinuePrompt(TASK);
        settle(conversation([
            { id: 'u1', role: 'user', content: TASK, createdAt: 1 },
            agentReply('a1', 'I will start by exploring the repo.', 2, 'u1'),
            { id: 'u2', role: 'user', content: prompt, createdAt: 3, autoContinueRootMessageId: 'u1' },
            {
                id: 'a2', role: 'agent', content: 'Let me check the build next.', createdAt: 4, runUserMessageId: 'u2',
                segments: [
                    { type: 'tool', toolUseId: 't1', name: 'Read', args: '{"file_path":"package.json"}', finished: true, result: '{}' },
                    { type: 'text', content: 'Let me check the build next.' },
                ],
            },
        ]), deps);
        expect(deps.posted.length).to.equal(1);
    });
});

describe('backend auto-continue after an answered question', () => {
    const QUESTION = 'why does the build fail?';

    function answered(user: Partial<QaapAgentMessage>, conv: Partial<QaapAgentConversation> = {}, content = QUESTION): number {
        const deps = createDeps();
        settle({
            ...conversation([
                { id: 'u1', role: 'user', content, createdAt: 1, ...user },
                {
                    id: 'a1', role: 'agent', content: '', createdAt: 2, runUserMessageId: 'u1',
                    segments: [
                        { type: 'tool', toolUseId: 't1', name: 'Read', args: '{"file_path":"tsconfig.json"}', finished: true, result: '{}' },
                        { type: 'text', content: 'It fails because tsconfig.json points at a folder that was renamed.' },
                    ],
                },
            ]),
            ...conv,
        }, deps);
        return deps.posted.length;
    }

    it('posts no second run for a question answered after reading', () => {
        expect(answered({})).to.equal(0);
    });

    it('still posts one for a request phrased as a question', () => {
        expect(answered({}, {}, 'can you fix the build?')).to.equal(1);
    });

    it('judges the messages injected into the running turn too', () => {
        const injected = (content: string): number => {
            const deps = createDeps();
            settle(conversation([
                { id: 'u1', role: 'user', content: QUESTION, createdAt: 1 },
                { id: 'u2', role: 'user', content, createdAt: 2 },
                {
                    id: 'a1', role: 'agent', content: '', createdAt: 3, runUserMessageId: 'u1',
                    segments: [
                        { type: 'tool', toolUseId: 't1', name: 'Read', args: '{}', finished: true },
                        { type: 'text', content: 'It fails because tsconfig.json points at a folder that was renamed.' },
                    ],
                },
            ]), deps);
            return deps.posted.length;
        };
        expect(injected('and in the tests?')).to.equal(0);
        expect(injected('thanks')).to.equal(0);
        expect(injected('and add a test')).to.equal(1);
    });

    it('leaves delegated helpers and goal-loop turns as they were', () => {
        expect(answered({}, { delegation: { isolation: 'readonly', depth: 1 } })).to.equal(1);
        expect(answered({ goalLoopIteration: 1 })).to.equal(1);
    });
});
