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

/**
 * The security prefix. It is always emitted at the absolute start of the document, before any agent byte, so the CSP
 * is in force before agent script can run (a `<script>` or comment placed before `<head>` cannot escape it). The
 * parser merges the agent's own html/head tags that follow.
 */
function securityPrefix(theme: QaapVisualTheme): string {
    return [
        '<!doctype html>',
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${QAAP_VISUAL_CSP}">`,
        `<meta name="color-scheme" content="${theme}">`,
        `<script>${QAAP_VISUAL_HEIGHT_SCRIPT}</script>`,
    ].join('');
}

/**
 * The srcdoc document: the security prefix followed by the agent's HTML verbatim. The agent HTML is never searched or
 * spliced, so no agent content can precede the CSP. Never throws.
 */
export function buildQaapVisualSrcdoc(html: string, theme: QaapVisualTheme): string {
    return `${securityPrefix(theme)}${html}`;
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

/** A tool result unwrapped for the visual card: its text, and the error flag when the result carries one. */
export interface QaapVisualToolResult {
    readonly text: string;
    /** `true` for an MCP `isError` / failed status, `false` for an explicit success flag, `undefined` when the result has none. */
    readonly failed?: boolean;
}

function isVisualResultRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The text parts of an MCP content array, one per line. */
function visualContentPartsText(parts: readonly unknown[]): string {
    return parts
        .map(part => isVisualResultRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text.trim() : '')
        .filter(text => text !== '')
        .join('\n');
}

function unwrapVisualToolResult(value: unknown, raw: string, depth: number): QaapVisualToolResult {
    if (typeof value === 'string') {
        // A JSON string of a result (or of an MCP content array) is unwrapped once more; deeper nesting is plain text.
        const inner = value.trim();
        if (depth < 2 && (inner.startsWith('[') || inner.startsWith('{'))) {
            try {
                return unwrapVisualToolResult(JSON.parse(inner) as unknown, inner, depth + 1);
            } catch {
                return { text: inner };
            }
        }
        return { text: inner };
    }
    if (Array.isArray(value)) {
        return { text: visualContentPartsText(value) };
    }
    if (isVisualResultRecord(value)) {
        const failed = value.isError === true || value.is_error === true || value.status === 'failed' || value.status === 'error'
            ? true
            : value.isError === false || value.is_error === false ? false : undefined;
        if (Array.isArray(value.content)) {
            return { text: visualContentPartsText(value.content), failed };
        }
        if (typeof value.text === 'string') {
            return { text: value.text.trim(), failed };
        }
        return { text: raw, failed };
    }
    return { text: raw };
}

/**
 * Unwraps a tool result the way the visual card reads it: plain text, a JSON string, an MCP content array
 * (`[{"type":"text","text":…}]`) or an MCP result object (`{"content":[…],"isError":true}`). Never throws.
 */
export function readQaapVisualToolResult(result: string | undefined): QaapVisualToolResult {
    const raw = result?.trim() ?? '';
    if (!raw.startsWith('[') && !raw.startsWith('{') && !raw.startsWith('"')) {
        return { text: raw };
    }
    try {
        return unwrapVisualToolResult(JSON.parse(raw) as unknown, raw, 0);
    } catch {
        return { text: raw };
    }
}

/**
 * Whether an `html_render` result is a success. An error flag of the result decides when it has one (MCP `isError`,
 * a failed status); without one, only a `Rendered "` confirmation is a success, whatever the result's shape.
 */
export function isQaapVisualResultOk(result: string | undefined): boolean {
    const { text, failed } = readQaapVisualToolResult(result);
    if (failed !== undefined) {
        return !failed;
    }
    return /^Rendered "/.test(text);
}
