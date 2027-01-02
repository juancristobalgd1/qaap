// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    conversationNeedsVisualVerificationEvidence,
    latestConversationTurnHasError,
    resolveEffectiveConversationStatus,
    toConversationSummary,
} from './qaap-agent-conversation';
import type { QaapAgentConversation } from './qaap-agent-conversation';

function conversation(partial: Partial<QaapAgentConversation> & Pick<QaapAgentConversation, 'status'>): QaapAgentConversation {
    return {
        id: 'conv-1',
        cwd: '/workspace',
        agentId: 'codex',
        title: 'Test',
        createdAt: 1,
        updatedAt: 2,
        messages: [],
        ...partial,
    };
}

describe('resolveEffectiveConversationStatus', () => {
    it('keeps streaming while a turn is in flight', () => {
        expect(resolveEffectiveConversationStatus(conversation({ status: 'streaming' }))).to.equal('streaming');
    });

    it('reports failed when a user turn still carries an error', () => {
        const status = resolveEffectiveConversationStatus(conversation({
            status: 'idle',
            messages: [{
                id: 'u1',
                role: 'user',
                content: 'fix it',
                createdAt: 1,
                error: 'Agent failed (exit 1).',
            }],
        }));
        expect(status).to.equal('failed');
    });

    it('surfaces failed in list summaries even when stored status was cleared', () => {
        const summary = toConversationSummary(conversation({
            status: 'idle',
            messages: [
                {
                    id: 'u1',
                    role: 'user',
                    content: 'fix it',
                    createdAt: 1,
                    error: 'Agent failed (exit 1).',
                },
                {
                    id: 'a1',
                    role: 'agent',
                    content: 'log tail',
                    createdAt: 2,
                },
            ],
        }));
        expect(summary.status).to.equal('failed');
    });
});

describe('latest-turn failure status', () => {
    it('clears an earlier turn failure once a later follow-up finished cleanly', () => {
        const conv = conversation({
            status: 'idle',
            messages: [
                { id: 'u1', role: 'user', content: 'first', createdAt: 1 },
                { id: 'a1', role: 'agent', content: 'boom', createdAt: 2, error: 'Agent failed (exit 1).' },
                { id: 'u2', role: 'user', content: 'retry', createdAt: 3 },
                { id: 'a2', role: 'agent', content: 'fin', createdAt: 4 },
            ],
        });
        expect(latestConversationTurnHasError(conv.messages)).to.equal(false);
        expect(resolveEffectiveConversationStatus(conv)).to.equal('idle');
        expect(toConversationSummary(conv).status).to.equal('idle');
    });

    it('keeps failed while the latest turn itself carries the error', () => {
        const conv = conversation({
            status: 'idle',
            messages: [
                { id: 'u1', role: 'user', content: 'first', createdAt: 1 },
                { id: 'a1', role: 'agent', content: 'ok', createdAt: 2 },
                { id: 'u2', role: 'user', content: 'retry', createdAt: 3 },
                { id: 'a2', role: 'agent', content: 'boom', createdAt: 4, error: 'Agent failed (exit 1).' },
            ],
        });
        expect(resolveEffectiveConversationStatus(conv)).to.equal('failed');
    });

    it('keeps an explicitly failed stored status', () => {
        expect(resolveEffectiveConversationStatus(conversation({ status: 'failed' }))).to.equal('failed');
    });
});

describe('turn provenance in conversation summaries', () => {
    it('exposes the latest sealed turn separately from the conversation composer selection', () => {
        const summary = toConversationSummary(conversation({
            status: 'failed',
            agentId: 'codex',
            agentModel: { provider: 'openai', vendor: 'openai', modelId: 'gpt-5.6-sol' },
            messages: [
                {
                    id: 'u1',
                    role: 'user',
                    content: 'first turn',
                    createdAt: 1,
                    turnAgentId: 'codex',
                    turnAgentModel: { provider: 'openai', vendor: 'openai', modelId: 'gpt-5.6-luna' },
                },
                {
                    id: 'u2',
                    role: 'user',
                    content: 'queued follow-up',
                    createdAt: 2,
                },
            ],
        }));

        expect(summary.agentModel?.modelId).to.equal('gpt-5.6-sol');
        expect(summary.lastTurnAgentId).to.equal('codex');
        expect(summary.lastTurnAgentModel?.modelId).to.equal('gpt-5.6-luna');
    });
});

