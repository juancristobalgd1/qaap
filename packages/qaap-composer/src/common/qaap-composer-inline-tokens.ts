// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { SHELL_AGENT_ID, THEIA_CODER_AGENT_ID, type QaapCreateAgentTaskQaiqModel } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { QaapTeamMention } from '@theia/qaap-shared-core/lib/common/qaap-team-mention';

/**
 * Room for an icon before a `#872` or a file name. The composer is a textarea with a painted copy on top, so an icon can
 * only sit where the text itself leaves room. Figure spaces never break a line apart from the text after them.
 */
export const QAAP_COMPOSER_ICON_PAD = '\u2007\u2007';

/** After the `/` of a picked skill, which is narrower than an `@`: a figure space and narrow ones that do not break the line. */
export const QAAP_COMPOSER_SKILL_GAP = '\u2007\u202f\u202f\u202f';

/** After the `@` of a picked mention: with the `@` it makes room for the icon, and it marks that the mention was picked. */
export const QAAP_COMPOSER_MENTION_GAP = '\u2007';

/** What a `@` mention picked in the menu stands for. */
export interface QaapComposerMentionPick {
    /** The text shown after the icon: a model (`Gemini Neon`) or a harness (`Claude Code`). */
    readonly label: string;
    readonly agentId: string;
    /** Absent for a harness: the turn runs with that harness's current model. */
    readonly model?: QaapCreateAgentTaskQaiqModel;
    /** For a harness: the model it runs when none was ever chosen for it here. */
    readonly firstModel?: QaapCreateAgentTaskQaiqModel;
}

export type QaapComposerPullRequestState = 'open' | 'closed' | 'merged';

export type QaapComposerInlineSegmentKind = 'text' | 'agent' | 'pull-request' | 'file' | 'plugin' | 'mcp' | 'skill' | 'command' | 'code' | 'link';

export interface QaapComposerInlineSegment {
    readonly kind: QaapComposerInlineSegmentKind;
    /** The exact draft text of the segment, marks included: the segments joined are the draft. */
    readonly text: string;
    readonly start: number;
    /** True when the token was picked in a menu, so its text leaves room for the icon. */
    readonly marked?: boolean;
    readonly pick?: QaapComposerMentionPick;
    readonly pullRequestNumber?: number;
    readonly fileName?: string;
    /** The skill, plugin or MCP server the token names. */
    readonly name?: string;
}

/** What the composer knows when it reads its draft. */
export interface QaapComposerInlineTokenSource {
    /** Harness ids a hand-typed `@claude` may name. */
    readonly agentIds?: ReadonlySet<string>;
    /** Names of the files attached to this message. */
    readonly fileNames?: readonly string[];
    /** Names of the plugins and MCP servers that go with this message. */
    readonly pluginNames?: readonly string[];
    readonly mcpNames?: readonly string[];
    readonly skillNames?: ReadonlySet<string>;
    readonly slashCommandNames?: ReadonlySet<string>;
}

/** The draft as it is sent, plus the harness and model of the mention that answers it. */
export interface QaapComposerSentDraft {
    readonly text: string;
    /** The draft as it was in the composer: what a send that fails gives back. */
    readonly source: string;
    readonly mention?: QaapComposerMentionPick;
}

const PICKS_STORAGE_KEY = 'qaap.composer.mentionPicks';
const MAX_REMEMBERED_PICKS = 60;

/** The invisible marks and the tokens of the composer draft. */
export namespace QaapComposerInlineTokens {

    const picks = new Map<string, QaapComposerMentionPick>();
    let picksLoaded = false;

    function storage(): Storage | undefined {
        try {
            return typeof window === 'undefined' ? undefined : window.localStorage;
        } catch {
            return undefined;
        }
    }

    function loadPicks(): void {
        if (picksLoaded) {
            return;
        }
        picksLoaded = true;
        try {
            const stored: unknown = JSON.parse(storage()?.getItem(PICKS_STORAGE_KEY) ?? '[]');
            for (const pick of Array.isArray(stored) ? stored as QaapComposerMentionPick[] : []) {
                if (typeof pick?.label === 'string' && pick.label && typeof pick.agentId === 'string' && pick.agentId) {
                    picks.set(pick.label.toLowerCase(), pick);
                }
            }
        } catch {
            /* an unreadable list only loses the colours of an old draft */
        }
    }

    function isSamePick(left: QaapComposerMentionPick, right: QaapComposerMentionPick): boolean {
        return left.agentId === right.agentId && left.model?.modelId === right.model?.modelId
            && left.model?.provider === right.model?.provider && left.model?.vendor === right.model?.vendor;
    }

