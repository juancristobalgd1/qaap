// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    isQaapTranscriptVisualToolName,
    QAAP_AGENT_VISUAL_DEFAULT_TITLE,
    QAAP_AGENT_VISUAL_MIN_HEIGHT,
    type QaapAgentVisualRenderInput,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-visual-protocol';
import {
    buildQaapVisualSrcdoc,
    isQaapVisualResultOk,
    parseQaapTranscriptVisualInput,
    QAAP_VISUAL_IFRAME_SANDBOX,
    readQaapVisualHeightMessage,
    type QaapVisualTheme,
} from '../common/qaap-visual-srcdoc';

export const MOBILE_VISUAL_TOOL_CARD_CLASS = 'theia-mobile-visual-card';

/** A rendered `html_render` card: its element, and `dispose` to drop the message listener and any open full view. */
export interface MobileVisualToolCard {
    readonly element: HTMLElement;
    dispose(): void;
}

/** The tool segments of a turn that are `html_render` calls, in order (each one gets its own card). */
export function findQaapVisualToolSegments(
    segments: readonly QaapAgentMessageSegmentDTO[],
): Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>[] {
    return segments.filter((segment): segment is Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }> =>
        segment.type === 'tool' && isQaapTranscriptVisualToolName(segment.name));
}

/** The app's current theme, from the body class Qaap's theme sets (light unless the dark class is there). */
export function resolveQaapVisualTheme(): QaapVisualTheme {
    return document.body?.classList.contains('qaap-theme-dark') ? 'dark' : 'light';
}

function createSkeleton(): HTMLElement {
    const skeleton = document.createElement('div');
    skeleton.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-skeleton q-skeleton`;
    skeleton.setAttribute('aria-label', nls.localize('qaap/transcript/visualLoading', 'Rendering visual…'));
    skeleton.setAttribute('role', 'status');
    return skeleton;
}

function createFrame(input: QaapAgentVisualRenderInput, theme: QaapVisualTheme, className: string): HTMLIFrameElement {
    const frame = document.createElement('iframe');
    frame.className = className;
    frame.setAttribute('sandbox', QAAP_VISUAL_IFRAME_SANDBOX);
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('loading', 'lazy');
    frame.setAttribute('title', input.title ?? QAAP_AGENT_VISUAL_DEFAULT_TITLE);
    frame.setAttribute('height', String(input.height ?? QAAP_AGENT_VISUAL_MIN_HEIGHT));
    frame.setAttribute('srcdoc', buildQaapVisualSrcdoc(input.html, theme));
    return frame;
}

/**
 * The transcript card of one `html_render` call, from its tool segment: a skeleton while the input streams, the error
 * text when the call failed, otherwise a sandboxed `srcdoc` iframe that sizes itself to its content.
 */
export function createMobileVisualToolCard(segment: Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>): MobileVisualToolCard {
    const input = parseQaapTranscriptVisualInput(segment.args);
    const title = input?.title ?? nls.localize('qaap/transcript/visualDefaultTitle', 'Visual');
    const card = document.createElement('div');
    card.className = MOBILE_VISUAL_TOOL_CARD_CLASS;
    card.setAttribute('data-tool-use-id', segment.toolUseId);

    const header = document.createElement('div');
    header.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-header`;
    const titleEl = document.createElement('span');
    titleEl.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-title`;
    titleEl.textContent = title;
    header.append(titleEl);
    card.append(header);

    const body = document.createElement('div');
    body.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-body`;
    card.append(body);

    let disposed = false;
    let overlay: HTMLElement | undefined;
    let frame: HTMLIFrameElement | undefined;
    let openFull: HTMLButtonElement | undefined;
    const onMessage = (event: MessageEvent): void => {
        // Only this card's own frame counts: a null contentWindow (detached frame) must never match a null source.
        if (!frame?.contentWindow || event.source !== frame.contentWindow) {
            return;
        }
        if (!frame.isConnected) {
            window.removeEventListener('message', onMessage);
            return;
        }
        const report = readQaapVisualHeightMessage(event.data);
        if (!report) {
            return;
        }
        frame.setAttribute('height', String(report.height));
        if (report.clamped && openFull) {
            openFull.hidden = false;
        }
    };
    const closeFull = (): void => {
        overlay?.remove();
        overlay = undefined;
    };
    const dispose = (): void => {
        disposed = true;
        window.removeEventListener('message', onMessage);
        closeFull();
    };

    // The iframe shows once the input parses (it is complete JSON then) and the call has not failed.
    const rendered = !!input && (!segment.finished || !segment.result || isQaapVisualResultOk(segment.result));
    if (input && rendered) {
        const theme = resolveQaapVisualTheme();
        frame = createFrame(input, theme, `${MOBILE_VISUAL_TOOL_CARD_CLASS}-frame`);
        body.append(frame);
        openFull = document.createElement('button');
        openFull.type = 'button';
        openFull.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-open-full`;
        openFull.textContent = nls.localize('qaap/transcript/visualOpenFull', 'Open full');
        openFull.hidden = true;
        openFull.addEventListener('click', () => {
            if (disposed || !input) {
                return;
            }
            closeFull();
            overlay = document.createElement('div');
            overlay.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-overlay`;
            const close = document.createElement('button');
            close.type = 'button';
            close.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-overlay-close`;
            close.textContent = nls.localizeByDefault('Close');
            close.addEventListener('click', closeFull);
            const full = createFrame(input, resolveQaapVisualTheme(), `${MOBILE_VISUAL_TOOL_CARD_CLASS}-overlay-frame`);
            overlay.append(close, full);
            document.body.append(overlay);
        });
        header.append(openFull);
        window.addEventListener('message', onMessage);
    } else if (!input && !segment.finished) {
        body.append(createSkeleton());
    } else {
        const error = document.createElement('div');
        error.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-error`;
        error.textContent = segment.result?.trim()
            || nls.localize('qaap/transcript/visualFailed', 'Could not show the visual.');
        body.append(error);
    }
    return { element: card, dispose };
}
