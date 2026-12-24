// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createAgentBrandIcon } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import {
    QAAP_COMPOSER_ICON_PAD,
    QAAP_COMPOSER_MENTION_GAP,
    QaapComposerInlineTokens,
    type QaapComposerInlineSegment,
    type QaapComposerInlineTokenSource,
    type QaapComposerPullRequestState,
} from './qaap-composer-inline-tokens';

export interface StickyComposerSyntaxHighlightUi {
    refresh(): void;
    /** Assign textarea value and refresh the mirror (input events do not fire programmatically). */
    syncInputValue(value: string): void;
    dispose(): void;
}

const TOKEN_CLASS: Record<Exclude<QaapComposerInlineSegment['kind'], 'text'>, string> = {
    agent: 'theia-mod-token-agent',
    'pull-request': 'theia-mod-token-pull-request',
    file: 'theia-mod-token-file',
    plugin: 'theia-mod-token-skill theia-mod-token-plugin',
    mcp: 'theia-mod-token-skill theia-mod-token-mcp',
    skill: 'theia-mod-token-skill',
    command: 'theia-mod-token-slash-command',
    code: 'theia-mod-token-code',
    link: 'theia-mod-token-link',
};

const PULL_REQUEST_ICON: Record<QaapComposerPullRequestState, string> = {
    open: 'codicon-git-pull-request',
    closed: 'codicon-git-pull-request-closed',
    merged: 'codicon-git-merge',
};

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg|avif|heic|bmp|ico)$/i;

function createCodicon(name: string): HTMLElement {
    const icon = document.createElement('span');
    icon.className = `codicon ${name}`;
    return icon;
}

/** The invisible text an icon covers (an `@`, the icon room), so icon and text take exactly the room the textarea gives them. */
function createIconSlot(text: string, icon: HTMLElement): HTMLElement {
    const slot = document.createElement('span');
    slot.className = 'theia-mod-token-icon-slot';
    slot.append(text, icon);
    return slot;
}

function renderSegment(
    segment: QaapComposerInlineSegment,
    getPullRequestState: ((pullRequestNumber: number) => QaapComposerPullRequestState | undefined) | undefined,
    createNamedIcon: (kind: 'plugin' | 'mcp', name: string) => HTMLElement,
): Node {
    if (segment.kind === 'text') {
        return document.createTextNode(segment.text);
    }
    const token = document.createElement('span');
    token.className = TOKEN_CLASS[segment.kind];
    if (segment.kind === 'agent') {
        const icon = createAgentBrandIcon(segment.pick?.agentId, 'sm');
        if (icon) {
            const room = segment.marked ? `@${QAAP_COMPOSER_MENTION_GAP}` : '@';
            token.append(createIconSlot(room, icon), segment.text.slice(room.length));
            return token;
        }
    } else if (segment.kind === 'pull-request') {
        const state = getPullRequestState?.(segment.pullRequestNumber!) ?? 'open';
        token.classList.add(`theia-mod-pr-${state}`);
        if (segment.marked) {
            token.append(createIconSlot(QAAP_COMPOSER_ICON_PAD, createCodicon(PULL_REQUEST_ICON[state])), segment.text.slice(QAAP_COMPOSER_ICON_PAD.length));
            return token;
        }
    } else if (segment.kind === 'file') {
        const icon = createCodicon(IMAGE_FILE.test(segment.fileName ?? '') ? 'codicon-file-media' : 'codicon-file');
        token.append(createIconSlot(QAAP_COMPOSER_ICON_PAD, icon), segment.text.slice(QAAP_COMPOSER_ICON_PAD.length));
        return token;
    } else if (segment.name) {
        const icon = segment.kind === 'plugin' || segment.kind === 'mcp' ? createNamedIcon(segment.kind, segment.name) : createCodicon('codicon-book');
        token.append(createIconSlot(segment.text.slice(0, -segment.name.length), icon), segment.name);
        return token;
    }
    token.append(segment.text);
    return token;
}

function nameSet(names: readonly string[] | undefined): ReadonlySet<string> {
    return new Set((names ?? []).map(name => name.trim().toLowerCase()).filter(Boolean));
}

/**
 * Mirror layer that paints the draft over the sticky composer textarea: mentions with their icon, attached files, skills,
 * inline code and links. Styles must never change the width of the text, or the caret would drift away from it.
 */
