// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentMcpToolset } from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';

/*
 * On-demand Qaap agent tools (doc/qaap-agent-on-demand-tools.md). A turn keeps every toolset it is GRANTED today (token
 * scopes, `wants*` checks in the runner: unchanged). This plan only decides which granted toolsets are "hot" (listed
 * with full schemas, full prompt guidance) and which are "cold" (reachable on demand through the shim's `qaaq_tools` /
 * `qaaq_call`, or the harness's own tool search, with a one-line stub in the prompt). Hot means "this turn plausibly
 * needs it"; when in doubt a toolset is hot, so a miss costs one extra tool call, never a missing capability.
 */

/** Umbrella switch (default off: every granted toolset is listed and every guidance block is sent, as before). */
export const QAAP_AGENT_TOOLS_ON_DEMAND_ENV = 'QAAP_AGENT_TOOLS_ON_DEMAND';

/** True when on-demand tools are on (`1` / `true`). */
export function isQaapAgentToolsOnDemandEnabled(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
    const value = env[QAAP_AGENT_TOOLS_ON_DEMAND_ENV]?.trim().toLowerCase();
    return value === '1' || value === 'true';
}

/** A group of MCP toolsets that is hot or cold together (`preview`, `preview-dive` and `preview-server` are `preview`). */
export type QaapAgentToolCategory = 'preview' | 'office' | 'terminal' | 'automations' | 'delegate' | 'user' | 'secret' | 'device' | 'threads' | 'visual';

/** The category of a granted toolset. */
export function qaapAgentToolCategoryOf(toolset: QaapAgentMcpToolset): QaapAgentToolCategory {
    return toolset === 'preview' || toolset === 'preview-dive' || toolset === 'preview-server' ? 'preview' : toolset;
}

/** How cold toolsets are reached: the shim's catalog (every MCP harness) or the harness's own deferred tool search. */
export type QaapAgentColdToolAccess = 'catalog' | 'tool-search';

/** Which full MCP guidance block the turn's prompt carries (so the system-prompt guidance does not repeat it). */
export type QaapAgentPromptPreviewBlock = 'flow' | 'browser' | 'server';

/** Stored on the task when the command is built, read again when the harness is spawned (one decision per turn). */
export interface QaapAgentToolPlan {
    /** Categories listed with full schemas and full guidance. Granted toolsets of any other category are cold. */
    readonly hot: readonly QaapAgentToolCategory[];
    readonly access: QaapAgentColdToolAccess;
    /** The full MCP `[QAAP preview tools]` block in the prompt (its variant), when it is there. */
    readonly promptPreviewBlock?: QaapAgentPromptPreviewBlock;
    /** The full MCP `[QAAP terminal tools]` block is in the prompt. */
    readonly promptTerminalBlock?: boolean;
}

/** What the runner knows at turn start. Every field is optional; a missing signal never makes a toolset cold by itself. */
export interface QaapAgentToolSignals {
    /** The latest clean user request. */
    readonly userQuery?: string;
    /** A preview was started for this conversation or workspace (a port claim exists). */
    readonly previewActive?: boolean;
    /** The workspace has something a preview could run (dev/start script, index.html, `.qaap/preview.json`, ...). */
    readonly previewEntryPoint?: boolean;
    /** The user has live integrated terminals for this workspace. */
    readonly terminalsOpen?: boolean;
    /** True when any simulator or emulator is currently open in Qaaq's Device panel or a session. */
    readonly deviceActive?: boolean;
    /** An office document is part of this turn (an attachment, or a document plugin selected for the conversation). */
    readonly officeDocument?: boolean;
    /** This conversation already delegated to a child agent. */
    readonly delegatedBefore?: boolean;
    /** This conversation opened threads, so the user may be talking about one of them. */
    readonly threadsOpened?: boolean;
    /** The harness defers MCP tool schemas itself (Claude Code Tool Search). */
    readonly nativeToolSearch?: boolean;
}

const SCHEDULE_INTENT = new RegExp([
    '\\bschedul', '\\bcron\\b', '\\bevery\\s+(?:day|morning|evening|night|week|weekday|month|hour|\\d+\\s*(?:minutes?|hours?|days?))',
    '\\b(?:daily|weekly|hourly|monthly|nightly)\\b', '\\brecurr', '\\bremind(?:er)?\\b', '\\bautomations?\\b',
    '\\bprogram(?:a|ar|ad[ao]s?|ala|alo)\\b', '\\bcada\\s+(?:d[ií]a|ma[ñn]ana|tarde|noche|semana|mes|hora|lunes|martes|mi[ée]rcoles|jueves|viernes|s[áa]bado|domingo|\\d+)',
    '\\bdiari[ao]s?\\b', '\\bsemanal(?:es|mente)?\\b', '\\brecordatorio', '\\btareas?\\s+programadas?', '\\bautomatiza', '\\bperi[óo]dic',
].join('|'), 'i');

