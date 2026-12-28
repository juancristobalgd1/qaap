// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export type QaapPlan = 'free' | 'pro' | 'team';

/** Display name of a subscription plan. */
export function getPlanLabel(plan: QaapPlan): string {
    return capitalize(plan);
}

export function capitalize(text: string): string {
    return text ? text[0].toUpperCase() + text.slice(1) : text;
}

export function pluralize(count: number, word: string): string {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
}

export function collapseWhitespace(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}
