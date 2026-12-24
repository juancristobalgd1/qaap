// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createAgentBrandIcon } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import { normalizeBackendAgentId } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';

/** Names of the files sent with each user bubble; a bubble in this map gets its mentions painted. */
const fileNamesByBubble = new WeakMap<HTMLElement, readonly string[]>();

const SKIPPED_ANCESTORS = 'code, pre, a, button, .qaap-transcript-user-mention';
const IMAGE_FILE = /\.(png|jpe?g|gif|webp|svg|avif|heic|bmp|ico)$/i;

/**
 * Marks `host` as the text of a message the user sent, so its harness mentions and file names look as they did in the composer.
 * A name without an extension (`Image`) is left out: it may just be a word of the message.
 */
export function markTranscriptUserText(host: HTMLElement, fileNames: readonly string[]): void {
    fileNamesByBubble.set(host, [...new Set(fileNames.filter(name => /\S\.\w/.test(name)))].sort((a, b) => b.length - a.length));
}

function escapePattern(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createMention(kind: 'agent' | 'file', icon: HTMLElement | undefined, label: string): HTMLElement {
    const mention = document.createElement('span');
    mention.className = `qaap-transcript-user-mention theia-mod-${kind}`;
    if (icon) {
        mention.append(icon);
    }
    mention.append(label);
    return mention;
}

function createFileMention(fileName: string): HTMLElement {
    const icon = document.createElement('span');
    icon.className = `codicon ${IMAGE_FILE.test(fileName) ? 'codicon-file-media' : 'codicon-file'}`;
    icon.setAttribute('aria-hidden', 'true');
    return createMention('file', icon, fileName);
}

/** Paints the `@harness` mentions and attached file names under `root`, once per rendered block of a bubble marked before. */
export function decorateTranscriptUserMentions(host: HTMLElement, root: HTMLElement): void {
    const fileNames = fileNamesByBubble.get(host);
    if (!fileNames) {
        return;
    }
    const pattern = new RegExp([
        '(?<![\\w@/])@([a-z][\\w-]*)',
        ...(fileNames.length > 0 ? [`(?<![\\w/.-])(${fileNames.map(escapePattern).join('|')})(?![\\w-])`] : []),
    ].join('|'), 'gi');
    const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.parentElement?.closest(SKIPPED_ANCESTORS)) {
            nodes.push(node as Text);
        }
    }
    for (const node of nodes) {
        const parts: Array<string | HTMLElement> = [];
        let cursor = 0;
        for (const match of node.data.matchAll(pattern)) {
            const agentId = match[1] ? normalizeBackendAgentId(match[1]) : undefined;
            if (match[1] && !agentId) {
                continue;
            }
            parts.push(node.data.slice(cursor, match.index), agentId
                ? createMention('agent', createAgentBrandIcon(agentId, 'sm'), resolveAgentDisplayLabel(agentId))
                : createFileMention(match[2]));
            cursor = match.index! + match[0].length;
        }
        if (parts.length > 0) {
            node.replaceWith(...parts, node.data.slice(cursor));
        }
    }
}
