// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type {
    QaapAgentQuestionAnswerDTO,
    QaapAgentQuestionDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import {
    TRANSCRIPT_QUESTION_OTHER_MAX_CHARS,
    buildTranscriptQuestionAnswers,
    canSubmitTranscriptQuestionCard,
    createTranscriptQuestionCardState,
    isTranscriptQuestionAnswered,
    setTranscriptQuestionOther,
    toggleTranscriptQuestionOption,
} from '../common/qaap-transcript-question-answer';
import { TRANSCRIPT_APPROVAL_CARD_CLASS } from './qaap-transcript-approval-card-ui';

export const TRANSCRIPT_QUESTION_CARD_CLASS = 'theia-mobile-agent-question-card';

export interface TranscriptQuestionCardHandlers {
    /** Resolves to an error message to show, or undefined once the answer was accepted. */
    readonly onSubmit: (answers: QaapAgentQuestionAnswerDTO[]) => Promise<string | undefined>;
    readonly onDismiss: () => void;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) {
        // Agent-written text: always plain text, never markup.
        node.textContent = text;
    }
    return node;
}

/**
 * The agent's multiple-choice questions, one page per question: header chip and "1/2" pager,
 * question text, options (radio or checkbox rows with descriptions), a written "Other" answer, and
 * Dismiss / Back / Next-or-Submit. Shares the approval card frame so it sits in the same slot above
 * the composer.
 */
