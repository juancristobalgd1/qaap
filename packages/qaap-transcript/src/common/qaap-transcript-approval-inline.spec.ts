// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import { conversationAwaitsQuestionCard, conversationAwaitsSecretCard, resolveTranscriptApprovalQueryCwd, resolveTranscriptInlineApproval } from './qaap-transcript-approval-inline';

describe('resolveTranscriptInlineApproval', () => {
    it('returns the newest pending approval for the open conversation', () => {
        const pending = resolveTranscriptInlineApproval([
            {
                id: 'a1',
                conversationId: 'conv-1',
                cwd: '/repo',
                agentId: 'qaiq',
                conversationTitle: 'Fix auth',
                kind: 'tool',
                toolName: 'Bash',
                summary: 'Run npm test',
                createdAt: 10,
            },
            {
                id: 'a2',
                conversationId: 'conv-1',
                cwd: '/repo',
                agentId: 'qaiq',
                conversationTitle: 'Fix auth',
                kind: 'tool',
                toolName: 'Edit',
                summary: 'Edit src/foo.ts',
                createdAt: 20,
            },
        ], 'conv-1');
        expect(pending?.id).to.equal('a2');
    });

    it('shows the card of a thread in its chat, after what the chat itself asks', () => {
        const card = (id: string, conversationId: string, createdAt: number, extra: Partial<QaapAgentApprovalRequestDTO> = {}): QaapAgentApprovalRequestDTO =>
            ({ id, conversationId, cwd: '/repo', agentId: 'codex', conversationTitle: 'T', kind: 'tool', summary: 's', createdAt, ...extra });
        const threads = [card('t1', 'thread', 90, { parentConversationId: 'chat', fromThread: true }), card('other', 'x', 99)];
        expect(resolveTranscriptInlineApproval(threads, 'chat')?.id).to.equal('t1');
        expect(resolveTranscriptInlineApproval([...threads, card('own', 'chat', 10)], 'chat')?.id).to.equal('own');
    });
});

describe('resolveTranscriptApprovalQueryCwd', () => {
    const worktree = '/tmp/qaap-worktrees/alice/task-1';
    const projectRoot = '/workspace/repos/users/alice/alice/DOMINIQ';

    it('asks for the worktree cwd of the open conversation, not the project root', () => {
        expect(resolveTranscriptApprovalQueryCwd(worktree, worktree, projectRoot)).to.equal(worktree);
    });

    it('falls back to the summary cwd, then to the project root, when the conversation has none', () => {
        expect(resolveTranscriptApprovalQueryCwd(undefined, worktree, projectRoot)).to.equal(worktree);
        expect(resolveTranscriptApprovalQueryCwd('  ', undefined, projectRoot)).to.equal(projectRoot);
        expect(resolveTranscriptApprovalQueryCwd(undefined, undefined, undefined)).to.equal(undefined);
    });
});

describe('conversationAwaitsSecretCard', () => {
    const tool = (name: string, finished: boolean) => ({ type: 'tool' as const, toolUseId: 't1', name, args: '{}', finished });

    it('is true while the latest agent message has an unfinished request_secret call of any harness prefix', () => {
        for (const name of ['mcp__qaaq_0123456789abcdef__request_secret', 'qaaq_0123456789abcdef.request_secret', 'request_secret']) {
            expect(conversationAwaitsSecretCard({
                status: 'streaming',
                messages: [{ role: 'user' }, { role: 'agent', segments: [tool('Bash', true), tool(name, false)] }],
            }), name).to.equal(true);
        }
    });

    it('is false once the call finished, when the turn is not streaming, or for other tools', () => {
        expect(conversationAwaitsSecretCard({ status: 'streaming', messages: [{ role: 'agent', segments: [tool('mcp__qaaq_0123456789abcdef__request_secret', true)] }] })).to.equal(false);
        expect(conversationAwaitsSecretCard({ status: 'idle', messages: [{ role: 'agent', segments: [tool('mcp__qaaq_0123456789abcdef__request_secret', false)] }] })).to.equal(false);
        expect(conversationAwaitsSecretCard({ status: 'streaming', messages: [{ role: 'agent', segments: [tool('Bash', false), tool('not_request_secrets', false)] }] })).to.equal(false);
        expect(conversationAwaitsSecretCard(undefined)).to.equal(false);
    });
});

