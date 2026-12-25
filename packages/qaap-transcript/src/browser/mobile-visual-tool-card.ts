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
    readQaapVisualToolResult,
    type QaapVisualTheme,
} from '../common/qaap-visual-srcdoc';

export const MOBILE_VISUAL_TOOL_CARD_CLASS = 'theia-mobile-visual-card';

/** A rendered `html_render` card: its element, and `dispose` to stop height reports and close any open full view. */
export interface MobileVisualToolCard {
    readonly element: HTMLElement;
    dispose(): void;
}

type VisualHeightReceiver = (height: number, clamped: boolean) => void;

/**
 * The card frames that take height reports. ONE delegated `message` listener serves all of them, so re-rendering rows
 * never piles up listeners. Frames that have left the DOM are pruned on each message (and on the count).
 */
const liveVisualFrames = new Map<HTMLIFrameElement, VisualHeightReceiver>();
let visualMessageListenerWindow: Window | undefined;

function pruneDetachedVisualFrames(): void {
    for (const frame of [...liveVisualFrames.keys()]) {
        if (!frame.isConnected) {
            liveVisualFrames.delete(frame);
        }
    }
}

function handleVisualHeightMessage(event: MessageEvent): void {
    pruneDetachedVisualFrames();
    for (const [frame, receive] of liveVisualFrames) {
        // Only the frame whose window sent the message counts: a null contentWindow never matches a null source.
        if (!frame.contentWindow || event.source !== frame.contentWindow) {
            continue;
        }
        const report = readQaapVisualHeightMessage(event.data);
        if (report) {
            receive(report.height, report.clamped);
        }
        return;
    }
}

function registerVisualFrame(frame: HTMLIFrameElement, receive: VisualHeightReceiver): void {
    // Not pruned here: a card is built before its row is attached, so a fresh frame may not be connected yet.
    if (visualMessageListenerWindow !== window) {
        window.addEventListener('message', handleVisualHeightMessage);
        visualMessageListenerWindow = window;
    }
    liveVisualFrames.set(frame, receive);
}

/** The number of card frames currently tracked for height reports (for tests and leak checks). */
export function trackedQaapVisualFrameCount(): number {
    pruneDetachedVisualFrames();
    return liveVisualFrames.size;
}

/** The message shown in place of a visual that navigated away. */
function createNavigationStoppedLine(): HTMLElement {
    const stopped = document.createElement('div');
    stopped.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-error`;
    stopped.textContent = nls.localize('qaap/transcript/visualNavigationStopped', 'This visual tried to open another page and was stopped.');
    return stopped;
}

/**
 * The first `load` of a srcdoc frame is the document itself. A second one means the frame navigated away (`location=`,
 * a meta refresh or a link). The residual risk: a script can still navigate the frame; the card stops it here, on the
 * second load, by removing the frame.
 */
function stopFrameOnNavigation(frame: HTMLIFrameElement): void {
    let loads = 0;
    frame.addEventListener('load', () => {
        loads += 1;
        if (loads > 1) {
            liveVisualFrames.delete(frame);
            frame.replaceWith(createNavigationStoppedLine());
        }
    });
}

function createSkeleton(): HTMLElement {
    const skeleton = document.createElement('div');
    skeleton.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-skeleton q-skeleton`;
    skeleton.setAttribute('aria-label', nls.localize('qaap/transcript/visualLoading', 'Rendering visual…'));
    skeleton.setAttribute('role', 'status');
    return skeleton;
}

/** The app's current theme, from the body class Qaap's theme sets (light unless the dark class is there). */
export function resolveQaapVisualTheme(): QaapVisualTheme {
    return document.body?.classList.contains('qaap-theme-dark') ? 'dark' : 'light';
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

/** The tool segments of a turn that are `html_render` calls, in order (each one gets its own card). */
export function findQaapVisualToolSegments(
    segments: readonly QaapAgentMessageSegmentDTO[],
): Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>[] {
    return segments.filter((segment): segment is Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }> =>
        segment.type === 'tool' && isQaapTranscriptVisualToolName(segment.name));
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
    const closeFull = (): void => {
        overlay?.remove();
        overlay = undefined;
    };
    const dispose = (): void => {
        disposed = true;
        if (frame) {
            liveVisualFrames.delete(frame);
        }
        closeFull();
    };

    // The iframe shows once the input parses (it is complete JSON then) and the call has not failed.
    const rendered = !!input && (!segment.finished || !segment.result || isQaapVisualResultOk(segment.result));
    if (input && rendered) {
        const theme = resolveQaapVisualTheme();
        const cardFrame = createFrame(input, theme, `${MOBILE_VISUAL_TOOL_CARD_CLASS}-frame`);
        frame = cardFrame;
        body.append(cardFrame);
        stopFrameOnNavigation(cardFrame);
        openFull = document.createElement('button');
        openFull.type = 'button';
        openFull.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-open-full`;
        openFull.textContent = nls.localize('qaap/transcript/visualOpenFull', 'Open full');
        openFull.hidden = true;
        openFull.addEventListener('click', () => {
            if (disposed) {
                return;
            }
            closeFull();
            overlay = document.createElement('div');
            overlay.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-overlay`;
            // The overlay owns its lifecycle: it closes on its close button or Escape, and on nothing else.
            const close = document.createElement('button');
            close.type = 'button';
            close.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-overlay-close`;
            close.textContent = nls.localizeByDefault('Close');
            close.addEventListener('click', closeFull);
            const full = createFrame(input, resolveQaapVisualTheme(), `${MOBILE_VISUAL_TOOL_CARD_CLASS}-overlay-frame`);
            stopFrameOnNavigation(full);
            overlay.addEventListener('keydown', (event: KeyboardEvent) => {
                if (event.key === 'Escape') {
                    closeFull();
                }
            });
            overlay.append(close, full);
            document.body.append(overlay);
            close.focus();
        });
        header.append(openFull);
        registerVisualFrame(cardFrame, (height: number, clamped: boolean): void => {
            cardFrame.setAttribute('height', String(height));
            if (clamped && openFull) {
                openFull.hidden = false;
            }
        });
    } else if (!input && !segment.finished) {
        body.append(createSkeleton());
    } else {
        const error = document.createElement('div');
        error.className = `${MOBILE_VISUAL_TOOL_CARD_CLASS}-error`;
        error.textContent = readQaapVisualToolResult(segment.result).text
            || nls.localize('qaap/transcript/visualFailed', 'Could not show the visual.');
        body.append(error);
    }
    return { element: card, dispose };
}
