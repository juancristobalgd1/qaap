// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type {
    QaapAgentQuestionAnswerDTO,
    QaapAgentQuestionDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';

/** Written ("Other") answers longer than this are refused by the backend; the textarea stops here. */
export const TRANSCRIPT_QUESTION_OTHER_MAX_CHARS = 2000;

/**
 * Selection state of an agent question card: the visible page plus, per question, the chosen
 * option labels and the written answer. Single-select questions hold one choice: picking an option
 * clears the written answer and typing one clears the option, which is what the backend accepts.
 */
export interface TranscriptQuestionCardState {
    index: number;
    readonly selected: string[][];
    readonly other: string[];
}

export function createTranscriptQuestionCardState(questions: readonly QaapAgentQuestionDTO[]): TranscriptQuestionCardState {
    return {
        index: 0,
        selected: questions.map(() => []),
        other: questions.map(() => ''),
    };
}

export function toggleTranscriptQuestionOption(
    state: TranscriptQuestionCardState,
    questions: readonly QaapAgentQuestionDTO[],
    questionIndex: number,
    label: string,
): void {
    const question = questions[questionIndex];
    if (!question || !question.options.some(option => option.label === label)) {
        return;
    }
    const current = state.selected[questionIndex];
    if (question.multiSelect) {
        const at = current.indexOf(label);
        if (at >= 0) {
            current.splice(at, 1);
        } else {
            current.push(label);
        }
        return;
    }
    current.splice(0, current.length, label);
    state.other[questionIndex] = '';
}

export function setTranscriptQuestionOther(
    state: TranscriptQuestionCardState,
    questions: readonly QaapAgentQuestionDTO[],
    questionIndex: number,
    text: string,
): void {
    const question = questions[questionIndex];
    if (!question) {
        return;
    }
    const value = text.slice(0, TRANSCRIPT_QUESTION_OTHER_MAX_CHARS);
    state.other[questionIndex] = value;
    if (!question.multiSelect && value.trim()) {
        state.selected[questionIndex].splice(0);
    }
}

/** Whether a question has an answer (an option or a non-blank written answer). */
export function isTranscriptQuestionAnswered(state: TranscriptQuestionCardState, questionIndex: number): boolean {
    return (state.selected[questionIndex]?.length ?? 0) > 0 || !!state.other[questionIndex]?.trim();
}

export function canSubmitTranscriptQuestionCard(state: TranscriptQuestionCardState, questions: readonly QaapAgentQuestionDTO[]): boolean {
    return questions.length > 0 && questions.every((_, index) => isTranscriptQuestionAnswered(state, index));
}

/** The request body answers, one per question in order (labels exactly as displayed). */
export function buildTranscriptQuestionAnswers(
    state: TranscriptQuestionCardState,
    questions: readonly QaapAgentQuestionDTO[],
): QaapAgentQuestionAnswerDTO[] {
    return questions.map((question, index) => {
        const other = state.other[index]?.trim();
        const selected = question.multiSelect || !other ? [...state.selected[index]] : [];
        return other ? { selected, other } : { selected };
    });
}