export function buildTranscriptQuestionCard(
    questions: readonly QaapAgentQuestionDTO[],
    handlers: TranscriptQuestionCardHandlers,
): HTMLElement {
    const state = createTranscriptQuestionCardState(questions);
    const card = element('div', `${TRANSCRIPT_APPROVAL_CARD_CLASS} ${TRANSCRIPT_QUESTION_CARD_CLASS} theia-mod-inline`);
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', nls.localize('qaap/mobileProjects/agentQuestionAria', 'Question from the agent'));
    let busy = false;
    let error = '';

    const render = (): void => {
        const question = questions[state.index];
        const isLast = state.index === questions.length - 1;
        card.replaceChildren();
        card.classList.toggle('theia-mod-busy', busy);

        const head = element('div', 'theia-mobile-agent-question-head');
        const icon = element('span', 'theia-mobile-agent-approval-card-icon codicon codicon-question');
        icon.setAttribute('aria-hidden', 'true');
        const chip = element('span', 'theia-mobile-agent-question-chip',
            question.header ?? nls.localize('qaap/mobileProjects/agentQuestionChip', 'Agent question'));
        head.append(icon, chip);
        if (questions.length > 1) {
            head.append(element('span', 'theia-mobile-agent-question-pager', `${state.index + 1}/${questions.length}`));
        }

        const body = element('div', 'theia-mobile-agent-question-body');
        body.append(element('p', 'theia-mobile-agent-question-text', question.question));
        const list = element('div', 'theia-mobile-agent-question-options');
        list.setAttribute('role', question.multiSelect ? 'group' : 'radiogroup');
        question.options.forEach((option, optionIndex) => {
            const checked = state.selected[state.index].includes(option.label);
            const row = element('button', 'theia-mobile-agent-question-option');
            row.type = 'button';
            row.disabled = busy;
            row.setAttribute('role', question.multiSelect ? 'checkbox' : 'radio');
            row.setAttribute('aria-checked', String(checked));
            row.classList.toggle('theia-mod-checked', checked);
            const mark = element('span', `theia-mobile-agent-question-mark codicon ${question.multiSelect
                ? (checked ? 'codicon-pass-filled' : 'codicon-circle-large-outline')
                : (checked ? 'codicon-circle-large-filled' : 'codicon-circle-large-outline')}`);
            mark.setAttribute('aria-hidden', 'true');
            const copy = element('span', 'theia-mobile-agent-question-option-copy');
            copy.append(element('span', 'theia-mobile-agent-question-option-label', option.label));
            if (option.description) {
                copy.append(element('span', 'theia-mobile-agent-question-option-description', option.description));
            }
            const key = element('span', 'theia-mobile-agent-question-option-key', String(optionIndex + 1));
            key.setAttribute('aria-hidden', 'true');
            row.append(mark, copy, key);
            row.addEventListener('click', () => {
                toggleTranscriptQuestionOption(state, questions, state.index, option.label);
                error = '';
                render();
            });
            list.append(row);
        });
        const other = element('textarea', 'theia-mobile-agent-question-other');
        other.rows = 2;
        other.maxLength = TRANSCRIPT_QUESTION_OTHER_MAX_CHARS;
        other.disabled = busy;
        other.placeholder = question.multiSelect
            ? nls.localize('qaap/mobileProjects/agentQuestionOtherMulti', 'Add your own answer (optional)')
            : nls.localize('qaap/mobileProjects/agentQuestionOther', 'Or write your own answer');
        other.value = state.other[state.index];
        other.addEventListener('input', () => {
            const hadSelection = state.selected[state.index].length > 0;
            setTranscriptQuestionOther(state, questions, state.index, other.value);
            error = '';
            // Typing clears a single-select choice; redraw only when that changes what is shown.
            if (hadSelection && state.selected[state.index].length === 0) {
                const caret = other.selectionStart;
                render();
                const next = card.querySelector('textarea');
                if (next instanceof HTMLTextAreaElement) {
                    next.focus();
                    next.setSelectionRange(caret, caret);
                }
            } else {
                syncActions();
            }
        });
        body.append(list, other);
        body.append(element('p', 'theia-mobile-agent-question-notice',
            nls.localize('qaap/mobileProjects/agentQuestionNotice', 'Asked by the agent. Never paste passwords or tokens here.')));
        if (error) {
            const alert = element('p', 'theia-mobile-agent-question-error', error);
            alert.setAttribute('role', 'alert');
            body.append(alert);
        }

        const actions = element('div', 'theia-mobile-agent-approval-card-actions');
        const dismiss = element('button', 'theia-mobile-agent-approval-card-deny',
            nls.localize('qaap/mobileProjects/agentQuestionDismiss', 'Dismiss'));
        dismiss.type = 'button';
        dismiss.disabled = busy;
        dismiss.addEventListener('click', () => handlers.onDismiss());
        actions.append(dismiss);
        if (state.index > 0) {
            const back = element('button', 'theia-mobile-agent-approval-card-deny',
                nls.localize('qaap/mobileProjects/agentQuestionBack', 'Back'));
            back.type = 'button';
            back.disabled = busy;
            back.addEventListener('click', () => {
                state.index--;
                error = '';
                render();
            });
            actions.append(back);
        }
        const primary = element('button', 'theia-mobile-agent-approval-card-allow theia-mobile-agent-question-primary', isLast
            ? nls.localize('qaap/mobileProjects/agentQuestionSubmit', 'Submit')
            : nls.localize('qaap/mobileProjects/agentQuestionNext', 'Next'));
        primary.type = 'button';
        primary.addEventListener('click', () => {
            if (!isLast) {
                state.index++;
                render();
                return;
            }
            if (!canSubmitTranscriptQuestionCard(state, questions)) {
                return;
            }
            busy = true;
            render();
            void handlers.onSubmit(buildTranscriptQuestionAnswers(state, questions)).then(message => {
                busy = false;
                if (message) {
                    error = message;
                    render();
                }
            });
        });
        actions.append(primary);

        const syncActions = (): void => {
            primary.disabled = busy || (isLast
                ? !canSubmitTranscriptQuestionCard(state, questions)
                : !isTranscriptQuestionAnswered(state, state.index));
        };
        syncActions();

        const separator = element('div', 'theia-mobile-agent-approval-card-sep');
        separator.setAttribute('role', 'separator');
        card.append(head, body, separator, actions);
    };

    // Number keys pick the matching option (the digit shown on each row), except while typing.
    card.addEventListener('keydown', event => {
        if (busy || event.target instanceof HTMLTextAreaElement || event.metaKey || event.ctrlKey || event.altKey) {
            return;
        }
        const digit = Number.parseInt(event.key, 10);
        const option = Number.isInteger(digit) ? questions[state.index].options[digit - 1] : undefined;
        if (option) {
            event.preventDefault();
            toggleTranscriptQuestionOption(state, questions, state.index, option.label);
            error = '';
            render();
            card.querySelectorAll<HTMLButtonElement>('.theia-mobile-agent-question-option')[digit - 1]?.focus();
        }
    });
    render();
    return card;
}