describe('visualVerificationPending summary flag', () => {
    const uiTurn = (agentContent: string): QaapAgentConversation => conversation({
        status: 'idle',
        messages: [
            { id: 'u1', role: 'user', content: 'Improve the dashboard page layout', createdAt: 1 },
            {
                id: 'a1',
                role: 'agent',
                content: agentContent,
                createdAt: 2,
                segments: [
                    { type: 'tool', toolUseId: 'edit-1', name: 'Edit', args: '{"file_path":"src/App.tsx"}', finished: true },
                    { type: 'text', content: agentContent },
                ],
            },
        ],
    });

    it('is set once a UI turn settles without evidence', () => {
        const summary = toConversationSummary(uiTurn('Done, the layout is updated.'));
        expect(summary.visualVerificationPending).to.equal(true);
    });

    it('clears once the reply carries the verification marker', () => {
        const summary = toConversationSummary(uiTurn('Done.\n\n---\n\n[QAAP visual verification]\nEvidence attached.'));
        expect(summary.visualVerificationPending).to.equal(undefined);
    });

    it('is not set while the turn is still streaming', () => {
        const conv = { ...uiTurn('working…'), status: 'streaming' as const };
        expect(conversationNeedsVisualVerificationEvidence(conv)).to.equal(false);
    });

    it('survives a historical message error from an earlier turn without marking the conversation failed', () => {
        const conv = conversation({
            status: 'idle',
            messages: [
                { id: 'u0', role: 'user', content: 'try something', createdAt: 1, error: 'Agent failed (exit 1).' },
                { id: 'u1', role: 'user', content: 'Improve the dashboard page layout', createdAt: 2 },
                {
                    id: 'a1',
                    role: 'agent',
                    content: 'Done, the layout is updated.',
                    createdAt: 3,
                    segments: [{ type: 'tool', toolUseId: 'e1', name: 'Edit', args: '{"file_path":"src/App.css"}', finished: true }],
                },
            ],
        });
        const summary = toConversationSummary(conv);
        // The error belongs to an earlier turn; the latest turn settled cleanly.
        expect(summary.status).to.equal('idle');
        expect(summary.visualVerificationPending).to.equal(true);
    });

    it('is not set when the reply only asked questions without editing', () => {
        const conv = conversation({
            status: 'idle',
            messages: [
                { id: 'u1', role: 'user', content: 'creme un cambio en la ui', createdAt: 1 },
                { id: 'a1', role: 'agent', content: '¿Dónde está el proyecto y qué debe mostrar?', createdAt: 2 },
            ],
        });
        expect(conversationNeedsVisualVerificationEvidence(conv)).to.equal(false);
        expect(toConversationSummary(conv).visualVerificationPending).to.equal(undefined);
    });

    it('is not set for turns without any UI signal', () => {
        const conv = conversation({
            status: 'idle',
            messages: [
                { id: 'u1', role: 'user', content: 'Summarize the README', createdAt: 1 },
                { id: 'a1', role: 'agent', content: 'Here is the summary.', createdAt: 2 },
            ],
        });
        expect(conversationNeedsVisualVerificationEvidence(conv)).to.equal(false);
    });
});

describe('toConversationSummary delegation', () => {
    it('carries parentConversationId and the delegation bookkeeping of a child, without its queued prompt', () => {
        const queued = toConversationSummary(conversation({
            status: 'idle',
            parentConversationId: 'parent-1',
            delegation: { isolation: 'worktree', depth: 1, parentTurnId: 't1', baseSha: 'abc', pendingPrompt: 'a long model-written prompt' },
        }));
        expect(queued.parentConversationId).to.equal('parent-1');
        expect(queued.delegation).to.deep.equal({ isolation: 'worktree', depth: 1, parentTurnId: 't1', baseSha: 'abc', queued: true });
        expect(JSON.stringify(queued)).to.not.contain('a long model-written prompt');
        const applied = toConversationSummary(conversation({
            status: 'idle',
            parentConversationId: 'parent-1',
            delegation: { isolation: 'readonly', depth: 1, appliedAt: 5, deliveredAt: 6 },
        }));
        expect(applied.delegation).to.deep.equal({ isolation: 'readonly', depth: 1, appliedAt: 5, deliveredAt: 6 });
    });

    it('leaves the field out of an ordinary conversation', () => {
        expect(toConversationSummary(conversation({ status: 'idle' }))).to.not.have.property('delegation');
    });
});

describe('toConversationSummary preview excerpt', () => {
    /** The preview as it was before the prefix read: collapse the whole text, trim, cut over 160 units. */
    const wholeTextPreview = (text: string): string => {
        const clean = text.replace(/\s+/g, ' ').trim();
        return clean.length > 160 ? `${clean.slice(0, 157)}…` : clean;
    };
    const previewOf = (text: string): string | undefined => toConversationSummary(conversation({
        status: 'idle',
        messages: [
            { id: 'u', role: 'user', content: 'question', createdAt: 1 },
            { id: 'a', role: 'agent', content: text, createdAt: 2 },
        ],
    })).lastMessagePreview;

    it('matches the whole-text preview at the 160/161/162 limits', () => {
        for (let length = 158; length <= 164; length++) {
            const text = 'w'.repeat(length);
            expect(previewOf(text), `length ${length}`).to.equal(wholeTextPreview(text));
        }
    });

    it('matches the whole-text preview when whitespace runs cross the 400-unit prefix', () => {
        for (let pad = 380; pad <= 420; pad += 4) {
            for (const text of [
                `${'x'.repeat(161)}${' '.repeat(pad)}${'y'.repeat(50)}`,
                `${'x'.repeat(pad)}  \n ${'y'.repeat(170)}`,
                `${'x'.repeat(160)}${' '.repeat(pad)}z`,
                `${'q '.repeat(pad)}${'w'.repeat(20)}`,
            ]) {
                expect(previewOf(text), `pad ${pad}`).to.equal(wholeTextPreview(text));
            }
        }
    });

    it('matches the whole-text preview for a long reply with leading and trailing whitespace', () => {
        const text = `   ${'alpha beta\n'.repeat(500)}   `;
        expect(previewOf(text)).to.equal(wholeTextPreview(text));
    });
});
