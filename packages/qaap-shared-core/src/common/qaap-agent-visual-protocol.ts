// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Contract of the `html_render` tool: an agent shows a visual (chart, table, diagram, small interactive widget) inline in
 * the chat transcript. The MCP shim (`resources/qaap-delegate-mcp.mjs`) validates the arguments and answers with a short
 * text; it makes no backend round-trip, so the HTML never leaves the transcript. The transcript renders it in a sandboxed
 * `srcdoc` iframe (`qaap-transcript`, `qaap-visual-srcdoc.ts`).
 *
 * Security invariants:
 * - The shim has no network and no file access: the tool only carries HTML from the model to the transcript.
 * - Residual risk: the iframe is sandboxed (scripts only) and its CSP blocks network requests, but a script can still
 *   navigate the frame. The card stops it on the second `load` (the first is the srcdoc itself) by removing the frame.
 * - Granted only with the `visual` toolset (token scope `visual`) on turns that already get the Qaap MCP shim.
 * - `resources/qaap-delegate-mcp.mjs` duplicates the constants below; a drift guard spec pins them.
 */

/** Toolset name of the visual tools (`QAAP_AGENT_MCP_TOOLSETS`). Its token scope is `visual`. */
export const QAAP_AGENT_VISUAL_TOOLSET = 'visual';

/** The one tool of the toolset, as the shim lists it. */
export const QAAP_AGENT_VISUAL_TOOL_NAME = 'html_render';

/** Switch: `QAAP_AGENT_VISUAL_TOOLS=0` takes the tool away from every turn. Any other value (or none) keeps it on. */
export const QAAP_AGENT_VISUAL_TOOLS_ENV = 'QAAP_AGENT_VISUAL_TOOLS';

/** Largest `html` the tool accepts, in bytes (UTF-8). */
export const QAAP_AGENT_VISUAL_MAX_HTML_BYTES = 256 * 1024;

/** Longest `title` the tool accepts, in characters. */
export const QAAP_AGENT_VISUAL_MAX_TITLE_LENGTH = 80;

/** Bounds of the initial iframe height in CSS pixels; the transcript clamps the live height to the same range. */
export const QAAP_AGENT_VISUAL_MIN_HEIGHT = 120;
export const QAAP_AGENT_VISUAL_MAX_HEIGHT = 1200;

/** Title shown when the agent gives none. */
export const QAAP_AGENT_VISUAL_DEFAULT_TITLE = 'Visual';

/** The arguments of `html_render` after validation. */
export interface QaapAgentVisualRenderInput {
    readonly html: string;
    readonly title?: string;
    readonly height?: number;
}

/** Outcome of {@link parseQaapAgentVisualRenderInput}: the input, or the message the shim returns as a tool error. */
export type QaapAgentVisualRenderParseResult =
    | { readonly ok: true; readonly input: QaapAgentVisualRenderInput }
    | { readonly ok: false; readonly error: string };

/** Switch for the visual tools: on unless `QAAP_AGENT_VISUAL_TOOLS` is `0`. */
export function isQaapAgentVisualToolsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
    return env[QAAP_AGENT_VISUAL_TOOLS_ENV]?.trim() !== '0';
}

const SERVER_NAME_PATTERN = /^qaaq_[0-9a-f]{16}$/;

/**
 * True when `toolName` is `html_render` of exactly `serverName`, as a harness names it: `mcp__<server>__<tool>`,
 * `mcp_<server>_<tool>`, `<server>_<tool>`, `<server>-<tool>` or `<server>/<tool>`. Authorization uses the task's exact server name.
 */
export function isQaapAgentVisualToolCall(toolName: string | undefined, serverName: string | undefined): boolean {
    const name = toolName?.trim() ?? '';
    if (!serverName || !SERVER_NAME_PATTERN.test(serverName)) {
        return false;
    }
    return [`mcp__${serverName}__`, `mcp_${serverName}_`, `${serverName}_`, `${serverName}-`, `${serverName}/`]
        .some(prefix => name === `${prefix}${QAAP_AGENT_VISUAL_TOOL_NAME}`);
}

/**
 * Recognizes a visual tool name as persisted in a transcript (the per-turn server name is not kept with it). Display
 * helper only: never use it for authorization (use {@link isQaapAgentVisualToolCall} with the task's exact server name).
 */
export function isQaapTranscriptVisualToolName(toolName: string | undefined): boolean {
    return /^(?:mcp__qaaq_[0-9a-f]{16}__|mcp_qaaq_[0-9a-f]{16}_|qaaq_[0-9a-f]{16}[_/-])?html_render$/.test(toolName?.trim() ?? '');
}

/** Clamps an iframe height to the visual bounds; non-numbers and NaN fall back to the minimum. */
export function clampQaapAgentVisualHeight(height: unknown): number {
    if (typeof height !== 'number' || !Number.isFinite(height)) {
        return QAAP_AGENT_VISUAL_MIN_HEIGHT;
    }
    return Math.min(QAAP_AGENT_VISUAL_MAX_HEIGHT, Math.max(QAAP_AGENT_VISUAL_MIN_HEIGHT, Math.round(height)));
}

/**
 * Validates `html_render` arguments the way the shim does: `html` required, non-empty and at most
 * {@link QAAP_AGENT_VISUAL_MAX_HTML_BYTES}; `title` a string of at most {@link QAAP_AGENT_VISUAL_MAX_TITLE_LENGTH}
 * characters; `height` a finite number in the visual bounds. Unknown keys are ignored.
 */
export function parseQaapAgentVisualRenderInput(args: unknown): QaapAgentVisualRenderParseResult {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return { ok: false, error: 'html_render needs an object with an "html" string.' };
    }
    const record = args as Record<string, unknown>;
    if (typeof record.html !== 'string' || record.html.trim() === '') {
        return { ok: false, error: 'html_render needs a non-empty "html" string (a full HTML document or a fragment).' };
    }
    const bytes = Buffer.byteLength(record.html, 'utf8');
    if (bytes > QAAP_AGENT_VISUAL_MAX_HTML_BYTES) {
        return { ok: false, error: `html_render "html" is ${Math.ceil(bytes / 1024)} KiB; the limit is ${QAAP_AGENT_VISUAL_MAX_HTML_BYTES / 1024} KiB. Make the visual smaller.` };
    }
    if (record.title !== undefined && (typeof record.title !== 'string' || record.title.length > QAAP_AGENT_VISUAL_MAX_TITLE_LENGTH)) {
        return { ok: false, error: `html_render "title" must be a string of at most ${QAAP_AGENT_VISUAL_MAX_TITLE_LENGTH} characters.` };
    }
    if (record.height !== undefined && (typeof record.height !== 'number' || !Number.isFinite(record.height)
        || record.height < QAAP_AGENT_VISUAL_MIN_HEIGHT || record.height > QAAP_AGENT_VISUAL_MAX_HEIGHT)) {
        return { ok: false, error: `html_render "height" must be a number from ${QAAP_AGENT_VISUAL_MIN_HEIGHT} to ${QAAP_AGENT_VISUAL_MAX_HEIGHT}.` };
    }
    return {
        ok: true,
        input: {
            html: record.html,
            ...(typeof record.title === 'string' && record.title.trim() ? { title: record.title.trim() } : {}),
            ...(typeof record.height === 'number' ? { height: record.height } : {}),
        },
    };
}
