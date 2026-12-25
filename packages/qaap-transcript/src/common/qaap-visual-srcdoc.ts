// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    clampQaapAgentVisualHeight,
    parseQaapAgentVisualRenderInput,
    QAAP_AGENT_VISUAL_MAX_HEIGHT,
    type QaapAgentVisualRenderInput,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-visual-protocol';

/*
 * The sandboxed document of an `html_render` card (pure string work, so it is unit-tested without a DOM). The iframe
 * gets `sandbox="allow-scripts"` only: no same-origin, so the page cannot read Qaap's storage, cookies or DOM. The CSP
 * meta below is the second wall: no network except the pinned CDN script hosts and Google Fonts CSS.
 */

/** The `type` of the message the in-frame script posts with the page height. */
export const QAAP_VISUAL_HEIGHT_MESSAGE = 'qaap-visual-height';

/** The iframe sandbox: scripts only. Never add allow-same-origin, allow-top-navigation, allow-popups or allow-forms. */
export const QAAP_VISUAL_IFRAME_SANDBOX = 'allow-scripts';

/** The Content-Security-Policy of the document (set as a meta tag, first in the head). */
export const QAAP_VISUAL_CSP = [
    'default-src \'none\'',
    'script-src \'unsafe-inline\' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com',
    'style-src \'unsafe-inline\' https://fonts.googleapis.com',
    'font-src https://fonts.gstatic.com',
    'img-src data: blob:',
    'connect-src \'none\'',
    'form-action \'none\'',
    'base-uri \'none\'',
].join('; ');

/** Reports the page height to the parent on load and whenever the page resizes. The parent checks the source window. */
const QAAP_VISUAL_HEIGHT_SCRIPT = [
    '(function () {',
    '  function report() {',
    '    var root = document.documentElement;',
    '    var body = document.body;',
    '    var height = Math.max(root ? root.scrollHeight : 0, body ? body.scrollHeight : 0);',
    `    parent.postMessage({ type: '${QAAP_VISUAL_HEIGHT_MESSAGE}', height: height }, '*');`,
    '  }',
    '  window.addEventListener(\'load\', report);',
    '  if (typeof ResizeObserver === \'function\') { new ResizeObserver(report).observe(document.documentElement); }',
    '  report();',
    '})();',
].join('\n');

export type QaapVisualTheme = 'light' | 'dark';

/** The tool-call input of a visual, or undefined while the input is still streaming (incomplete JSON) or invalid. */
export function parseQaapTranscriptVisualInput(argsJson: string | undefined): QaapAgentVisualRenderInput | undefined {
    const text = argsJson?.trim() ?? '';
    if (!text) {
        return undefined;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return undefined;
    }
    const checked = parseQaapAgentVisualRenderInput(parsed);
    return checked.ok ? checked.input : undefined;
}

/** The head elements that go in front of the agent's own head content. */
function securityHead(theme: QaapVisualTheme): string {
    return [
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${QAAP_VISUAL_CSP}">`,
        `<meta name="color-scheme" content="${theme}">`,
        `<script>${QAAP_VISUAL_HEIGHT_SCRIPT}</script>`,
    ].join('');
}

/**
 * The srcdoc document: the agent's HTML with the CSP, the color scheme and the height reporter put first in its head.
 * A fragment (no html/head element) is wrapped in a complete document. Never throws.
 */
export function buildQaapVisualSrcdoc(html: string, theme: QaapVisualTheme): string {
    const head = securityHead(theme);
    const headOpen = /<head\b[^>]*>/i.exec(html);
    if (headOpen) {
        const at = headOpen.index + headOpen[0].length;
        return `${html.slice(0, at)}${head}${html.slice(at)}`;
    }
    const htmlOpen = /<html\b[^>]*>/i.exec(html);
    if (htmlOpen) {
        const at = htmlOpen.index + htmlOpen[0].length;
        return `${html.slice(0, at)}<head>${head}</head>${html.slice(at)}`;
    }
    return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

/** The height a message reports, clamped to the visual bounds; undefined when the message is not a height report. */
export function readQaapVisualHeightMessage(data: unknown): { readonly height: number; readonly clamped: boolean } | undefined {
    if (!data || typeof data !== 'object' || (data as { type?: unknown }).type !== QAAP_VISUAL_HEIGHT_MESSAGE) {
        return undefined;
    }
    const raw = (data as { height?: unknown }).height;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return undefined;
    }
    return { height: clampQaapAgentVisualHeight(raw), clamped: raw > QAAP_AGENT_VISUAL_MAX_HEIGHT };
}

/** The result text of a successful `html_render` call starts with `Rendered "`; anything else is shown as an error. */
export function isQaapVisualResultOk(result: string | undefined): boolean {
    return /^Rendered "/.test(result?.trim() ?? '');
}