export function attachStickyComposerSyntaxHighlight(options: {
    inputEditor: HTMLElement;
    input: HTMLTextAreaElement;
    getSkillNames?: () => readonly string[];
    getSlashCommandNames?: () => readonly string[];
    /** Harness ids a hand-typed `@claude` may name. */
    getAgentIds?: () => readonly string[];
    /** Names of the files attached to this message. */
    getFileNames?: () => readonly string[];
    /** The plugins that go with this message. */
    getPlugins?: () => readonly { readonly name: string; readonly iconUrl?: string }[];
    getMcpNames?: () => readonly string[];
    createPluginIcon?: (iconUrl: string | undefined) => HTMLElement;
    createMcpIcon?: (name: string) => HTMLElement;
    getPullRequestState?: (pullRequestNumber: number) => QaapComposerPullRequestState | undefined;
}): StickyComposerSyntaxHighlightUi {
    const { inputEditor, input } = options;
    inputEditor.classList.add('theia-mod-syntax-highlight-host');

    const highlight = document.createElement('div');
    highlight.className = 'theia-mobile-projects-sticky-composer-input-highlight';
    highlight.setAttribute('aria-hidden', 'true');
    inputEditor.insertBefore(highlight, input);
    input.classList.add('theia-mod-highlight-input');
    // Spellcheck underlines still paint on transparent textarea text and look like red ghosts.
    const previousSpellcheck = input.spellcheck;
    input.spellcheck = false;

    const tokenSource = (): QaapComposerInlineTokenSource => ({
        skillNames: nameSet(options.getSkillNames?.()),
        slashCommandNames: nameSet(options.getSlashCommandNames?.()),
        agentIds: nameSet(options.getAgentIds?.()),
        fileNames: options.getFileNames?.(),
        pluginNames: options.getPlugins?.().map(plugin => plugin.name),
        mcpNames: options.getMcpNames?.(),
    });

    /** Kept between repaints: a new image for each letter typed would blink. */
    const namedIcons = new Map<string, HTMLElement>();
    const refresh = (): void => {
        const used = new Set<string>();
        const createNamedIcon = (kind: 'plugin' | 'mcp', name: string): HTMLElement => {
            const key = `${kind}:${name}`;
            const slotted = namedIcons.get(key);
            if (slotted) {
                // An image that failed has put its fallback in the holder.
                return used.has(key) ? slotted.cloneNode(true) as HTMLElement : (used.add(key), slotted);
            }
            const holder = document.createElement('span');
            holder.className = 'theia-mod-token-plugin-icon';
            holder.append(kind === 'mcp'
                ? options.createMcpIcon?.(name) ?? createCodicon('codicon-plug')
                : options.createPluginIcon?.(options.getPlugins?.().find(plugin => plugin.name === name)?.iconUrl) ?? createCodicon('codicon-extensions'));
            namedIcons.set(key, holder);
            used.add(key);
            return holder;
        };
        const segments = input.value ? QaapComposerInlineTokens.parse(input.value, tokenSource()) : [];
        highlight.replaceChildren(...segments.map(segment => renderSegment(segment, options.getPullRequestState, createNamedIcon)));
        highlight.scrollTop = input.scrollTop;
    };

    const onScroll = (): void => {
        highlight.scrollTop = input.scrollTop;
    };

    /** Backspace after a picked mention selects all of it, so the browser's own delete (undoable) removes the whole token. */
    const onKeyDown = (event: KeyboardEvent): void => {
        const caret = input.selectionStart;
        if (event.key !== 'Backspace' || event.defaultPrevented || event.isComposing
            || event.metaKey || event.ctrlKey || event.altKey || caret !== input.selectionEnd) {
            return;
        }
        const token = QaapComposerInlineTokens.markedTokenEndingAt(input.value, caret, tokenSource());
        if (token) {
            input.setSelectionRange(token.start, token.end);
        }
    };

    input.addEventListener('input', refresh);
    input.addEventListener('scroll', onScroll);
    input.addEventListener('keydown', onKeyDown);
    refresh();

    /** Clear textarea + mirror together after programmatic submit/restore mutations. */
    const syncInputValue = (value: string): void => {
        input.value = value;
        refresh();
    };

    return {
        refresh,
        syncInputValue,
        dispose: () => {
            input.removeEventListener('input', refresh);
            input.removeEventListener('scroll', onScroll);
            input.removeEventListener('keydown', onKeyDown);
            highlight.remove();
            input.classList.remove('theia-mod-highlight-input');
            input.spellcheck = previousSpellcheck;
            inputEditor.classList.remove('theia-mod-syntax-highlight-host');
        },
    };
}