const DELEGATE_INTENT = new RegExp([
    '\\bdelegat', '\\bsub-?agents?\\b', '\\bchild\\s+agents?\\b', '\\bin\\s+parallel\\b', '\\bparallel\\s+(?:agents?|workers?|tasks?)\\b',
    '\\bdeleg[aá]', '\\bsubagentes?\\b', '\\ben\\s+paralelo\\b', '\\bagentes?\\s+hij',
].join('|'), 'i');

/** Work in its own thread or in another project, or a question about one: the threads tools are listed in full on those turns. */
const THREADS_INTENT = new RegExp([
    '\\bthreads?\\b', '\\b(?:another|other|separate|new)\\s+(?:project|repo(?:sitory)?|chat|conversation)s?\\b', '\\bmeanwhile\\b', '\\bin\\s+parallel\\b',
    '\\bhilos?\\b', '\\b(?:otr[oa]s?|nuev[oa]s?)\\s+(?:proyecto|repo(?:sitorio)?|chat|conversaci[óo]n)', '\\bmientras\\s+tanto\\b', '\\ben\\s+paralelo\\b', '\\bpor\\s+separado\\b',
].join('|'), 'i');

const OFFICE_INTENT = new RegExp([
    '\\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp)\\b',
    '\\b(?:pdf|docx|xlsx|pptx|spreadsheets?|slides?|slide\\s*deck|presentations?|word\\s+document|excel|powerpoint|office\\s+viewer)\\b',
    '\\b(?:documento|hoja\\s+de\\s+c[áa]lculo|presentaci[óo]n|diapositivas?)\\b',
].join('|'), 'i');

/** Simulator / emulator wording: the device tools are hot (listed in full) on those turns; otherwise one catalog call away. */
const DEVICE_INTENT = /\b(?:simulator|simulators|simulador(?:es)?|emulator|emulators|emulador(?:es)?|dispositivos?|m[óo]vil(?:es)?|tel[ée]fonos?|phone|tablet|ios|iphone|ipad|android|xcode|avd|apk|ipa|deep\s*links?|device\s+panel|devicedive|device_flow)\b/i;

const TERMINAL_INTENT = /\b(?:terminals?|terminales|repl|tmux|consola|integrated\s+terminal|ctrl\+c|stuck\s+process)\b/i;

const PREVIEW_INTENT = new RegExp([
    '\\bpreview', '\\bbrowser', '\\bnavegador', '\\bvista\\s+previa', '\\b(?:web\\s*)?app\\b', '\\bwebsite', '\\bweb\\b', '\\blanding',
    '\\bpage\\b', '\\bp[áa]gina', '\\bui\\b', '\\bux\\b', '\\bfront-?end', '\\bbutton', '\\bbot[óo]n', '\\bclick', '\\bform\\b', '\\bformulario',
    '\\bscreen', '\\bpantalla', '\\blayout', '\\bcss\\b', '\\bstyl', '\\bestilo', '\\brender', '\\bscreenshot', '\\bcaptura', '\\bdev\\s*server',
    '\\blocalhost', '\\brun\\s+(?:it|the\\s+app)', '\\bstart\\s+(?:it|the\\s+app)', '\\blev[áa]nt', '\\barr[áa]nc', '\\bponla\\s+en\\s+marcha',
    '\\bmu[ée]str', '\\bens[ée][ñn]ame', '\\bshow\\s+me',
].join('|'), 'i');

/**
 * Decides the hot categories of a turn from its signals. A class (not free functions) so a product variant can rebind it;
 * {@link QaapAgentToolPlanner.shared} is the default instance.
 */
export class QaapAgentToolPlanner {

    static readonly shared = new QaapAgentToolPlanner();

    plan(signals: QaapAgentToolSignals): QaapAgentToolPlan {
        const hot: QaapAgentToolCategory[] = ['user'];
        if (this.wantsPreview(signals)) {
            hot.push('preview');
        }
        if (this.wantsOffice(signals)) {
            hot.push('office');
        }
        if (this.wantsTerminal(signals)) {
            hot.push('terminal');
        }
        if (this.wantsAutomations(signals)) {
            hot.push('automations');
        }
        if (this.wantsDelegate(signals)) {
            hot.push('delegate');
        }
        if (signals.threadsOpened || THREADS_INTENT.test(signals.userQuery ?? '')) {
            hot.push('threads');
        }
        if (this.wantsDevice(signals)) {
            hot.push('device');
        }
        return { hot, access: signals.nativeToolSearch ? 'tool-search' : 'catalog' };
    }