describe('conversationAwaitsQuestionCard', () => {
    const tool = (name: string, finished: boolean) => ({ type: 'tool' as const, toolUseId: 't1', name, args: '{}', finished });

    it('is true while the latest agent message has an unfinished ask_user_question or AskUserQuestion call', () => {
        for (const name of [
            'mcp__qaaq_0123456789abcdef__ask_user_question',
            'qaaq_0123456789abcdef-ask_user_question',
            'qaaq_0123456789abcdef.ask_user_question',
            'ask_user_question',
            'AskUserQuestion',
        ]) {
            expect(conversationAwaitsQuestionCard({
                status: 'streaming',
                messages: [{ role: 'user' }, { role: 'agent', segments: [tool('Bash', true), tool(name, false)] }],
            }), name).to.equal(true);
        }
    });

    it('is false once finished, when idle, or for other tools', () => {
        expect(conversationAwaitsQuestionCard({ status: 'streaming', messages: [{ role: 'agent', segments: [tool('mcp__qaaq_0123456789abcdef__ask_user_question', true)] }] })).to.equal(false);
        expect(conversationAwaitsQuestionCard({ status: 'idle', messages: [{ role: 'agent', segments: [tool('mcp__qaaq_0123456789abcdef__ask_user_question', false)] }] })).to.equal(false);
        expect(conversationAwaitsQuestionCard({ status: 'streaming', messages: [{ role: 'agent', segments: [tool('Bash', false)] }] })).to.equal(false);
        expect(conversationAwaitsQuestionCard(undefined)).to.equal(false);
    });

    it('detects pending ask_user_question from live traceEvents when segments are not yet materialized', () => {
        expect(conversationAwaitsQuestionCard({
            status: 'streaming',
            messages: [{
                role: 'agent',
                traceEvents: [
                    { type: 'tool_call', id: 'tc-1', name: 'mcp__qaaq_0123456789abcdef__ask_user_question', args: '{}', status: 'running' },
                ],
            }],
        })).to.equal(true);
        expect(conversationAwaitsQuestionCard({
            status: 'streaming',
            messages: [{
                role: 'agent',
                traceEvents: [
                    { type: 'tool_call', id: 'tc-1', name: 'mcp__qaaq_0123456789abcdef__ask_user_question', args: '{}', status: 'completed' },
                ],
            }],
        })).to.equal(false);
    });
});

describe('resolveTranscriptInlineApproval for a helper secret card', () => {
    const secretOf = (id: string, conversationId: string, parentConversationId: string | undefined, createdAt: number): QaapAgentApprovalRequestDTO => ({
        id,
        conversationId,
        ...(parentConversationId ? { parentConversationId } : {}),
        cwd: '/repo',
        agentId: 'claude',
        conversationTitle: 'Helper',
        kind: 'secret',
        summary: 'Token',
        createdAt,
    });

    it('shows a helper card on its parent conversation', () => {
        const pending = resolveTranscriptInlineApproval([secretOf('s1', 'child-1', 'parent-1', 10)], 'parent-1');
        expect(pending?.id).to.equal('s1');
    });

    it('still shows the card on the helper conversation itself', () => {
        const pending = resolveTranscriptInlineApproval([secretOf('s1', 'child-1', 'parent-1', 10)], 'child-1');
        expect(pending?.id).to.equal('s1');
    });

    it('keeps newest first across own and helper cards', () => {
        const pending = resolveTranscriptInlineApproval([
            secretOf('old', 'parent-1', undefined, 5),
            secretOf('helper', 'child-1', 'parent-1', 30),
            secretOf('other', 'other-1', 'other-parent', 40),
        ], 'parent-1');
        expect(pending?.id).to.equal('helper');
    });

    it('does not show a card of an unrelated conversation', () => {
        expect(resolveTranscriptInlineApproval([secretOf('s1', 'child-1', 'parent-1', 10)], 'unrelated')).to.equal(undefined);
    });
});
