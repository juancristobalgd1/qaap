// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { AIVariableResolutionRequest } from '@theia/ai-core';
import { generateUuid } from '@theia/core/lib/common/uuid';
import type { QaapAgentAttachmentRef } from './qaap-agent-attachment-contract';

export const PENDING_COMPOSER_CONTEXT_ARG_PREFIX = '__qaap_pending__:';
/**
 * Arg of the request an uploaded attachment chip carries. The bytes live in the attachment store; the request only
 * names the attachment id, so the send path can lift the id into the message body and keep it out of the prompt text.
 */
export const QAAP_COMPOSER_ATTACHMENT_ARG_PREFIX = '__qaap_attachment__:';

export interface StickyComposerContextEntry {
    readonly id: string;
    request: AIVariableResolutionRequest;
    /** Blob URL for instant preview before upload/encoding finishes. */
    localPreviewSrc?: string;
    pending?: boolean;
    displayName?: string;
    plugin?: { readonly id: string; readonly name: string; readonly iconUrl?: string };
    /** A server of the user switched on for the conversation while this message is written; `setAttached` is that switch. */
    mcp?: { readonly id: string; readonly name: string; readonly url?: string; readonly setAttached: (attached: boolean) => void };
    /** Set once an attachment is uploaded outside the project: the chip keeps the ref and sends only its id. */
    attachment?: QaapAgentAttachmentRef;
}

export function buildPendingComposerContextArg(id: string): string {
    return `${PENDING_COMPOSER_CONTEXT_ARG_PREFIX}${id}`;
}

export function isPendingComposerContextArg(arg: string | undefined): boolean {
    return !!arg?.startsWith(PENDING_COMPOSER_CONTEXT_ARG_PREFIX);
}

export function buildComposerAttachmentContextArg(attachmentId: string): string {
    return `${QAAP_COMPOSER_ATTACHMENT_ARG_PREFIX}${attachmentId}`;
}

/** The attachment id a request names, or `undefined` when the request is not an uploaded-attachment reference. */
export function composerAttachmentIdFromRequest(request: AIVariableResolutionRequest | undefined): string | undefined {
    const arg = request?.arg?.trim();
    if (!arg?.startsWith(QAAP_COMPOSER_ATTACHMENT_ARG_PREFIX)) {
        return undefined;
    }
    const id = arg.slice(QAAP_COMPOSER_ATTACHMENT_ARG_PREFIX.length);
    return id.length > 0 ? id : undefined;
}

/**
 * The `attachments` of a request body: one `{ id }` per uploaded-attachment request, in order. `undefined` when there
 * is none, so the caller omits the field entirely.
 */
export function composerAttachmentBodyRefs(
    requests: readonly AIVariableResolutionRequest[] | undefined,
): Array<{ readonly id: string }> | undefined {
    const refs: Array<{ readonly id: string }> = [];
    for (const request of requests ?? []) {
        const id = composerAttachmentIdFromRequest(request);
        if (id && !refs.some(ref => ref.id === id)) {
            refs.push({ id });
        }
    }
    return refs.length ? refs : undefined;
}

/**
 * Settles an optimistic chip once its upload resolved. An attachment keeps its blob thumbnail (the transcript and the
 * chip show it until the message is stored); any other request drops the preview as before.
 */
export function finalizeComposerContextEntry(
    entry: StickyComposerContextEntry,
    request: AIVariableResolutionRequest,
    attachment?: QaapAgentAttachmentRef,
): void {
    if (!attachment) {
        revokeComposerContextPreview(entry);
        entry.localPreviewSrc = undefined;
    }
    entry.request = request;
    entry.attachment = attachment;
    entry.pending = false;
    entry.displayName = undefined;
}

export function createComposerContextEntry(request: AIVariableResolutionRequest): StickyComposerContextEntry {
    return { id: generateUuid(), request };
}

/** What goes with the message as a name in its text, not as an attachment over it. */
export function composerInlineContext(entry: StickyComposerContextEntry): { readonly kind: 'plugin' | 'mcp'; readonly id: string; readonly name: string; readonly iconUrl?: string } | undefined {
    return entry.plugin ? { kind: 'plugin', ...entry.plugin } : entry.mcp ? { kind: 'mcp', id: entry.mcp.id, name: entry.mcp.name } : undefined;
}

export function attachComposerMcp(entries: StickyComposerContextEntry[], mcp: NonNullable<StickyComposerContextEntry['mcp']>): void {
    if (!entries.some(entry => entry.mcp?.id === mcp.id)) {
        entries.push({ ...createComposerContextEntry({ variable: { id: 'qaap.mcp', name: 'mcp', description: '' }, arg: mcp.id }), mcp });
    }
}

export function detachComposerMcp(entries: StickyComposerContextEntry[], serverId: string): void {
    const index = entries.findIndex(entry => entry.mcp?.id === serverId);
    if (index >= 0) {
        entries.splice(index, 1);
    }
}

export function attachComposerPlugin(entries: StickyComposerContextEntry[], plugin: NonNullable<StickyComposerContextEntry['plugin']>): void {
    if (!entries.some(entry => entry.plugin?.id === plugin.id)) {
        entries.push({
            ...createComposerContextEntry({ variable: { id: 'qaap.plugin', name: 'plugin', description: '' }, arg: plugin.id }),
            plugin,
        });
    }
}

export function detachComposerPlugin(entries: StickyComposerContextEntry[], pluginId: string): void {
    for (let index = entries.length - 1; index >= 0; index--) {
        if (entries[index].plugin?.id === pluginId) {
            entries.splice(index, 1);
        }
    }
}

export function composerPluginIds(entries: readonly StickyComposerContextEntry[]): string[] | undefined {
    const ids = [...new Set(entries.flatMap(entry => entry.plugin ? [entry.plugin.id] : []))];
    return ids.length ? ids : undefined;
}

export function revokeComposerContextPreview(entry: StickyComposerContextEntry | undefined): void {
    const src = entry?.localPreviewSrc;
    if (src?.startsWith('blob:')) {
        URL.revokeObjectURL(src);
    }
}

export function disposeComposerContextEntries(entries: readonly StickyComposerContextEntry[]): void {
    for (const entry of entries) {
        revokeComposerContextPreview(entry);
    }
}

export function composerContextRequests(
    entries: readonly StickyComposerContextEntry[],
): AIVariableResolutionRequest[] {
    return entries
        .filter(entry => !composerInlineContext(entry) && !entry.pending && !isPendingComposerContextArg(entry.request.arg))
        .map(entry => entry.request);
}

export function hasPendingComposerContextEntries(entries: readonly StickyComposerContextEntry[]): boolean {
    return entries.some(entry => entry.pending || isPendingComposerContextArg(entry.request.arg));
}
