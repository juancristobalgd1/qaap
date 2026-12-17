// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/*
 * On-demand Qaap agent tools (`QAAP_AGENT_TOOLS_ON_DEMAND`): the per-task MCP shim (`qaap-delegate-mcp.mjs`) lists only
 * the turn's "hot" toolsets with full schemas. Every other toolset the turn was GRANTED (same token scopes as before)
 * stays reachable through two small tools of the same server:
 * - `qaaq_tools` ({@link QAAP_AGENT_MCP_CATALOG_TOOL}): `list` / `describe <toolset>` returns schemas and rules as text;
 * - `qaaq_call` ({@link QAAP_AGENT_MCP_DISPATCH_TOOL}): `{ tool, arguments }` runs one of those tools.
 * The tools array never changes during a turn, so no `tools/list_changed` is needed and the prompt-cache prefix holds.
 *
 * Authorization never relies on these helpers' display variants. The gate resolves a dispatched call to the inner tool
 * of the task's EXACT server ({@link resolveQaapAgentMcpDispatchedToolName}) and applies that tool's own rule, so a
 * dispatched call is allowed exactly when the direct call would be.
 */

/** The catalog tool of the per-task server (keep in step with `CATALOG_TOOL_NAME` in `qaap-delegate-mcp.mjs`). */
export const QAAP_AGENT_MCP_CATALOG_TOOL = 'qaaq_tools';
/** The dispatcher tool of the per-task server (keep in step with `DISPATCH_TOOL_NAME` in `qaap-delegate-mcp.mjs`). */
export const QAAP_AGENT_MCP_DISPATCH_TOOL = 'qaaq_call';
/**
 * Shim env: comma-separated toolsets listed with full schemas. Absent: every toolset of `QAAP_AGENT_MCP_TOOLSETS` is
 * listed and there is no catalog (the shim's behaviour before on-demand tools). Present (even empty): the rest of the
 * granted toolsets are reachable only through the catalog. Not a secret.
 */
export const QAAP_AGENT_MCP_HOT_TOOLSETS_ENV = 'QAAP_AGENT_MCP_HOT_TOOLSETS';

/** A tool name the dispatcher may carry: a plain identifier, never one of the catalog tools themselves. */
const DISPATCHED_TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SERVER_NAME_PATTERN = /^qaaq_[0-9a-f]{16}$/;

/** Every spelling a harness gives `<server>`'s tool (same list as `qaapAgentPreviewMcpOperation`). */
function serverPrefixes(serverName: string): readonly string[] {
    return [`mcp__${serverName}__`, `mcp_${serverName}_`, `${serverName}_`, `${serverName}-`, `${serverName}/`];
}

/** The harness prefix of `toolName` when it is exactly `tool` of `serverName`, else undefined. */
function matchServerTool(toolName: string | undefined, serverName: string | undefined, tool: string): string | undefined {
    const name = toolName?.trim() ?? '';
    if (!serverName || !SERVER_NAME_PATTERN.test(serverName)) {
        return undefined;
    }
    return serverPrefixes(serverName).find(prefix => name === `${prefix}${tool}`);
}

/** True when `toolName` is the catalog tool (`qaaq_tools`) of exactly `serverName`. It only returns static schemas. */
export function isQaapAgentMcpCatalogToolCall(toolName: string | undefined, serverName: string | undefined): boolean {
    return matchServerTool(toolName, serverName, QAAP_AGENT_MCP_CATALOG_TOOL) !== undefined;
}

/** The `tool` a dispatcher input names, when it is a well-formed name other than the catalog tools; else undefined. */
export function qaapAgentMcpDispatchedTool(input: unknown): string | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return undefined;
    }
    const tool = (input as Record<string, unknown>).tool;
    if (typeof tool !== 'string' || !DISPATCHED_TOOL_NAME_PATTERN.test(tool)
        || tool === QAAP_AGENT_MCP_CATALOG_TOOL || tool === QAAP_AGENT_MCP_DISPATCH_TOOL) {
        return undefined;
    }
    return tool;
}

/**
 * For policy decisions: a `qaaq_call` of exactly `serverName` resolved to the tool it runs, spelled as the harness
 * would spell a direct call (`mcp__<server>__preview_start` for `mcp__<server>__qaaq_call {tool:"preview_start"}`).
 * Undefined for anything else, including a dispatcher call with a malformed `tool`: the caller then judges the raw
 * name, which no Qaap rule auto-allows.
 */
export function resolveQaapAgentMcpDispatchedToolName(toolName: string | undefined, input: unknown, serverName: string | undefined): string | undefined {
    const prefix = matchServerTool(toolName, serverName, QAAP_AGENT_MCP_DISPATCH_TOOL);
    if (prefix === undefined) {
        return undefined;
    }
    const tool = qaapAgentMcpDispatchedTool(input);
    return tool ? `${prefix}${tool}` : undefined;
}

/** A dispatcher name as persisted in a transcript (no server name kept): `<prefix>qaaq_call` or bare `qaaq_call`. */
const TRANSCRIPT_DISPATCH_PATTERN = /^((?:mcp__qaaq_[0-9a-f]{16}__|mcp_qaaq_[0-9a-f]{16}_|qaaq_[0-9a-f]{16}[_/-])?)qaaq_call$/;

/**
 * Display only (NEVER for authorization): a `qaaq_call` tool call as the tool it ran, so the transcript shows
 * `preview_start` with its own arguments (and its card) instead of the dispatcher. `args` is the JSON the harness
 * logged; while it is still streaming (not parseable yet) the call is left as it is. Undefined when not a dispatcher call.
 */
export function unwrapQaapTranscriptDispatchCall(name: string | undefined, args: string | undefined): { readonly name: string; readonly args: string } | undefined {
    const match = (name?.trim() ?? '').match(TRANSCRIPT_DISPATCH_PATTERN);
    if (!match || !args?.trim()) {
        return undefined;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(args);
    } catch {
        return undefined;
    }
    const tool = qaapAgentMcpDispatchedTool(parsed);
    if (!tool) {
        return undefined;
    }
    const inner = (parsed as Record<string, unknown>).arguments;
    const innerArgs = inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : {};
    return { name: `${match[1]}${tool}`, args: JSON.stringify(innerArgs) };
}

/**
 * Display only: `record` (a transcript tool segment or trace tool call) with a `qaaq_call` shown as the tool it ran.
 * Returns `record` itself when it is not a complete dispatcher call, so callers can cheaply detect "unchanged".
 */
export function unwrapQaapDispatchedToolRecord<T extends { readonly name: string; readonly args?: string }>(record: T): T {
    if (!record.name.endsWith(QAAP_AGENT_MCP_DISPATCH_TOOL)) {
        return record;
    }
    const unwrapped = unwrapQaapTranscriptDispatchCall(record.name, record.args);
    return unwrapped ? { ...record, name: unwrapped.name, args: unwrapped.args } : record;
}
