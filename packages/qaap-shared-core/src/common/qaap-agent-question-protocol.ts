// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Contract of the `ask_user_question` MCP tool (toolset `question`, token scope `question`): lets any MCP-capable
 * harness (Codex, OpenCode, Copilot, Grok, Antigravity, Gemini, Pi) ask interactive multiple-choice questions
 * mid-turn through Qaap's per-task MCP server (`resources/qaap-delegate-mcp.mjs`).
 *
 * The backend parks the question in `QaapToolGateAskBroker` as a pending `AskUserQuestion` card so Work Hub (desktop
 * and mobile), push notifications and remote live sync render and answer it through the exact same UI and validation
 * path as Claude Code's native stdio `AskUserQuestion`.
 *
 * Security invariants:
 * - Granted only to attended top-level human turns (`startedByPerson === true && delegationRole !== 'child'`), never
 *   to unattended cron/PR/issue runs, one-shot evaluators or delegated child subagents.
 * - Authenticated with a per-task delegation token holding the `question` scope; task and owner come only from the
 *   token, never from the request body.
 * - `resources/qaap-delegate-mcp.mjs` duplicates the constants below; a drift guard spec pins them.
 */

/** Toolset name of the interactive question tool (`QAAP_AGENT_MCP_TOOLSETS`). Its token scope is `question`. */
export const QAAP_AGENT_QUESTION_TOOLSET = 'question';

/** MCP tool name exposed by `resources/qaap-delegate-mcp.mjs` (recognized by transcript `isAskUserQuestionToolName`). */
export const QAAP_AGENT_QUESTION_MCP_TOOL_NAME = 'ask_user_question';

/** Switch: `QAAP_AGENT_QUESTION_TOOLS=0` disables the MCP question tool. Any other value (or none) keeps it on. */
export const QAAP_AGENT_QUESTION_TOOLS_ENV = 'QAAP_AGENT_QUESTION_TOOLS';

/** HTTP base path of the agent question API. Same per-task delegation token header as the other MCP routes. */
export const QAAP_AGENT_QUESTION_API_PATH = '/qaap/api/agent-question';

/** Routes under {@link QAAP_AGENT_QUESTION_API_PATH}. */
export const QAAP_AGENT_QUESTION_ROUTES = {
    ask: '/ask',
} as const;

/** Request body size limit for {@link QAAP_AGENT_QUESTION_API_PATH}. */
export const QAAP_AGENT_QUESTION_BODY_LIMIT = '32kb';

/** Maximum time the backend waits for a human answer (15 minutes, matching `QAAP_AGENT_QUESTION_TTL_MS`). */
export const QAAP_AGENT_QUESTION_TTL_SEC = 15 * 60;

/** Switch for the MCP interactive question tool: on unless `QAAP_AGENT_QUESTION_TOOLS` is `0`. */
export function isQaapAgentQuestionToolsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
    return env[QAAP_AGENT_QUESTION_TOOLS_ENV]?.trim() !== '0';
}

const SERVER_NAME_PATTERN = /^qaaq_[0-9a-f]{16}$/;

/**
 * True when `toolName` is `ask_user_question` of exactly `serverName`, as a harness names it:
 * `mcp__<server>__<tool>`, `mcp_<server>_<tool>`, `<server>_<tool>`, `<server>-<tool>` or `<server>/<tool>`.
 * Authorization always uses the task's exact server name.
 */
export function isQaapAgentQuestionToolCall(toolName: string | undefined, serverName: string | undefined): boolean {
    const name = toolName?.trim() ?? '';
    if (!serverName || !SERVER_NAME_PATTERN.test(serverName)) {
        return false;
    }
    return [`mcp__${serverName}__`, `mcp_${serverName}_`, `${serverName}_`, `${serverName}-`, `${serverName}/`]
        .some(prefix => name === `${prefix}${QAAP_AGENT_QUESTION_MCP_TOOL_NAME}`);
}