    /**
     * The label a pick is written with. A label another harness or provider already stands for gets a suffix (`GPT 5.6 Sol · Codex`):
     * a draft holds only the label, so an earlier mention must never change its meaning.
     */
    function uniqueLabel(wanted: QaapComposerMentionPick, agentLabel: string): string {
        const candidates = [wanted.label, `${wanted.label} · ${agentLabel}`, `${wanted.label} · ${wanted.agentId}`];
        if (wanted.model) {
            candidates.push(`${wanted.label} · ${wanted.agentId}/${wanted.model.vendor}/${wanted.model.modelId}`);
        }
        return candidates.find(label => {
            const taken = picks.get(label.toLowerCase());
            return !taken || isSamePick(taken, wanted);
        }) ?? candidates[candidates.length - 1];
    }

    /**
     * Remembers what a picked label stands for, so a draft kept over a reload still sends to the right model. Answers the pick
     * with the label to write.
     */
    export function rememberPick(wanted: QaapComposerMentionPick, agentLabel = wanted.agentId): QaapComposerMentionPick {
        loadPicks();
        const pick = { ...wanted, label: uniqueLabel(wanted, agentLabel) };
        const key = pick.label.toLowerCase();
        picks.delete(key);
        picks.set(key, pick);
        while (picks.size > MAX_REMEMBERED_PICKS) {
            picks.delete(picks.keys().next().value!);
        }
        try {
            storage()?.setItem(PICKS_STORAGE_KEY, JSON.stringify([...picks.values()]));
        } catch {
            /* full or blocked storage: the pick still works until the page is reloaded */
        }
        return pick;
    }

    /** What was picked, the last one first. */
    export function recentPicks(): QaapComposerMentionPick[] {
        loadPicks();
        return [...picks.values()].reverse();
    }

    /** Test seam. */
    export function resetPicks(): void {
        picks.clear();
        picksLoaded = false;
    }

    export function mentionText(label: string): string {
        return `@${QAAP_COMPOSER_MENTION_GAP}${label}`;
    }

    export function pullRequestText(pullRequestNumber: number): string {
        return `${QAAP_COMPOSER_ICON_PAD}#${pullRequestNumber}`;
    }

    export function fileText(fileName: string): string {
        return `${QAAP_COMPOSER_ICON_PAD}${fileName}`;
    }

    /** A picked skill: `/name` with room for its icon over the `/`. */
    export function skillText(skillName: string): string {
        return `/${QAAP_COMPOSER_SKILL_GAP}${skillName}`;
    }

    function endsWord(text: string, index: number): boolean {
        return index >= text.length || !/[\p{L}\p{N}_]/u.test(text.charAt(index));
    }

    function startsWord(text: string, index: number): boolean {
        return index === 0 || /[\s([{"']/.test(text.charAt(index - 1));
    }

    /** The longest of `names` that `text` spells at `index`, so `GPT 5.6 Sol` is never read as `GPT 5.6`. */
    function longestNameAt(text: string, index: number, names: Iterable<string>): string | undefined {
        let best: string | undefined;
        for (const name of names) {
            if (name.length > (best?.length ?? 0) && text.startsWith(name, index) && endsWord(text, index + name.length)) {
                best = name;
            }
        }
        return best;
    }

    function stickyMatch(pattern: RegExp, text: string, index: number): string | undefined {
        pattern.lastIndex = index;
        return pattern.exec(text)?.[0];
    }

    const TYPED_AGENT = /@[a-z][\w-]*/iy;
    const PULL_REQUEST = /#\d+/y;
    const SLASH_TOKEN = /\/[a-z0-9]+(?:-[a-z0-9]+)*/y;
    const PICKED_SKILL = /[\p{L}\p{N}_][\p{L}\p{N}_-]*(?:[.:][\p{L}\p{N}_-]+)*/yu;
    const INLINE_CODE = /`[^`\n]+`/y;
    const LINK = /https?:\/\/[^\s<>"'`)\]]+/y;

