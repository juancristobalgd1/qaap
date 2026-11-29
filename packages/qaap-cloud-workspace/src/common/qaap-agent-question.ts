// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Multiple-choice questions an agent asks the user mid-turn (Claude Code's `AskUserQuestion`).
 *
 * The harness pauses on a `can_use_tool` permission request for the tool; Qaap shows a question
 * card, and the user's answers go back as `allow` with `updatedInput = { ...originalInput, answers }`
 * where `answers` maps each EXACT question text to the chosen label (or labels, for multiSelect, or
 * free text). Everything here is pure so the backend can validate an answer without trusting the
 * browser: the questions are always rebuilt from the stored tool input, never from the request.
 */

/** Tool name of Claude Code's question tool. */
export const QAAP_AGENT_QUESTION_TOOL_NAME = 'AskUserQuestion';

/** How long a question waits for an answer before the agent is told nobody answered. */
export const QAAP_AGENT_QUESTION_TTL_MS = 15 * 60 * 1000;

/** Questions an agent may ask in one turn; further calls are refused so a loop cannot flood the user. */
export const QAAP_AGENT_QUESTION_MAX_PER_TURN = 5;

const MAX_QUESTIONS = 4;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_QUESTION_CHARS = 1000;
const MAX_HEADER_CHARS = 40;
const MAX_LABEL_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 600;
/** Free-text ("Other") answer cap per question, and for all answers together. */
export const QAAP_AGENT_QUESTION_MAX_OTHER_CHARS = 2000;
const MAX_TOTAL_ANSWER_CHARS = 8000;

export interface QaapAgentQuestionOption {
    readonly label: string;
    readonly description?: string;
}

/** One question as the user sees it (display-sanitized text). */
export interface QaapAgentQuestion {
    readonly header?: string;
    readonly question: string;
    readonly multiSelect: boolean;
    readonly options: readonly QaapAgentQuestionOption[];
}

/** The user's answer to one question: chosen labels and/or a free-text answer. */
export interface QaapAgentQuestionAnswer {
    readonly selected: readonly string[];
    readonly other?: string;
}

interface ParsedQuestion {
    /** Exact text the harness sent: the key of the `answers` map it expects back. */
    readonly rawQuestion: string;
    readonly rawLabels: readonly string[];
    readonly display: QaapAgentQuestion;
}

export type QaapAgentQuestionParseResult =
    | { readonly ok: true; readonly questions: readonly QaapAgentQuestion[] }
    | { readonly ok: false; readonly reason: string };

export type QaapAgentQuestionAnswerResult =
    | { readonly ok: true; readonly updatedInput: Record<string, unknown> }
    | { readonly ok: false; readonly reason: string };

/** Bidi overrides/isolates and zero-width characters that could disguise text in the card. */
// eslint-disable-next-line no-control-regex
const INVISIBLE_OR_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F​-‏‪-‮⁠-⁩﻿]/g;

/**
 * Plain display text: control, zero-width and bidi characters removed, whitespace runs collapsed
 * (newlines kept), trimmed and capped. The card renders it with `textContent`, never as markup.
 */
