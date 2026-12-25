// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Heuristic conversation-title derivation shared by the backend store (where titles are first
 * set) and any frontend fallback. Pure and side-effect free so it can be unit tested and reused
 * everywhere. The goal is a short, human-readable excerpt of the first user prompt that never ends
 * mid-word and carries no trailing ellipsis/punctuation.
 *
 * LLM upgrade seam: the qaap backend only shells out to agent CLIs and has no `LanguageModel`
 * access in `src/node/` (upstream's {@link ChatSessionNamingAgent} lives in the browser DI graph),
 * so an LLM-generated title is not wire-able from this code path in a few lines. When a backend
 * naming pathway exists, add an async `upgradeConversationTitle(conv)` that replaces the heuristic
 * title and propagates it through the existing `{ type: 'updated' }` summary event — the sidebar
 * already refreshes rows from those events, so no extra plumbing is needed.
 */

import { QAAP_AGENTS_HUB_QUICK_ACTIONS } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';

/** Target character length for a derived title. */
const TITLE_TARGET_LENGTH = 48;
/** Lower bound of the window in which a clause boundary is preferred over a plain word cut. */
const CLAUSE_MIN = 24;
/** Upper bound of the window in which a clause boundary is preferred over a plain word cut. */
const CLAUSE_MAX = 56;

/** Trailing filler words trimmed from a plain word-boundary cut so titles do not dangle. */
const TRAILING_STOPWORDS: ReadonlySet<string> = new Set([
    'and', 'or', 'to', 'the', 'a', 'an', 'with', 'for', 'of', 'in', 'on', 'at', 'by',
    'then', 'that', 'this', 'y', 'o', 'que', 'de', 'la', 'el', 'los', 'las', 'con', 'para',
]);

/** Clause connectors (surrounded by spaces) that make a good cut point. */
const CLAUSE_CONNECTORS: readonly string[] = [' and ', ' then '];

/**
 * Derive a short, readable conversation title from the first user message.
 * Returns an empty string when there is nothing meaningful to derive from — callers supply their
 * own localized fallback (e.g. 'New conversation').
 */
export function deriveConversationTitle(firstUserMessage: string): string {
    const quickAction = quickActionConversationTitle(firstUserMessage);
    if (quickAction) {
        return quickAction;
    }
    const cleaned = withoutLeader(cleanPromptText(resolveConversationTitleSeed(firstUserMessage)));
    if (!cleaned) {
        return '';
    }
    return clipToTitle(cleaned);
}

/**
 * A quick-action chip sends a long canned prompt ("Find and fix a bug in this project. Reproduce…");
 * clipped, every such task read the same in the sidebar. Its title is the chip's label instead
 * ("Fix a bug"). Only an unedited prompt counts: a prompt the user changed is titled from its text.
 */
/** The heuristic (clipped prompt) title, ignoring the quick-action label: what older tasks stored. */
export function clippedPromptTitle(firstUserMessage: string): string {
    const cleaned = cleanPromptText(resolveConversationTitleSeed(firstUserMessage));
    return cleaned ? clipToTitle(cleaned) : '';
}

/**
 * The chip label for a title that is exactly the clipped canned prompt of a quick action (what tasks
 * stored before the label), so a task can be repaired even when its first message is gone.
 */
export function quickActionTitleForStoredTitle(title: string | undefined): string | undefined {
    if (!title) {
        return undefined;
    }
    const exact = QAAP_AGENTS_HUB_QUICK_ACTIONS.find(action => clippedPromptTitle(action.promptDefault) === title);
    if (exact) {
        return exact.labelDefault;
    }
    // Older builds clipped with a trailing ellipsis ("…, flag r…"): a long prefix of a canned prompt.
    const stem = title.replace(/\s*(?:…|\.\.\.)\s*$/, '').trim();
    if (stem === title.trim() || stem.length < 24) {
        return undefined;
    }
    return QAAP_AGENTS_HUB_QUICK_ACTIONS.find(action => action.promptDefault.startsWith(stem))?.labelDefault;
}

export function quickActionConversationTitle(firstUserMessage: string): string | undefined {
    const message = firstUserMessage?.trim();
    if (!message) {
        return undefined;
    }
    return QAAP_AGENTS_HUB_QUICK_ACTIONS.find(action => action.promptDefault === message)?.labelDefault;
}

/**
 * Composer attachments (preview feedback, images, files) are sent as a machine preamble followed by
 * the user's draft — see `qaap-composer-attachment-prompt.ts` in `@theia/qaap-shared-core`. The
 * markers are mirrored here (not imported) because that module pulls in `@theia/ai-core`, which the
 * backend title path must not load.
 */
const ATTACHMENT_PREAMBLE_PREFIX = 'The user attached the following context';
const ATTACHMENT_CONTEXT_HEADER = /^### (?:previewFeedback|imageContext):/m;
const ATTACHMENT_SECTION_SEPARATOR = '\n\n---\n\n';
const PREVIEW_FEEDBACK_COMMENT = /^- Comment:\s*(.+)$/gm;
/** Drafts the composer fills in on the user's behalf; they say nothing about the task. */
const GENERIC_ATTACHMENT_DRAFTS: readonly RegExp[] = [
    /^please address the attached preview feedback\.?$/i,
];

function hasComposerAttachmentPreamble(message: string): boolean {
    return message.startsWith(ATTACHMENT_PREAMBLE_PREFIX) || ATTACHMENT_CONTEXT_HEADER.test(message);
}

/**
 * The part of a first user message worth titling: the typed draft after any attachment preamble,
 * or — when the draft is empty or composer boilerplate — the preview-feedback annotation comments.
 */
export function resolveConversationTitleSeed(message: string): string {
    if (!message || !hasComposerAttachmentPreamble(message)) {
        return message;
    }
    const separatorIndex = message.lastIndexOf(ATTACHMENT_SECTION_SEPARATOR);
    const draft = separatorIndex >= 0
        ? message.slice(separatorIndex + ATTACHMENT_SECTION_SEPARATOR.length).trim()
        : '';
    if (draft && !GENERIC_ATTACHMENT_DRAFTS.some(pattern => pattern.test(draft))) {
        return draft;
    }
    const comments = [...message.matchAll(PREVIEW_FEEDBACK_COMMENT)]
        .map(match => match[1].trim())
        .filter(Boolean);
    return comments.length > 0 ? comments.join('; ') : draft;
}

/** True for titles persisted before {@link resolveConversationTitleSeed} existed (the raw preamble). */
export function isComposerAttachmentPreambleTitle(title: string | undefined): boolean {
    return !!title && title.startsWith(ATTACHMENT_PREAMBLE_PREFIX);
}

/**
 * "@codex leads: fix the login" is about the login. Every chat of a team starts by naming who leads it, and named after
 * that they all read the same in the sidebar. A message that says nothing else keeps it.
 */
function withoutLeader(text: string): string {
    const rest = text.replace(/^@[\w.-]+[,:]?\s+(?:dirige|lidera|leads?)\b\s*(?:[.,:;–—-]\s*)?/iu, '');
    return rest && rest !== text ? rest.charAt(0).toUpperCase() + rest.slice(1) : text;
}

/** Strip markdown noise and collapse whitespace to a single readable line. */
function cleanPromptText(input: string): string {
    if (!input) {
        return '';
    }
    let text = input;
    // Fenced code blocks (``` ... ``` or ~~~ ... ~~~) — drop entirely.
    text = text.replace(/```[\s\S]*?```/g, ' ');
    text = text.replace(/~~~[\s\S]*?~~~/g, ' ');
    // Images ![alt](url) -> alt, then links [text](url) -> text.
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    // Inline code `code` -> code.
    text = text.replace(/`([^`]*)`/g, '$1');
    // Leading block markers per line: headings, blockquotes, list bullets, ordered markers.
    text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
    text = text.replace(/^\s{0,3}>\s?/gm, '');
    text = text.replace(/^\s*[-*+]\s+/gm, '');
    text = text.replace(/^\s*\d+[.)]\s+/gm, '');
    // Emphasis / strikethrough markers. An underscore inside a word is part of it (html_render, snake_case names).
    text = text.replace(/\*\*|~~|\*/g, '');
    text = text.replace(/(^|[^A-Za-z0-9])_{1,2}(?=[A-Za-z0-9])/g, '$1');
    text = text.replace(/(?<=[A-Za-z0-9])_{1,2}(?![A-Za-z0-9])/g, '');
    // Collapse all whitespace.
    return text.replace(/\s+/g, ' ').trim();
}

/** Cut to ~{@link TITLE_TARGET_LENGTH} chars, preferring a clause boundary in the clause window. */
function clipToTitle(text: string): string {
    if (text.length <= TITLE_TARGET_LENGTH) {
        return trimTitleEnd(text);
    }
    const clausePos = findClauseBoundary(text);
    if (clausePos !== undefined) {
        return trimTitleEnd(text.slice(0, clausePos));
    }
    return trimTitleEnd(dropTrailingStopword(cutAtWordBoundary(text)));
}

/**
 * Find the last clause-boundary cut position that lands within [{@link CLAUSE_MIN}, {@link CLAUSE_MAX}].
 * Boundaries are commas, periods, and the connectors in {@link CLAUSE_CONNECTORS}. The cut position
 * is the index where the clause text ends (exclusive of the punctuation/connector).
 */
function findClauseBoundary(text: string): number | undefined {
    let best: number | undefined;
    const consider = (pos: number): void => {
        if (pos >= CLAUSE_MIN && pos <= CLAUSE_MAX && (best === undefined || pos > best)) {
            best = pos;
        }
    };
    for (let i = 0; i < text.length; i++) {
        const ch = text.charAt(i);
        if (ch === ',' || ch === '.' || ch === ';' || ch === '!' || ch === '?') {
            consider(i);
        }
    }
    for (const connector of CLAUSE_CONNECTORS) {
        let from = 0;
        for (;;) {
            const idx = text.indexOf(connector, from);
            if (idx < 0) {
                break;
            }
            consider(idx);
            from = idx + 1;
        }
    }
    return best;
}

/** Cut at the last space at or before the target length (hard cut only for a single giant token). */
function cutAtWordBoundary(text: string): string {
    if (text.length <= TITLE_TARGET_LENGTH) {
        return text;
    }
    const window = text.slice(0, TITLE_TARGET_LENGTH + 1);
    const lastSpace = window.lastIndexOf(' ');
    if (lastSpace > 0) {
        return text.slice(0, lastSpace);
    }
    // Single word longer than the target — no safe boundary; hard cut as a last resort.
    return text.slice(0, TITLE_TARGET_LENGTH);
}

/** Drop a single trailing connective/preposition so a word cut does not dangle. */
function dropTrailingStopword(text: string): string {
    const words = text.split(' ').filter(Boolean);
    while (words.length > 1 && TRAILING_STOPWORDS.has(words[words.length - 1].toLowerCase())) {
        words.pop();
    }
    return words.join(' ');
}

/** Remove trailing whitespace, punctuation and ellipsis. */
function trimTitleEnd(text: string): string {
    return text.replace(/[\s.,;:!?¡¿…–—-]+$/u, '').trim();
}
