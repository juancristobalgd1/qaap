// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapAgentApprovalRequestDTO, QaapAgentQuestionAnswerDTO, QaapAgentQuestionDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import {
    buildTranscriptQuestionAnswers,
    canSubmitTranscriptQuestionCard,
    createTranscriptQuestionCardState,
    setTranscriptQuestionOther,
    toggleTranscriptQuestionOption,
} from '../common/qaap-transcript-question-answer';
import { TRANSCRIPT_APPROVAL_CARD_ALLOW_CLASS } from './qaap-transcript-approval-card-ui';
import { mountTranscriptPendingApprovalBar } from './qaap-transcript-inline-approval-ui';
import { buildTranscriptQuestionCard, TRANSCRIPT_QUESTION_CARD_CLASS } from './qaap-transcript-question-card-ui';

const QUESTIONS: QaapAgentQuestionDTO[] = [
    {
        header: 'Migración',
        question: '¿La aplico yo cuando esté lista?',
        multiSelect: false,
        options: [{ label: 'Sí (Recommended)', description: 'Aplico y despliego.' }, { label: 'Solo commit' }],
    },
    { question: 'Which checks?', multiSelect: true, options: [{ label: 'Lint' }, { label: 'Tests' }] },
];

describe('qaap transcript agent question card', () => {

    describe('selection state', () => {
        it('keeps one choice for single-select: an option clears the written answer and vice versa', () => {
            const state = createTranscriptQuestionCardState(QUESTIONS);
            setTranscriptQuestionOther(state, QUESTIONS, 0, 'mi respuesta');
            toggleTranscriptQuestionOption(state, QUESTIONS, 0, 'Solo commit');
            expect(state.other[0]).to.equal('');
            expect(state.selected[0]).to.deep.equal(['Solo commit']);
            setTranscriptQuestionOther(state, QUESTIONS, 0, 'otra cosa');
            expect(state.selected[0]).to.deep.equal([]);
        });

        it('toggles several options for multiSelect and ignores labels that were not offered', () => {
            const state = createTranscriptQuestionCardState(QUESTIONS);
            toggleTranscriptQuestionOption(state, QUESTIONS, 1, 'Lint');
            toggleTranscriptQuestionOption(state, QUESTIONS, 1, 'Tests');
            toggleTranscriptQuestionOption(state, QUESTIONS, 1, 'Lint');
            toggleTranscriptQuestionOption(state, QUESTIONS, 1, 'Deploy');
            expect(state.selected[1]).to.deep.equal(['Tests']);
        });

        it('submits only when every question has an answer, one answer per question', () => {
            const state = createTranscriptQuestionCardState(QUESTIONS);
            toggleTranscriptQuestionOption(state, QUESTIONS, 0, 'Sí (Recommended)');
            expect(canSubmitTranscriptQuestionCard(state, QUESTIONS)).to.equal(false);
            setTranscriptQuestionOther(state, QUESTIONS, 1, '  e2e  ');
            expect(canSubmitTranscriptQuestionCard(state, QUESTIONS)).to.equal(true);
            expect(buildTranscriptQuestionAnswers(state, QUESTIONS)).to.deep.equal([
                { selected: ['Sí (Recommended)'] },
                { selected: [], other: 'e2e' },
            ]);
        });
    });

    describe('DOM', () => {
        let disableJSDOM: () => void;

        before(() => {
            disableJSDOM = enableJSDOM();
        });

        after(() => {
            disableJSDOM();
        });

        it('renders agent text as plain text, pages through questions and submits the answers', async () => {
            const submitted: QaapAgentQuestionAnswerDTO[][] = [];
            const card = buildTranscriptQuestionCard([{ ...QUESTIONS[0], question: '<img src=x onerror=alert(1)>' }, QUESTIONS[1]], {
                onSubmit: async answers => {
                    submitted.push(answers);
                    return undefined;
                },
                onDismiss: () => undefined,
            });
            expect(card.querySelector('img')).to.equal(null);
            expect(card.querySelector('.theia-mobile-agent-question-text')?.textContent).to.equal('<img src=x onerror=alert(1)>');
            expect(card.querySelector('.theia-mobile-agent-question-pager')?.textContent).to.equal('1/2');
            const primary = (): HTMLButtonElement => card.querySelector('.theia-mobile-agent-question-primary') as HTMLButtonElement;
            expect(primary().disabled).to.equal(true);
            (card.querySelectorAll('.theia-mobile-agent-question-option')[1] as HTMLButtonElement).click();
            expect(primary().disabled).to.equal(false);
            primary().click();
            expect(card.querySelector('.theia-mobile-agent-question-pager')?.textContent).to.equal('2/2');
            (card.querySelectorAll('.theia-mobile-agent-question-option')[0] as HTMLButtonElement).click();
            primary().click();
            await Promise.resolve();
            expect(submitted).to.deep.equal([[{ selected: ['Solo commit'] }, { selected: ['Lint'] }]]);
        });

        it('shows the error and stays answerable when the answer is refused', async () => {
            const card = buildTranscriptQuestionCard([QUESTIONS[0]], {
                onSubmit: async () => 'An answer is not one of the offered options.',
                onDismiss: () => undefined,
            });
            (card.querySelectorAll('.theia-mobile-agent-question-option')[0] as HTMLButtonElement).click();
            (card.querySelector('.theia-mobile-agent-question-primary') as HTMLButtonElement).click();
            await Promise.resolve();
            await Promise.resolve();
            expect(card.querySelector('.theia-mobile-agent-question-error')?.textContent).to.match(/not one of the offered/);
            expect((card.querySelector('.theia-mobile-agent-question-primary') as HTMLButtonElement).disabled).to.equal(false);
        });

        it('mounts a question card, with no Allow button, in the composer slot', () => {
            const composerHost = document.createElement('div');
            const column = document.createElement('div');
            column.className = 'theia-mobile-projects-sticky-composer-column';
            composerHost.append(column);
            const pending: QaapAgentApprovalRequestDTO = {
                id: 'conv-1:tool:tool-1', conversationId: 'conv-1', cwd: '/repo', agentId: 'claude', conversationTitle: 'Task',
                kind: 'question', toolName: 'AskUserQuestion', toolUseId: 'tool-1', summary: 'Migración', questions: QUESTIONS, createdAt: 0,
            };
            mountTranscriptPendingApprovalBar(composerHost, pending, {
                onApprove: () => undefined,
                onReject: () => undefined,
                onAnswer: async () => undefined,
            });
            expect(composerHost.querySelector(`.${TRANSCRIPT_QUESTION_CARD_CLASS}`)).to.not.equal(null);
            expect(composerHost.querySelector(`.${TRANSCRIPT_APPROVAL_CARD_ALLOW_CLASS}:not(.theia-mobile-agent-question-primary)`)).to.equal(null);
        });
    });
});