export function sanitizeAgentQuestionText(value: string, maxChars: number): string {
    const clean = value
        .replace(INVISIBLE_OR_CONTROL, '')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseQuestions(input: Record<string, unknown> | undefined): { readonly ok: true; readonly questions: readonly ParsedQuestion[] } | { readonly ok: false; readonly reason: string } {
    const list = input?.questions;
    if (!Array.isArray(list) || list.length === 0) {
        return { ok: false, reason: 'AskUserQuestion needs a non-empty "questions" array.' };
    }
    if (list.length > MAX_QUESTIONS) {
        return { ok: false, reason: `AskUserQuestion accepts at most ${MAX_QUESTIONS} questions per call.` };
    }
    const questions: ParsedQuestion[] = [];
    const seenQuestions = new Set<string>();
    for (const entry of list) {
        const record = asRecord(entry);
        const rawQuestion = typeof record?.question === 'string' ? record.question : '';
        const question = sanitizeAgentQuestionText(rawQuestion, MAX_QUESTION_CHARS);
        if (!question) {
            return { ok: false, reason: 'Every question needs non-empty "question" text.' };
        }
        if (seenQuestions.has(rawQuestion)) {
            return { ok: false, reason: 'Question texts must be unique.' };
        }
        seenQuestions.add(rawQuestion);
        const rawOptions = Array.isArray(record?.options) ? record.options : [];
        if (rawOptions.length < MIN_OPTIONS || rawOptions.length > MAX_OPTIONS) {
            return { ok: false, reason: `Each question needs ${MIN_OPTIONS}-${MAX_OPTIONS} options.` };
        }
        const rawLabels: string[] = [];
        const options: QaapAgentQuestionOption[] = [];
        for (const rawOption of rawOptions) {
            const option = asRecord(rawOption);
            const rawLabel = typeof option?.label === 'string' ? option.label : '';
            const label = sanitizeAgentQuestionText(rawLabel, MAX_LABEL_CHARS);
            if (!label || rawLabels.includes(rawLabel)) {
                return { ok: false, reason: 'Every option needs a non-empty, unique "label".' };
            }
            rawLabels.push(rawLabel);
            const description = typeof option?.description === 'string'
                ? sanitizeAgentQuestionText(option.description, MAX_DESCRIPTION_CHARS)
                : '';
            options.push({ label, ...(description ? { description } : {}) });
        }
        const header = typeof record?.header === 'string' ? sanitizeAgentQuestionText(record.header, MAX_HEADER_CHARS) : '';
        questions.push({
            rawQuestion,
            rawLabels,
            display: { ...(header ? { header } : {}), question, multiSelect: record?.multiSelect === true, options },
        });
    }
    return { ok: true, questions };
}

/** The questions of an `AskUserQuestion` tool input, ready to display, or why they cannot be asked. */
export function parseAgentQuestionInput(input: Record<string, unknown> | undefined): QaapAgentQuestionParseResult {
    const parsed = parseQuestions(input);
    return parsed.ok ? { ok: true, questions: parsed.questions.map(question => question.display) } : parsed;
}

/**
 * Check the user's answers against the stored tool input and build the `updatedInput` the harness
 * expects. `answers` has one entry per question, in order; labels are matched against the labels
 * as displayed (sanitized) and mapped back to the harness's exact strings.
 */
export function buildAgentQuestionUpdatedInput(
    input: Record<string, unknown> | undefined,
    answers: readonly QaapAgentQuestionAnswer[] | undefined,
): QaapAgentQuestionAnswerResult {
    const parsed = parseQuestions(input);
    if (!parsed.ok) {
        return parsed;
    }
    if (!Array.isArray(answers) || answers.length !== parsed.questions.length) {
        return { ok: false, reason: 'Answer every question.' };
    }
    const result: Record<string, string | string[]> = {};
    let total = 0;
    for (let index = 0; index < parsed.questions.length; index++) {
        const question = parsed.questions[index];
        const answer = asRecord(answers[index]);
        const selected = Array.isArray(answer?.selected) ? answer.selected : [];
        if (selected.some(label => typeof label !== 'string')) {
            return { ok: false, reason: 'Invalid answer.' };
        }
        const rawSelected: string[] = [];
        for (const label of selected as string[]) {
            const optionIndex = question.display.options.findIndex(option => option.label === label);
            if (optionIndex < 0) {
                return { ok: false, reason: 'An answer is not one of the offered options.' };
            }
            const raw = question.rawLabels[optionIndex];
            if (!rawSelected.includes(raw)) {
                rawSelected.push(raw);
            }
        }
        const other = typeof answer?.other === 'string'
            ? sanitizeAgentQuestionText(answer.other, QAAP_AGENT_QUESTION_MAX_OTHER_CHARS + 1)
            : '';
        if (other.length > QAAP_AGENT_QUESTION_MAX_OTHER_CHARS) {
            return { ok: false, reason: `Keep a written answer under ${QAAP_AGENT_QUESTION_MAX_OTHER_CHARS} characters.` };
        }
        const choices = other ? [...rawSelected, other] : rawSelected;
        if (choices.length === 0) {
            return { ok: false, reason: 'Answer every question.' };
        }
        if (!question.display.multiSelect && choices.length !== 1) {
            return { ok: false, reason: 'Pick one option or write your own answer, not both.' };
        }
        total += choices.reduce((sum, choice) => sum + choice.length, 0);
        if (total > MAX_TOTAL_ANSWER_CHARS) {
            return { ok: false, reason: 'Answers are too long.' };
        }
        result[question.rawQuestion] = question.display.multiSelect ? choices : choices[0];
    }
    return { ok: true, updatedInput: { ...(input ?? {}), answers: result } };
}

/** Deny message when nobody answered in time; mirrors the CLI's own wording so the model handles it the same way. */
export function agentQuestionTimeoutMessage(ttlMs: number = QAAP_AGENT_QUESTION_TTL_MS): string {
    const minutes = Math.round(ttlMs / 60000);
    return `No response after ${minutes} min: the user did not answer. Proceed with your best judgment, `
        + 'state the assumptions you made, and do not ask the same question again this turn.';
}

/** Deny message when the user dismissed the question card. */
export const QAAP_AGENT_QUESTION_DISMISSED_MESSAGE = 'The user dismissed the question without answering. '
    + 'Proceed with your best judgment, state the assumptions you made, and do not ask it again this turn.';

/** Deny message when questions cannot be shown in this run (unattended, background, or another question is open). */
export const QAAP_AGENT_QUESTION_UNAVAILABLE_MESSAGE = 'Interactive questions are not available in this run. '
    + 'Do not retry AskUserQuestion; proceed with your best judgment and state the assumptions you made.';
