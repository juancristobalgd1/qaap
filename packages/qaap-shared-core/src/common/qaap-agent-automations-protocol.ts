// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isValidCronExpression, normalizeRoutineTimezone } from './qaap-work-hub-cron';
import type { QaapWorkHubRoutineTrigger } from './qaap-work-hub-routine';

/**
 * Contract of the agent automations (scheduled tasks) tools. An attended chat turn exposes
 * `qaaq_create_scheduled_task` and `qaaq_list_scheduled_tasks` through the per-task Qaap MCP server
 * (`toolset: 'automations'`, token scope `'automations'`), so a user can create scheduled tasks from chat.
 *
 * Security invariants:
 * - Neither `cwd` nor `ownerLogin` comes from tool arguments: the backend derives both from the task's token grant.
 * - Only attended human chat turns (`startedByPerson === true`, never routines, delegated children, or read-only turns)
 *   receive the `automations` toolset and token scope.
 * - `resources/qaap-delegate-mcp.mjs` duplicates the constants below; a drift guard spec pins them.
 */

/** HTTP base path of the token-authenticated agent automations API (called by the MCP shim). */
export const QAAP_AGENT_AUTOMATIONS_API_PATH = '/qaap/api/agent-automations';

export type QaapAgentAutomationsOperation = 'create' | 'list';

/** Route (relative to {@link QAAP_AGENT_AUTOMATIONS_API_PATH}) per operation. All are `POST` with a JSON body. */
export const QAAP_AGENT_AUTOMATIONS_ROUTES: Readonly<Record<QaapAgentAutomationsOperation, string>> = {
    create: '/create',
    list: '/list',
};

/** MCP tool name → operation. The shim lists exactly these tools for the `automations` toolset. */
export const QAAP_AGENT_AUTOMATIONS_TOOLS: Readonly<Record<string, QaapAgentAutomationsOperation>> = {
    'qaaq_create_scheduled_task': 'create',
    'qaaq_list_scheduled_tasks': 'list',
};

export const QAAP_AGENT_AUTOMATIONS_TITLE_MAX_CHARS = 120;
export const QAAP_AGENT_AUTOMATIONS_PROMPT_MAX_CHARS = 20_000;
export const QAAP_AGENT_AUTOMATIONS_MAX_ROUTINES_PER_OWNER = 50;

const SERVER_NAME_PATTERN = /^qaaq_[0-9a-f]{16}$/;

/**
 * The operation of an automations tool of exactly `serverName`, as a harness names it:
 * `mcp__<server>__<tool>`, `mcp_<server>_<tool>`, `<server>_<tool>`, `<server>-<tool>`, or `<server>/<tool>`.
 */
export function qaapAgentAutomationsMcpOperation(toolName: string | undefined, serverName: string | undefined): QaapAgentAutomationsOperation | undefined {
    const name = toolName?.trim() ?? '';
    if (!serverName || !SERVER_NAME_PATTERN.test(serverName)) {
        return undefined;
    }
    for (const prefix of [`mcp__${serverName}__`, `mcp_${serverName}_`, `${serverName}_`, `${serverName}-`, `${serverName}/`]) {
        const tool = name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
        if (tool !== undefined && Object.prototype.hasOwnProperty.call(QAAP_AGENT_AUTOMATIONS_TOOLS, tool)) {
            return QAAP_AGENT_AUTOMATIONS_TOOLS[tool];
        }
    }
    return undefined;
}

/** True when `toolName` is an automations tool of the task's own Qaap MCP server. */
export function isQaapAgentAutomationsToolCall(toolName: string | undefined, serverName: string | undefined): boolean {
    return qaapAgentAutomationsMcpOperation(toolName, serverName) !== undefined;
}

export interface QaapAgentCreateScheduledTaskRequest {
    readonly title: string;
    readonly prompt: string;
    readonly trigger: QaapWorkHubRoutineTrigger;
    readonly cronExpression?: string;
    readonly timezone?: string;
    readonly intervalHours?: number;
    readonly oneShot: boolean;
    readonly enabled: boolean;
    readonly autoApprove: boolean;
}

export type QaapAgentAutomationsParseResult<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: string };

const CREATE_ALLOWED_KEYS: readonly string[] = [
    'title',
    'prompt',
    'trigger',
    'cronExpression',
    'timezone',
    'intervalHours',
    'oneShot',
    'enabled',
    'autoApprove',
];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidIanaTimezone(zone: string): boolean {
    try {
        Intl.DateTimeFormat(undefined, { timeZone: zone });
        return true;
    } catch {
        return false;
    }
}