    function tokenAt(text: string, index: number, source: QaapComposerInlineTokenSource): QaapComposerInlineSegment | undefined {
        const char = text.charAt(index);
        if (char === '@') {
            if (text.startsWith(QAAP_COMPOSER_MENTION_GAP, index + 1)) {
                loadPicks();
                const label = longestNameAt(text, index + 2, [...picks.values()].map(pick => pick.label));
                const pick = label ? picks.get(label.toLowerCase()) : undefined;
                return pick ? { kind: 'agent', text: mentionText(pick.label), start: index, marked: true, pick } : undefined;
            }
            const typed = startsWord(text, index) ? stickyMatch(TYPED_AGENT, text, index) : undefined;
            const agentId = typed?.slice(1).toLowerCase();
            return typed && agentId && source.agentIds?.has(agentId)
                ? { kind: 'agent', text: typed, start: index, pick: { label: typed.slice(1), agentId } }
                : undefined;
        }
        if (text.startsWith(QAAP_COMPOSER_ICON_PAD, index)) {
            const body = index + QAAP_COMPOSER_ICON_PAD.length;
            const number = stickyMatch(PULL_REQUEST, text, body);
            if (number) {
                return {
                    kind: 'pull-request', text: `${QAAP_COMPOSER_ICON_PAD}${number}`, start: index, marked: true,
                    pullRequestNumber: Number(number.slice(1)),
                };
            }
            const fileName = longestNameAt(text, body, source.fileNames ?? []);
            if (fileName) {
                return { kind: 'file', text: fileText(fileName), start: index, marked: true, fileName };
            }
            for (const [kind, names] of [['plugin', source.pluginNames], ['mcp', source.mcpNames]] as const) {
                const name = longestNameAt(text, body, names ?? []);
                if (name) {
                    return { kind, text: fileText(name), start: index, marked: true, name };
                }
            }
            return undefined;
        }
        if (char === '#') {
            const number = startsWord(text, index) ? stickyMatch(PULL_REQUEST, text, index) : undefined;
            return number && endsWord(text, index + number.length)
                ? { kind: 'pull-request', text: number, start: index, pullRequestNumber: Number(number.slice(1)) }
                : undefined;
        }
        if (char === '/') {
            const picked = text.startsWith(QAAP_COMPOSER_SKILL_GAP, index + 1) ? stickyMatch(PICKED_SKILL, text, index + 1 + QAAP_COMPOSER_SKILL_GAP.length) : undefined;
            if (picked) {
                return { kind: 'skill', text: skillText(picked), start: index, marked: true, name: picked };
            }
            const token = stickyMatch(SLASH_TOKEN, text, index);
            const name = token?.slice(1).toLowerCase();
            if (!token || !name) {
                return undefined;
            }
            // Skills win over slash-menu labels.
            const kind = source.skillNames?.has(name) ? 'skill' : source.slashCommandNames?.has(name) ? 'command' : 'text';
            return { kind, text: token, start: index };
        }
        const plain = char === '`' ? stickyMatch(INLINE_CODE, text, index)
            : char === 'h' && startsWord(text, index) ? stickyMatch(LINK, text, index) : undefined;
        return plain ? { kind: char === '`' ? 'code' : 'link', text: plain, start: index } : undefined;
    }

    /** Splits a draft into plain text and tokens; joined, the segments give the draft back. */
    export function parse(text: string, source: QaapComposerInlineTokenSource = {}): QaapComposerInlineSegment[] {
        const segments: QaapComposerInlineSegment[] = [];
        let plainStart = 0;
        let index = 0;
        while (index < text.length) {
            const token = tokenAt(text, index, source);
            if (!token) {
                index++;
                continue;
            }
            if (token.kind !== 'text') {
                if (index > plainStart) {
                    segments.push({ kind: 'text', text: text.slice(plainStart, index), start: plainStart });
                }
                segments.push(token);
                plainStart = index + token.text.length;
            }
            index += token.text.length;
        }
        if (plainStart < text.length) {
            segments.push({ kind: 'text', text: text.slice(plainStart), start: plainStart });
        }
        return segments;
    }

    /** Drops the icon room: nothing at the start of a word, one space where two words would join. */
    function withoutPads(text: string): string {
        return text
            .replace(new RegExp(`(^|\\s)${QAAP_COMPOSER_ICON_PAD}`, 'g'), '$1')
            .split(QAAP_COMPOSER_ICON_PAD).join(' ')
            .split(`@${QAAP_COMPOSER_MENTION_GAP}`).join('@');
    }

    /**
     * Who answers: the agent named first in the message, or the only one, named at its end (`fix this @Claude`). Nobody else is:
     * one named in between is asked for by who answers (`ask @GPT to review it`).
     */
    function leadOf(segments: readonly QaapComposerInlineSegment[]): QaapComposerInlineSegment | undefined {
        const agents = segments.filter(segment => segment.kind === 'agent' && segment.pick);
        // Neither can work for another agent: their mention sends them the message, as always.
        const alone = [...agents].reverse().find(segment => segment.pick!.agentId === SHELL_AGENT_ID || segment.pick!.agentId === THEIA_CODER_AGENT_ID);
        if (alone) {
            return alone;
        }
        const words = segments.filter(segment => segment.text.trim());
        return words[0]?.kind === 'agent' ? agents[0]
            : agents.length === 1 && (words[words.length - 1] === agents[0]) ? agents[0] : undefined;
    }