    /** Generous on purpose: a web project, a running preview or any UI wording keeps the browser tools one call away. */
    protected wantsPreview(signals: QaapAgentToolSignals): boolean {
        return signals.previewActive === true || signals.previewEntryPoint === true || PREVIEW_INTENT.test(signals.userQuery ?? '');
    }

    protected wantsOffice(signals: QaapAgentToolSignals): boolean {
        return signals.officeDocument === true || OFFICE_INTENT.test(signals.userQuery ?? '');
    }

    protected wantsTerminal(signals: QaapAgentToolSignals): boolean {
        return signals.terminalsOpen === true || TERMINAL_INTENT.test(signals.userQuery ?? '');
    }

    protected wantsAutomations(signals: QaapAgentToolSignals): boolean {
        return SCHEDULE_INTENT.test(signals.userQuery ?? '');
    }

    protected wantsDelegate(signals: QaapAgentToolSignals): boolean {
        return signals.delegatedBefore === true || DELEGATE_INTENT.test(signals.userQuery ?? '');
    }

    protected wantsDevice(signals: QaapAgentToolSignals): boolean {
        return signals.deviceActive === true || DEVICE_INTENT.test(signals.userQuery ?? '');
    }
}

/**
 * True when `category` gets its full prompt guidance in a turn with `plan` (no plan: every category, the behaviour
 * before). With harness tool search a cold category's tools are still listed (the harness defers their schemas), but
 * its guidance shrinks to the same one-line stub.
 */
export function isQaapAgentToolCategoryHot(plan: QaapAgentToolPlan | undefined, category: QaapAgentToolCategory): boolean {
    return !plan || plan.hot.includes(category);
}

/**
 * The toolsets the shim lists in full (`QAAP_AGENT_MCP_HOT_TOOLSETS`), or undefined when every granted toolset is
 * listed (no plan, harness tool search, or nothing cold): then the shim behaves exactly as before.
 */
export function resolveQaapAgentHotToolsets(
    toolsets: readonly QaapAgentMcpToolset[],
    plan: QaapAgentToolPlan | undefined,
): QaapAgentMcpToolset[] | undefined {
    if (!plan || plan.access !== 'catalog') {
        return undefined;
    }
    // `secret` is never on demand: a secret request is a one-off the agent must be able to make without a catalog round trip.
    // `visual` is never on demand either: a one-call tool with no schema cost, the agent must see it without a catalog round trip.
    const hot = toolsets.filter(toolset => toolset === 'secret' || toolset === 'visual' || plan.hot.includes(qaapAgentToolCategoryOf(toolset)));
    return hot.length === toolsets.length ? undefined : hot;
}

/** Claude Code native Tool Search for the `claude` harness (default off: Claude Code's own default applies). */
export const QAAP_CLAUDE_TOOL_SEARCH_ENV = 'QAAP_CLAUDE_TOOL_SEARCH';

/** True when `QAAP_CLAUDE_TOOL_SEARCH` is on (`1` / `true`). */
export function isQaapClaudeToolSearchEnabled(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
    const value = env[QAAP_CLAUDE_TOOL_SEARCH_ENV]?.trim().toLowerCase();
    return value === '1' || value === 'true';
}

/** True when `ANTHROPIC_BASE_URL` points anywhere but Anthropic's API (a proxy may not support deferred tools). */
export function hasCustomAnthropicBaseUrl(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
    const raw = env.ANTHROPIC_BASE_URL?.trim();
    if (!raw) {
        return false;
    }
    try {
        return new URL(raw).hostname.toLowerCase() !== 'api.anthropic.com';
    } catch {
        return true;
    }
}

/**
 * One Qaap MCP server name per conversation instead of per turn. Default on: with a random name
 * per turn, models re-used the previous turn's tool names from the history (`qaaq_<old>_preview_*`)
 * and hit "unavailable tool". `0` / `false` / `off` restores a random name per turn.
 */
export const QAAP_MCP_SERVER_NAME_PER_CONVERSATION_ENV = 'QAAP_MCP_SERVER_NAME_PER_CONVERSATION';

/** False only when `QAAP_MCP_SERVER_NAME_PER_CONVERSATION` is `0` / `false` / `off`. */
export function isQaapMcpServerNamePerConversationEnabled(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
    const value = env[QAAP_MCP_SERVER_NAME_PER_CONVERSATION_ENV]?.trim().toLowerCase();
    return value !== '0' && value !== 'false' && value !== 'off';
}