export function parseQaapAgentCreateScheduledTaskRequest(body: unknown): QaapAgentAutomationsParseResult<QaapAgentCreateScheduledTaskRequest> {
    if (!isRecord(body)) {
        return { ok: false, error: 'Request body must be a JSON object.' };
    }
    const extra = Object.keys(body).find(key => !CREATE_ALLOWED_KEYS.includes(key));
    if (extra) {
        return { ok: false, error: `Unknown argument "${extra}".` };
    }
    if (typeof body.title !== 'string' || !body.title.trim()) {
        return { ok: false, error: '"title" is required and must be a non-empty string.' };
    }
    const title = body.title.trim();
    if (title.length > QAAP_AGENT_AUTOMATIONS_TITLE_MAX_CHARS) {
        return { ok: false, error: `"title" must be at most ${QAAP_AGENT_AUTOMATIONS_TITLE_MAX_CHARS} characters.` };
    }
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
        return { ok: false, error: '"prompt" is required and must be a non-empty string.' };
    }
    const prompt = body.prompt.trim();
    if (prompt.length > QAAP_AGENT_AUTOMATIONS_PROMPT_MAX_CHARS) {
        return { ok: false, error: `"prompt" must be at most ${QAAP_AGENT_AUTOMATIONS_PROMPT_MAX_CHARS} characters.` };
    }

    let trigger: QaapWorkHubRoutineTrigger;
    if (body.trigger !== undefined) {
        if (body.trigger !== 'cron' && body.trigger !== 'interval' && body.trigger !== 'manual') {
            return { ok: false, error: '"trigger" must be "cron", "interval", or "manual".' };
        }
        trigger = body.trigger;
    } else if (body.cronExpression !== undefined) {
        trigger = 'cron';
    } else if (body.intervalHours !== undefined) {
        trigger = 'interval';
    } else {
        return { ok: false, error: 'Provide a "cronExpression" (5-field cron), "intervalHours", or trigger "manual".' };
    }

    let cronExpression: string | undefined;
    let timezone: string | undefined;
    let intervalHours: number | undefined;

    if (trigger === 'cron') {
        if (typeof body.cronExpression !== 'string' || !body.cronExpression.trim()) {
            return { ok: false, error: '"cronExpression" is required for a cron scheduled task.' };
        }
        const trimmedCron = body.cronExpression.trim();
        if (trimmedCron.split(/\s+/).length !== 5 || !isValidCronExpression(trimmedCron)) {
            return { ok: false, error: '"cronExpression" must be a valid 5-field cron expression (e.g. "0 9 * * 1-5").' };
        }
        cronExpression = trimmedCron;
        if (body.timezone !== undefined) {
            if (typeof body.timezone !== 'string' || !body.timezone.trim() || !isValidIanaTimezone(body.timezone.trim())) {
                return { ok: false, error: '"timezone" must be a valid IANA timezone (e.g. "UTC" or "Europe/Madrid").' };
            }
            timezone = normalizeRoutineTimezone(body.timezone);
        } else {
            timezone = 'UTC';
        }
    } else if (trigger === 'interval') {
        if (typeof body.intervalHours !== 'number' || !Number.isInteger(body.intervalHours) || body.intervalHours < 1 || body.intervalHours > 24 * 7) {
            return { ok: false, error: '"intervalHours" must be an integer between 1 and 168.' };
        }
        intervalHours = body.intervalHours;
    }

    if (body.oneShot !== undefined && typeof body.oneShot !== 'boolean') {
        return { ok: false, error: '"oneShot" must be a boolean.' };
    }
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        return { ok: false, error: '"enabled" must be a boolean.' };
    }
    if (body.autoApprove !== undefined && typeof body.autoApprove !== 'boolean') {
        return { ok: false, error: '"autoApprove" must be a boolean.' };
    }

    return {
        ok: true,
        value: {
            title,
            prompt,
            trigger,
            ...(cronExpression !== undefined ? { cronExpression } : {}),
            ...(timezone !== undefined ? { timezone } : {}),
            ...(intervalHours !== undefined ? { intervalHours } : {}),
            oneShot: body.oneShot === true,
            enabled: body.enabled !== false,
            autoApprove: body.autoApprove !== false,
        },
    };
}

export function parseQaapAgentListScheduledTasksRequest(body: unknown): QaapAgentAutomationsParseResult<Record<string, never>> {
    if (body === undefined || body === null) {
        return { ok: true, value: {} };
    }
    if (!isRecord(body)) {
        return { ok: false, error: 'Request body must be a JSON object.' };
    }
    const extra = Object.keys(body)[0];
    if (extra) {
        return { ok: false, error: `Unknown argument "${extra}".` };
    }
    return { ok: true, value: {} };
}