    /**
     * The draft as the agent gets it: no marks, the mention of who answers as the id the backend routes by (`@antigravity`), and
     * the others as teammates ({@link QaapTeamMention}).
     */
    export function toSentDraft(draft: string, agentIds?: ReadonlySet<string>): QaapComposerSentDraft {
        const segments = parse(draft, { agentIds });
        const lead = leadOf(segments);
        const text = segments.map(segment => {
            if (segment.kind === 'skill' && segment.marked) {
                return `/${segment.name}`;
            }
            if (segment.kind !== 'agent' || !segment.pick) {
                return segment.text;
            }
            if (segment !== lead && lead?.pick?.agentId !== SHELL_AGENT_ID && lead?.pick?.agentId !== THEIA_CODER_AGENT_ID) {
                return QaapTeamMention.format(segment.pick);
            }
            return segment.marked ? `@${segment.pick.agentId}` : segment.text;
        }).join('');
        return { text: withoutPads(text).trim(), source: draft, ...(lead?.pick ? { mention: lead.pick } : {}) };
    }

    /** Names written by hand or pasted (`@GPT-6.3-Astra`) stand for the same as when they are picked in the menu. */
    export function withTypedMentions(draft: string, picks: readonly QaapComposerMentionPick[]): string {
        if (!draft.includes('@')) {
            return draft;
        }
        const byLabel = new Map<string, QaapComposerMentionPick>();
        for (const pick of picks) {
            const key = pick.label.toLowerCase();
            if (!byLabel.has(key)) {
                byLabel.set(key, pick);
            }
        }
        const labels = [...byLabel.keys()].sort((left, right) => right.length - left.length).map(label => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        if (labels.length === 0) {
            return draft;
        }
        const typed = new RegExp(`(^|[\\s(])@(${labels.join('|')})(?![\\w-]|\\.\\w)`, 'gi');
        const mark = (text: string): string => parse(text).map(segment => segment.kind !== 'text' ? segment.text : segment.text.replace(typed,
            (_match, before: string, label: string) => `${before}${mentionText(rememberPick(byLabel.get(label.toLowerCase())!).label)}`)).join('');
        // Odd parts are fenced blocks (an open one runs to the end): code stays as it was pasted.
        return draft.split(/(^[ \t]*(?:```|~~~)[\s\S]*?(?:^[ \t]*(?:```|~~~)[ \t]*$|$(?![\s\S])))/m).map((part, index) => index % 2 ? part : mark(part)).join('');
    }

    /** A message that was sent, back in the composer: its teammates are mentions again. */
    export function fromSent(text: string): string {
        // The label can belong to another agent in this browser: the draft gets the one that stands for this teammate.
        return QaapTeamMention.replace(text, teammate => mentionText(rememberPick(teammate).label));
    }

    /**
     * The picked token that ends at `caret`: Backspace removes it whole, never one letter of a name. A skill, plugin or server
     * goes at the first press, together with the space written after it.
     */
    export function markedTokenEndingAt(
        draft: string,
        caret: number,
        source: QaapComposerInlineTokenSource,
    ): { readonly start: number; readonly end: number } | undefined {
        const token = parse(draft, source).find(segment => {
            const after = caret - segment.start - segment.text.length;
            return segment.marked && (after === 0 || after === 1 && !!segment.name && draft.charAt(caret - 1) === ' ' && /^(\s|$)/.test(draft.slice(caret)));
        });
        return token ? { start: token.start, end: caret } : undefined;
    }

    /** Puts `token` at `caret` as a word of its own, followed by a space. */
    export function insertToken(draft: string, caret: number, token: string): { readonly value: string; readonly caret: number } {
        const at = Math.max(0, Math.min(caret, draft.length));
        const before = draft.slice(0, at);
        const after = draft.slice(at);
        const inserted = `${before && !/\s$/.test(before) ? ' ' : ''}${token}${/^\s/.test(after) ? '' : ' '}`;
        return { value: before + inserted + after, caret: at + inserted.length };
    }

    /** Whether the draft has the token of this file, plugin or server. */
    export function has(draft: string, name: string): boolean {
        return parse(draft, { fileNames: [name] }).some(segment => segment.kind === 'file');
    }

    /** Takes the last mention of an attached file (or plugin, or server) out of the draft, with the space that followed it. */
    export function removeFile(draft: string, fileName: string): string {
        const token = parse(draft, { fileNames: [fileName] }).filter(segment => segment.kind === 'file').pop();
        if (!token) {
            return draft;
        }
        const end = token.start + token.text.length;
        return draft.slice(0, token.start) + draft.slice(draft.charAt(end) === ' ' ? end + 1 : end);
    }
}
