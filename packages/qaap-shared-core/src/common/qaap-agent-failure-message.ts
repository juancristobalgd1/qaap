// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    extractAgentAuthLoginChallenge,
    localizeAgentAuthFailureMessage,
    QAAP_HARNESS_UNAUTHENTICATED_PATTERNS,
    QAAP_SIGN_IN_GUARD_REFUSAL_PATTERNS,
} from './qaap-agent-auth-login';
import { localizeHostedMissingCodingAgentMessage, readQaapHostedRuntime } from './qaap-hosted-agent-auth-policy';
import type { QaapAgentMessageDTO } from './qaap-agent-conversation-client';
import { extractAgentTurnError } from './qaap-research-agent-log';
import { isAgentToolResultFailure, isTranscriptErrorOutput } from './qaap-transcript-content-display';
import { resolveAgentMessageSegments } from './qaap-transcript-trace-model';

export type QaapAgentFailureKind =
    | 'quota'
    | 'rate_limit'
    | 'model_unavailable'
    | 'tool_unsupported'
    | 'auth'
    | 'timeout'
    | 'network'
    | 'cli_missing'
    | 'provider_key_rejected'
    | 'provider_credits'
    | 'provider_data_policy'
    | 'provider_free_limit'
    | 'provider_rejected'
    /** The harness's own provider account has no balance left (OpenCode "Insufficient balance", Anthropic "credit balance is too low"). */
    | 'credits_exhausted'
    /** The provider account has the selected model switched off (OpenCode "Model access is disabled"). */
    | 'model_access_disabled';

/** What the runner's provider preflight learned about a BYOK key after an ambiguous CLI error. */
export type QaapProviderKeyVerdict = 'key_rejected' | 'no_credits' | 'free_model_refused';

export type QaapAgentTurnFailureState = 'failed' | 'interrupted' | 'cancelled';

const AGENT_FAILURE_SCAN_LIMIT = 12_000;
const AGENT_LOG_HINT_MAX_LENGTH = 220;
const COLLAPSED_FAILURE_REASON_MAX_LENGTH = 96;
const ANSI_REGEX = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const WINDOWS_CMD_ERROR_LINE = /^(FIND|DIR|COPY|XCOPY|DEL|ERASE|MOVE|REN|RENAME|TYPE|CMD|WHERE|FC|MORE):\s+\S/i;

/**
 * A usage limit the CLI reports on its own plan (Codex on a ChatGPT plan, OpenCode's free tier). Some
 * name the reset time, see {@link USAGE_LIMIT_RESET_PATTERN}.
 */
const USAGE_LIMIT_PATTERNS: readonly RegExp[] = [
    // OpenCode free tier: "AI_APICallError: Free usage limit reached. Subscribe to ... to keep going".
    /\busage\s+limit\s+reached\b/i,
    // Codex CLI on a ChatGPT plan: "You've hit your usage limit. Upgrade to Plus to continue ..., or try again at Nov 19th, 2026 12:56 AM."
    /\bhit\s+your\s+usage\s+limit\b/i,
    /\busage\s+limit\b[^\n]{0,160}\btry\s+again\s+at\b/i,
    // Claude Code on a Claude plan: "You've hit your weekly limit · resets 6am (Europe/Madrid) · out of usage
    // credits", "You've hit your limit · resets 5pm", "5-hour limit reached ∙ resets 3pm".
    /\bhit\s+your\s+(?:weekly|daily|monthly|session|5-hour|opus|sonnet)?\s*limit\b/i,
    /\b(?:weekly|daily|monthly|session|5-hour|opus|sonnet)\s+limit\s+reached\b/i,
    /\bout\s+of\s+usage\s+credits\b/i,
    // Antigravity on a Google plan: "⚠ Individual quota reached. Please upgrade your subscription … Resets in 108h4m27s."
    /\bindividual\s+quota\s+reached\b/i,
];

/** The reset time a usage-limit message names ("try again at Nov 19th, 2026 12:56 AM."). Never guessed. */
const USAGE_LIMIT_RESET_PATTERN = /\b(?:try\s+again\s+at|resets)\s+([^.\n·∙|]{2,60}?)\s*(?:\.|\n|·|∙|\||$)/i;

/**
 * Provider quota exhaustion. Strict on purpose: a bare "quota" or "billing" is a word in prose and in
 * tool output (this repo talks about both), so each pattern needs the exhaustion verb or the provider's
 * own phrase. Real messages stay matched: "quota exceeded", "Individual quota reached", "You exceeded
 * your current quota", "reached its quota" (our own copy), "insufficient_quota", "RESOURCE_EXHAUSTED".
 */
const QUOTA_PATTERNS: readonly RegExp[] = [
    /\binsufficient[_\s-]?quota\b/i,
    /\bquota\s+(?:exceeded|exhausted|depleted|reached|limit\s+(?:reached|exceeded))\b/i,
    /\b(?:exceeded|exhausted|reached|hit)\s+(?:its|your|the|our|a|an)\s+(?:[\w-]+\s+)?quota\b/i,
    /\bfree[_\s-]?credits?\b[^\n]{0,60}?\b(?:exhausted|depleted|used\s+up|ran\s+out)\b/i,
    /\bcredits?\s+(?:exhausted|depleted|used\s+up|ran\s+out)\b/i,
    /\bout\s+of\s+credits?\b/i,
    // Hugging Face router: "You have depleted your monthly included credits."
    /\bdepleted\s+your\b[^.\n]{0,40}\bcredits?\b/i,
    // OpenAI-style "Your billing hard limit has been reached." (a bare "billing" is not a limit).
    /\bbilling\s+(?:hard\s+)?limit\b[^.\n]{0,40}\b(?:reached|exceeded)\b/i,
    /\bresource[_\s-]?exhausted\b/i,
    /\bfree\s+usage\s+limit\b/i,
    ...USAGE_LIMIT_PATTERNS,
];

/** True when the text reports a plan / subscription usage limit (Codex, OpenCode free tier). */
export function isAgentUsageLimitText(text: string | undefined): boolean {
    return !!text && matchesAny(text, USAGE_LIMIT_PATTERNS);
}

/** The reset time a usage-limit message names, e.g. "Nov 19th, 2026 12:56 AM"; `undefined` when it names none. */
export function extractAgentUsageLimitResetText(text: string | undefined): string | undefined {
    const candidate = text ? USAGE_LIMIT_RESET_PATTERN.exec(text)?.[1]?.trim() : undefined;
    return candidate && isAgentUsageLimitText(text) ? candidate : undefined;
}

const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
    /\brate[_\s-]?limit(?:ed|ing)?\b/i,
    /\btoo\s+many\s+requests\b/i,
    /\b429\b/,
];

/** True when a provider error text reports exhausted quota, a usage limit or rate limiting. */
export function isAgentQuotaOrRateLimitText(text: string | undefined): boolean {
    if (!text) {
        return false;
    }
    return matchesAny(text, QUOTA_PATTERNS) || matchesAny(text, RATE_LIMIT_PATTERNS);
}

/** Failure kinds that only the passage of time (a reset) or the user (upgrade, top-up, another model) can lift. */
const AGENT_LIMIT_FAILURE_KINDS: ReadonlySet<QaapAgentFailureKind> = new Set<QaapAgentFailureKind>([
    'quota', 'rate_limit', 'credits_exhausted', 'provider_credits', 'provider_free_limit',
]);

/**
 * A reply longer than this is an answer, not a CLI limit notice: a summary that mentions "rate limiting" it
 * just implemented must not read as the agent being out of quota.
 */
const AGENT_LIMIT_REPLY_MAX_LENGTH = 600;

/** A bare "rate limit" in prose is a topic; a limit notice says it was hit (or asks to wait). */
const RATE_LIMIT_HIT_PHRASE = /\b(?:exceeded|reached|hit|try\s+again|retry\s+after|too\s+many\s+requests|429)\b/i;

/**
 * True when `text` (a persisted turn error or a CLI line) reports a quota, plan usage limit, rate limit or
 * exhausted credits, as read by the shared classifier ({@link detectAgentFailureKind}). Re-prompting the
 * agent after such a failure only prints the same notice again, so every auto-continue system checks it.
 */
export function isAgentLimitFailureText(text: string | undefined): boolean {
    const kind = text?.trim() ? detectAgentFailureKind(text) : undefined;
    return !!kind && AGENT_LIMIT_FAILURE_KINDS.has(kind);
}

/**
 * True when the agent's visible reply is itself a limit notice (a CLI that prints "⚠ Individual quota
 * reached … Resets in …" as its answer and exits 0, or a Claude Code "You've hit your weekly limit"
 * assistant message). Only a short reply counts, and a bare rate-limit mention needs a "hit" phrase.
 */
export function isAgentLimitNoticeReply(reply: string | undefined): boolean {
    const text = reply?.trim();
    if (!text || text.length > AGENT_LIMIT_REPLY_MAX_LENGTH) {
        return false;
    }
    const kind = detectAgentFailureKind(text);
    if (!kind || !AGENT_LIMIT_FAILURE_KINDS.has(kind)) {
        return false;
    }
    return kind !== 'rate_limit' || RATE_LIMIT_HIT_PHRASE.test(text);
}

/** A CLI limit notice is one short line; anything longer is a log or an answer. */
const LIMIT_NOTICE_LINE_MAX_LENGTH = 300;
/** The warning glyph and "Error:" prefix CLIs put before a limit notice. */
const LIMIT_NOTICE_LEADING_NOISE = /^(?:[^\p{L}\p{N}]+|error:\s*)+/iu;

/**
 * The CLI's own limit line when it names a reset time, cleaned of its warning glyph / "Error:" prefix,
 * so the stored failure keeps "Resets in …" instead of generic quota copy. `undefined` otherwise.
 */
function findAgentLimitNoticeWithReset(lines: readonly string[]): string | undefined {
    for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index].trim();
        if (!line || line.length > LIMIT_NOTICE_LINE_MAX_LENGTH || line.startsWith('{')) {
            continue;
        }
        if (isAgentQuotaOrRateLimitText(line) && extractAgentUsageLimitResetText(line)) {
            return line.replace(LIMIT_NOTICE_LEADING_NOISE, '').trim();
        }
    }
    return undefined;
}

const MODEL_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
    /\bissue\s+with\s+the\s+selected\s+model\b/i,
    /\bmodel\s+(?:is\s+)?unavailable\b/i,
    /\bmodel[_\s-]?not[_\s-]?found\b/i,
    // OpenCode's typed error for an id its gateway does not serve: `ProviderModelNotFoundError: Model not found: opencode/x`.
    /\bProviderModelNotFoundError\b/,
    /\bmodel\s+does\s+not\s+exist\b/i,
    /\bno\s+such\s+model\b/i,
    /\bunknown\s+model\b/i,
    /\bmodel\s+not\s+supported\b/i,
    // GitHub Copilot: `400 {"error":{"message":"The requested model is not supported.","code":"model_not_supported"}}`.
    /\brequested\s+model\s+is\s+not\s+supported\b/i,
    /\bmodel_not_supported\b/i,
    // Codex CLI on a ChatGPT account: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account."
    /'[^']+'\s+model\s+is\s+not\s+supported\b/i,
    /\bmodel\s+is\s+not\s+supported\s+when\s+using\s+codex\b/i,
];

/**
 * The provider no longer serves the model at all (retired, end of life, or an OpenAI-compatible
 * endpoint answering 404/410 for it). Unlike a key or credits problem this repeats on every retry
 * of the same model, so it reads as `model_unavailable` (which also lets the turn fall back to the
 * next curated model) with copy that tells the user to choose another model.
 */
const MODEL_RETIRED_PATTERNS: readonly RegExp[] = [
    // NVIDIA NIM: `API Error: 410 {"status":410,"title":"Gone","detail":"… has reached its end of life …"}`.
    /\breached\s+(?:its|the)\s+end[\s-]of[\s-]life\b/i,
    /\bAPI\s+Error:\s*410\b/i,
    /\bmodel\b[^\n]{0,160}\b(?:has\s+been|was|is)\s+(?:retired|decommissioned|discontinued)\b/i,
    // Also our own persisted copy ({@link localizeRetiredModelMessage}), so it reclassifies the same.
    /\bmodel\b[^\n]{0,160}\bis\s+no\s+longer\s+(?:available|supported|served)\b/i,
    // QAIQ on an OpenAI-compatible endpoint that does not serve the model:
    // "Provider endpoint at integrate.api.nvidia.com returned 404. Verify OPENAI_BASE_URL is correct…"
    /\bprovider\s+endpoint\s+at\s+\S+\s+returned\s+(?:404|410)\b/i,
];

/** Words that a model-id capture must never be ("This model has reached its end of life"). */
const RETIRED_MODEL_NON_IDS = new Set(['model', 'this', 'that', 'it', 'the', 'selected', 'requested']);

const RETIRED_MODEL_ID_PATTERNS: readonly RegExp[] = [
    // model 'vendor/id', model "id", model `id` (JSON-escaped quotes included).
    /\bmodel\s*[:=]?\s*\\?["'`]([^"'`\\\s]{2,})\\?["'`]/i,
    // 'vendor/id' has reached its end of life / is no longer available / has been retired.
    /\\?["'`]([^"'`\\\s]{2,})\\?["'`]\s+(?:model\s+)?(?:has\s+reached|is\s+no\s+longer|has\s+been\s+(?:retired|decommissioned|discontinued))\b/i,
    // Unquoted: "Model nvidia/llama-3.3-nemotron-super-49b-v1 has reached its end of life".
    /\bmodel\s+([\w.-]+(?:\/[\w.:-]+)+)/i,
    /\b([\w.-]+(?:\/[\w.:-]+)*)\s+(?:model\s+)?has\s+reached\s+(?:its|the)\s+end[\s-]of[\s-]life\b/i,
];

/** True when `text` reports that the provider no longer serves the model (retired / 404 / 410). */
export function isRetiredModelFailureText(text: string | undefined): boolean {
    return !!text && matchesAny(text, MODEL_RETIRED_PATTERNS);
}

/** Model id named by a retired-model failure, when the provider's text names one. */
export function extractRetiredModelId(text: string | undefined): string | undefined {
    if (!text) {
        return undefined;
    }
    for (const pattern of RETIRED_MODEL_ID_PATTERNS) {
        const candidate = pattern.exec(text)?.[1]?.trim().replace(/[.,;:]+$/, '');
        if (candidate && !RETIRED_MODEL_NON_IDS.has(candidate.toLowerCase())) {
            return candidate;
        }
    }
    return extractSelectedModelAccessFailure(text);
}

/** The model is gone at its provider: retrying the same model cannot help, choosing another can. */
export function localizeRetiredModelMessage(model?: string): string {
    const name = model?.trim();
    return name
        ? nls.localize(
            'qaap/agentFailure/modelRetired',
            'The model {0} is no longer available from its provider. Choose another model.',
            name,
        )
        : nls.localize(
            'qaap/agentFailure/modelRetiredUnnamed',
            'This model is no longer available from its provider. Choose another model.',
        );
}

const TOOL_UNSUPPORTED_PATTERNS: readonly RegExp[] = [
    // OpenRouter 404 when `tools` is sent to a model without a tool-capable endpoint.
    /\bno\s+endpoints\s+found\s+that\s+support\s+tool\s+use\b/i,
    /\bdoes\s+not\s+support\s+(?:tools?|tool\s+use|tool\s+calls?|function\s+calling)\b/i,
    /\btool[_\s-]?(?:use|calls?|calling)\s+(?:is\s+|are\s+)?not\s+supported\b/i,
    /\bfunction[_\s-]?calling\s+(?:is\s+)?not\s+supported\b/i,
];

/** Billing failures of the provider account a harness runs on: signed in, but it cannot pay for the turn. */
export type QaapAgentBillingFailureKind = 'credits_exhausted' | 'model_access_disabled';

export interface QaapAgentBillingFailure {
    readonly kind: QaapAgentBillingFailureKind;
    /** Provider the account belongs to ("OpenCode", "Anthropic"), when the output names it. */
    readonly providerLabel?: string;
    /** The provider's own top-up / model-access page, only from {@link BILLING_LINK_POLICIES}. */
    readonly url?: string;
}

/**
 * "No balance left" wordings. Each needs the provider's own phrase: a bare "insufficient balance"
 * could be a banking app's test output, so OpenCode's line must also talk about credits or top-ups.
 * Our own copy ({@link localizeAgentBillingFailureMessage}) is listed so a persisted reason
 * classifies back to the same kind.
 */
const CREDITS_EXHAUSTED_PATTERNS: readonly RegExp[] = [
    // OpenCode Models (Zen): "AI_APICallError: Insufficient balance. This request is pay-as-you-go, billed to OpenCode Models credits. Top up at https://opencode.ai/…".
    /\binsufficient\s+balance\b[^\n]{0,240}?\b(?:credits?|top\s+up|billed|pay-as-you-go)\b/i,
    /\bAI_APICallError:\s*insufficient\s+balance\b/i,
    // Anthropic API / Claude Code on an API key: "Your credit balance is too low to access the Anthropic API."
    /\bcredit\s+balance\s+is\s+too\s+low\b/i,
    /\baccount\s+has\s+no\s+credits\s+left\b/i,
];

const MODEL_ACCESS_DISABLED_PATTERNS: readonly RegExp[] = [
    // OpenCode Models (Zen): "Model access is disabled. Change model access at https://opencode.ai/console/<workspace>/models."
    /\bmodel\s+access\s+is\s+disabled\b/i,
    /\baccess\s+to\s+this\s+model\s+is\s+disabled\s+in\s+your\b/i,
];

interface BillingLinkPolicy {
    readonly providerLabel: string;
    readonly hostname: string;
    readonly paths: Readonly<Partial<Record<QaapAgentBillingFailureKind, RegExp>>>;
}

/**
 * The only links a billing failure may surface: https, the provider's exact host and its billing /
 * model-access page. Anything else the output carries (an inference URL, a docs link, a URL an
 * agent printed) is never shown.
 */
const BILLING_LINK_POLICIES: readonly BillingLinkPolicy[] = [
    {
        providerLabel: 'OpenCode',
        hostname: 'opencode.ai',
        paths: {
            credits_exhausted: /^\/(?:console|workspace)\/[\w-]+\/billing\/?$/i,
            model_access_disabled: /^\/(?:console|workspace)\/[\w-]+\/models\/?$/i,
        },
    },
    { providerLabel: 'Anthropic', hostname: 'console.anthropic.com', paths: { credits_exhausted: /^\/settings\/(?:billing|plans)\/?$/i } },
    { providerLabel: 'Anthropic', hostname: 'platform.claude.com', paths: { credits_exhausted: /^\/settings\/(?:billing|plans)\/?$/i } },
];

const BILLING_URL_CANDIDATE = /https:\/\/[^\s"'`<>\\)\]]+/gi;

/** `providerID=opencode` on an OpenCode `--print-logs` line. */
const BILLING_PROVIDER_ID_FIELD = /\bproviderID=([\w.-]+)/;
const BILLING_PROVIDER_IDS: Readonly<Record<string, string>> = {
    opencode: 'OpenCode',
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    openrouter: 'OpenRouter',
};

function findBillingLink(text: string, kind: QaapAgentBillingFailureKind): { readonly url: string; readonly providerLabel: string } | undefined {
    for (const match of text.matchAll(BILLING_URL_CANDIDATE)) {
        let parsed: URL;
        try {
            parsed = new URL(match[0].replace(/[.,;:!?]+$/, ''));
        } catch {
            continue;
        }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
            continue;
        }
        const hostname = parsed.hostname.toLowerCase();
        const policy = BILLING_LINK_POLICIES.find(entry => entry.hostname === hostname && entry.paths[kind]?.test(parsed.pathname));
        if (policy) {
            return { url: parsed.toString(), providerLabel: policy.providerLabel };
        }
    }
    return undefined;
}

function detectBillingProviderLabel(text: string, patterns: readonly RegExp[]): string | undefined {
    const line = text.split('\n').find(candidate => matchesAny(candidate, patterns)) ?? '';
    const providerId = BILLING_PROVIDER_ID_FIELD.exec(line)?.[1]?.toLowerCase();
    if (providerId && BILLING_PROVIDER_IDS[providerId]) {
        return BILLING_PROVIDER_IDS[providerId];
    }
    if (/\bcredit\s+balance\s+is\s+too\s+low\b/i.test(line) || /\banthropic\s+api\b/i.test(line)) {
        return 'Anthropic';
    }
    if (/\bopencode\b/i.test(line)) {
        return 'OpenCode';
    }
    // Our own persisted copy: "Your OpenCode account has no credits left." / "… disabled in your OpenCode account."
    const stored = /\bYour\s+(.{1,40}?)\s+account\s+has\s+no\s+credits\s+left\b/.exec(line)
        ?? /\bdisabled\s+in\s+your\s+(.{1,40}?)\s+account\b/.exec(line);
    if (stored && !/^(?:model\s+)?provider$/i.test(stored[1])) {
        return stored[1];
    }
    return undefined;
}

function classifyBillingFailureText(text: string): QaapAgentBillingFailure | undefined {
    const kind: QaapAgentBillingFailureKind | undefined = matchesAny(text, MODEL_ACCESS_DISABLED_PATTERNS)
        ? 'model_access_disabled'
        : matchesAny(text, CREDITS_EXHAUSTED_PATTERNS) ? 'credits_exhausted' : undefined;
    if (!kind) {
        return undefined;
    }
    const link = findBillingLink(text, kind);
    const providerLabel = link?.providerLabel
        ?? detectBillingProviderLabel(text, kind === 'model_access_disabled' ? MODEL_ACCESS_DISABLED_PATTERNS : CREDITS_EXHAUSTED_PATTERNS);
    return {
        kind,
        ...(providerLabel ? { providerLabel } : {}),
        ...(link ? { url: link.url } : {}),
    };
}

/** True when `text` reports that the provider account has no credits or the model switched off. */
export function isAgentBillingFailureText(text: string | undefined): boolean {
    return !!text && (matchesAny(text, CREDITS_EXHAUSTED_PATTERNS) || matchesAny(text, MODEL_ACCESS_DISABLED_PATTERNS));
}

export function isAgentBillingFailureKind(kind: string | undefined): kind is QaapAgentBillingFailureKind {
    return kind === 'credits_exhausted' || kind === 'model_access_disabled';
}

/**
 * The billing failure behind a turn: what the CLI itself said (auxiliary side requests such as
 * OpenCode's title agent excluded), with the provider and its own top-up / model-access link.
 */
export function extractAgentBillingFailure(log: string | undefined): QaapAgentBillingFailure | undefined {
    const sample = agentFailureEvidenceText(collectAgentFailureEvidence(log));
    return sample ? classifyBillingFailureText(sample) : undefined;
}

/** Short, actionable copy for a billing failure. Never a sign-in: the account is signed in. */
export function localizeAgentBillingFailureMessage(failure: Pick<QaapAgentBillingFailure, 'kind' | 'providerLabel' | 'url'>): string {
    const provider = failure.providerLabel?.trim();
    if (failure.kind === 'model_access_disabled') {
        if (provider && failure.url) {
            return nls.localize(
                'qaap/agentFailure/modelAccessDisabledWithLink',
                'Access to this model is disabled in your {0} account. Enable it at {1}, or pick another model.',
                provider,
                failure.url,
            );
        }
        if (provider) {
            return nls.localize(
                'qaap/agentFailure/modelAccessDisabled',
                'Access to this model is disabled in your {0} account. Enable it in your {0} settings, or pick another model.',
                provider,
            );
        }
        return nls.localize(
            'qaap/agentFailure/modelAccessDisabledAnyProvider',
            'Access to this model is disabled in your provider account. Enable it in the provider\'s settings, or pick another model.',
        );
    }
    if (provider && failure.url) {
        return nls.localize(
            'qaap/agentFailure/creditsExhaustedWithLink',
            'Your {0} account has no credits left. Top up at {1}, or pick another model.',
            provider,
            failure.url,
        );
    }
    if (provider) {
        return nls.localize(
            'qaap/agentFailure/creditsExhausted',
            'Your {0} account has no credits left. Add credits with {0}, or pick another model.',
            provider,
        );
    }
    return nls.localize(
        'qaap/agentFailure/creditsExhaustedAnyProvider',
        'Your provider account has no credits left. Add credits with the provider, or pick another model.',
    );
}

/** Auth declarations unambiguous enough to trust wherever the CLI printed them. */
const AUTH_PATTERNS: readonly RegExp[] = [
    /\binvalid[_\s-]?api[_\s-]?key\b/i,
    /\bincorrect\s+api\s+key\b/i,
    /\bauthentication_failed\b/i,
    /\bauthentication\s+failed\b/i,
    /\bfailed\s+to\s+authenticate\b/i,
    // Copilot CLI's sign-out headline; it prints it to stdout, followed by login help, and exits 0.
    /\bno\s+authentication\s+information\s+found\b/i,
    /\boauth\s+session\b/i,
    /\bnot\s+logged\s+in\b/i,
    /\bplease\s+run\s+\/login\b/i,
    /\brun\s+\/login\b/i,
    /\bauth(?:entication)?\s+is\s+required\b/i,
    /\bcodex\s+auth\b/i,
    /\bCODEX_API_KEY\b/,
    // Google's Antigravity CLI (`agy`) without a session: it prints one of these, then waits for a
    // pasted code and gives up after 60 s, or exits 1 for `-p`. Each line is agy's own and narrow.
    /\bauthentication\s+required\.\s+please\s+visit\s+the\s+url\s+to\s+log\s+in\b/i,
    /\bauthentication\s+required\.\s+run\s+['"`]?agy['"`]?\s+to\s+log\s+in\b/i,
    /\bauthentication\s+failed\s+or\s+timed\s+out\b/i,
    /\bauthentication\s+interrupted\b/i,
    /\bplease\s+sign\s+in\s+to\s+view\s+available\s+models\b/i,
    // Qaap's own pre-spawn refusal for a Pro model without a confirmed harness session.
    ...QAAP_SIGN_IN_GUARD_REFUSAL_PATTERNS,
    // Cursor "run 'agent login' first", Codex "401 Unauthorized: Missing bearer…" (qaap-agent-auth-login.ts).
    ...QAAP_HARNESS_UNAUTHENTICATED_PATTERNS,
];

/**
 * Bare status words that also show up in tool output (a `curl` 403, a file named
 * `unauthorized.tsx`). They only mean "sign in" inside the CLI's own error envelope.
 */
const AUTH_ENVELOPE_ONLY_PATTERNS: readonly RegExp[] = [
    /\bauthentication\b/i,
    /\bunauthorized\b/i,
    /\b401\b/,
    /\b403\b/,
    /\bforbidden\b/i,
    /\baccess\s+denied\b/i,
];

/**
 * A plain-text line the agent CLI itself prints for a provider/API failure. Not `fatal:`: that is
 * git's prefix, and a `git push` 403 is a repository permission, not an expired agent session.
 */
const CLI_ERROR_ENVELOPE_LINE = /^(?:error\b|api\s+error\b|unexpected\s+status\b|http\/?[\d.]*\s+\d{3}\b|status(?:\s+code)?:?\s*\d{3}\b)/i;

/**
 * The provider/API subset of {@link CLI_ERROR_ENVELOPE_LINE}, without a bare `Error:`: test
 * runners print "Error: Test timed out" too, so that prefix alone cannot carry a timeout.
 */
const CLI_PROVIDER_ERROR_LINE = /^(?:api\s+error\b|unexpected\s+status\b|http\/?[\d.]*\s+\d{3}\b|status(?:\s+code)?:?\s*\d{3}\b)/i;

/** Line the task runner writes when it kills a run that stopped producing output. */
const RUNNER_IDLE_TIMEOUT_LINE = /\[qaap\] task timed out after (\d+)s without output\./;

/**
 * Line the task runner writes when a free OpenCode model printed no event at all and the run was cut so the
 * next free model can take the turn (see `qaap-opencode-silent-start-watch.ts`).
 */
const RUNNER_FREE_MODEL_SILENT_LINE = /^\[qaap\] The free model did not respond within (\d+)s\b/m;

/** Persisted (English, backend-locale) forms of {@link localizeAgentTurnTimeoutMessage}. */
const STORED_IDLE_TIMEOUT = /^Timed out after (\d+) minutes without output\./;
const STORED_MAX_DURATION = /^Timed out at the (\d+)-minute task limit\./;
const STORED_APPROVAL_WAIT = /^Waited (\d+) hours for your approval\./;

/** Only read in the CLI's error envelope: a test suite printing "timed out" is not the agent timing out. */
const TIMEOUT_PATTERNS: readonly RegExp[] = [
    // Our approval-wait pause copy does not say "timed out", but it is the same pause.
    /^Waited \d+ hours for your approval\./m,
    /\btimeout\b/i,
    /\btimed\s+out\b/i,
    /\bETIMEDOUT\b/,
    /\bdeadline\s+exceeded\b/i,
];

const CLI_MISSING_NAMES = 'qaiq|openclaude|cursor-agent|codex|claude|opencode|grok|agent';
const CLI_MISSING_PATTERNS: readonly RegExp[] = [
    new RegExp(`\\bcommand\\s+not\\s+found:\\s*(${CLI_MISSING_NAMES})\\b`, 'i'),
    new RegExp(`\\b(${CLI_MISSING_NAMES}):\\s*(?:command\\s+)?not\\s+found\\b`, 'i'),
    new RegExp(`\\bENOENT[^\\n]*(?:\\/|\\s)(${CLI_MISSING_NAMES})\\b`, 'i'),
    new RegExp(`\\bspawn\\s+(?:${CLI_MISSING_NAMES})\\s+ENOENT\\b`, 'i'),
    new RegExp(`\\b(?:${CLI_MISSING_NAMES})\\b[^\\n]*\\bis\\s+not\\s+recognized\\s+as\\s+an\\s+internal\\s+or\\s+external\\s+command\\b`, 'i'),
    new RegExp(`\\b(?:${CLI_MISSING_NAMES})\\b[^\\n]*\\bno\\s+such\\s+file\\s+or\\s+directory\\b`, 'i'),
    new RegExp(`\\bno\\s+such\\s+file\\s+or\\s+directory[^\\n]*(${CLI_MISSING_NAMES})\\b`, 'i'),
    new RegExp(`\\bcannot\\s+find\\s+(?:the\\s+)?(?:${CLI_MISSING_NAMES})\\s+(?:binary|executable|command)\\b`, 'i'),
];

const NETWORK_PATTERNS: readonly RegExp[] = [
    /\bECONNREFUSED\b/,
    /\bENOTFOUND\b/,
    /\bEAI_AGAIN\b/,
    /\bnetwork\s+error\b/i,
    /\bfetch\s+failed\b/i,
    /\bconnection\s+(?:refused|reset)\b/i,
];

/** Squid egress proxy refusing a host (tenant allowlist): its error page and header names. */
const EGRESS_PROXY_PATTERNS: readonly RegExp[] = [
    /\bERR_ACCESS_DENIED\b/,
    /\bX-Squid-Error\b/i,
    /\bgenerated\s+by\s+squid\b/i,
    /\bsquid\b[^\n]{0,40}\b(?:403|denied)\b/i,
];

/** QAIQ / Claude-Code-compatible CLIs on a provider 404: names the model the provider refused. */
const SELECTED_MODEL_ACCESS_FAILURE = /\bissue\s+with\s+the\s+selected\s+model\s*\(([^)\n]+)\)/i;

/** Persisted (English, backend-locale) form of {@link localizeQaiqProviderKeyMissingMessage} and {@link localizeProviderKeyUnreadableMessage}. */
const STORED_PROVIDER_KEY_MISSING = /^(?:Add (?:your|an) .+ API key\b.* in Settings\b.* to use QAIQ\b|Connect a harness in Settings → Harness to run this turn\b|Your saved .+ key cannot be read on this server\.)/m;
/** Persisted (English, backend-locale) form of {@link localizeProviderModelAccessMessage}. */
const STORED_MODEL_ACCESS_DENIED = /^The model provider (?:refused|rejected access to) /m;
/**
 * Persisted form of {@link localizeAgentFailureMessage} for `provider_key_rejected` (with or without the
 * provider name), and the pre-harness copy ("Your X key was rejected … Settings → BYOK") that older turns kept.
 */
const STORED_PROVIDER_KEY_REJECTED = /^(?:The (?:.+ )?provider refused this turn\. Connect a harness in Settings → Harness, then retry\.|Your (?:.+ )?key was rejected\. Update it in Settings → BYOK, then retry\.)/m;
/**
 * Note the task runner appends after probing the user's BYOK key with the provider, when the CLI's
 * own error was ambiguous (QAIQ reports any OpenRouter 4xx as "an issue with the selected model").
 */
const PROVIDER_PREFLIGHT_LINE = /^\[qaap\] provider check: ([\w .-]+?) (key_rejected|no_credits|free_model_refused)\b/m;

/** Line written by {@link formatProviderPreflightNote}; never contains the key or the response body. */
export function formatProviderPreflightNote(providerLabel: string, verdict: QaapProviderKeyVerdict, httpStatus?: number): string {
    return `[qaap] provider check: ${providerLabel} ${verdict}${httpStatus !== undefined ? ` (HTTP ${httpStatus})` : ''}.`;
}

const PROVIDER_PREFLIGHT_KIND: Readonly<Record<QaapProviderKeyVerdict, QaapAgentFailureKind>> = {
    key_rejected: 'provider_key_rejected',
    no_credits: 'provider_credits',
    free_model_refused: 'provider_data_policy',
};

/**
 * Provider error bodies that are about the user's own key or account, not about Qaap or the model.
 * OpenRouter answers 401 "No auth credentials found" / "User not found." for a bad or revoked key,
 * 402 for a key without credits, 404 for a free model the account's privacy settings exclude and
 * 429 "free-models-per-day" for the daily free-model cap. Our own copy is listed too, so a
 * persisted reason classifies back to the same kind.
 */
const PROVIDER_KEY_REJECTED_PATTERNS: readonly RegExp[] = [
    /\bno\s+auth\s+credentials\s+found\b/i,
    /\bkey\s+was\s+rejected\b/i,
    STORED_PROVIDER_KEY_REJECTED,
];
/** A disabled/revoked/expired key, only on a line that also names a BYOK provider. */
const PROVIDER_KEY_REVOKED_LINE = /\b(?:api\s+)?key\s+(?:is\s+|has\s+been\s+)?(?:disabled|revoked|expired)\b/i;
/** Only with the provider named: "User not found." alone could be any tool's output. */
const OPENROUTER_KEY_REJECTED_PATTERNS: readonly RegExp[] = [
    /\buser\s+not\s+found\b/i,
    /\binvalid[_\s-]?api[_\s-]?key\b/i,
];
const PROVIDER_CREDITS_PATTERNS: readonly RegExp[] = [
    /\binsufficient\s+credits\b/i,
    /\brequires\s+more\s+credits\b/i,
    /\bkey\s+limit\s+exceeded\b/i,
    /\bkey\s+is\s+out\s+of\s+credits\b/i,
];
const PROVIDER_DATA_POLICY_PATTERNS: readonly RegExp[] = [
    /\bno\s+endpoints\s+found\s+matching\s+your\s+data\s+policy\b/i,
    /\bfree\s+model\s+may\s+be\s+unavailable\s+right\s+now\b/i,
];
const PROVIDER_FREE_LIMIT_PATTERNS: readonly RegExp[] = [
    /\bfree[_\s-]?models?[_\s-]?per[_\s-]?(?:day|min)\b/i,
    /\bfree-model\s+limit\s+reached\b/i,
];

/**
 * A transient upstream outage: the provider has no capacity behind the model right now, or a gateway
 * answered 502/503/504/529. The same model usually serves the next request, but the turn cannot finish
 * here, so it reads as `model_unavailable` and the next model of the chain takes over (see
 * {@link isTransientUpstreamFailureText}). Account-level statuses are never transient.
 */
const TRANSIENT_UPSTREAM_PATTERNS: readonly RegExp[] = [
    // OpenRouter and its hosts: `{"error":"no upstreams available"}` behind "Provider returned error".
    /\bno\s+upstreams?\s+(?:are\s+)?available\b/i,
    /\b(?:model|provider|server|service|api)\s+(?:is\s+)?overloaded\b/i,
    /\boverloaded_error\b/i,
    /\bservice\s+(?:is\s+)?temporarily\s+unavailable\b/i,
    /\bbad\s+gateway\b/i,
    /\bgateway\s+time-?out\b/i,
    // A status number on an HTTP/API error line: "503:", "API Error: 529", "status code 502", `"code":504`.
    /(?:\bstatus(?:\s+code)?\s*:?\s*|\bhttp\s*(?:\/\d(?:\.\d)?\s+)?|\bapi\s+error\s*:\s*|\\?"(?:code|status)\\?"\s*:\s*)(?:502|503|504|529)\b/i,
    /^\s*(?:502|503|504|529)\s*:/m,
];

/** A provider's own error envelope, as OpenRouter returns it (`{"message":…,"code":…,"metadata":{…}}`). */
export interface QaapProviderErrorEnvelope {
    readonly code?: number;
    readonly providerName?: string;
    /** Human prose: `metadata.raw` when it is not JSON, else the message the raw JSON carries. */
    readonly message?: string;
    readonly remedyHint?: string;
    /** `metadata.limit_source`, e.g. `upstream_provider_shared_pool` for a shared free pool. */
    readonly limitSource?: string;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
    const value = record[key];
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Reads an OpenRouter-style error body out of a text (a status prefix such as `429: ` is skipped). The
 * prose in `metadata.raw` is the human message; a `metadata.raw` that is itself JSON contributes its
 * `error` / `message` text instead. Undefined when the text carries no JSON object.
 */
export function parseProviderErrorEnvelope(text: string | undefined): QaapProviderErrorEnvelope | undefined {
    const start = text?.indexOf('{') ?? -1;
    const end = text?.lastIndexOf('}') ?? -1;
    if (!text || start < 0 || end <= start) {
        return undefined;
    }
    let root: unknown;
    try {
        root = JSON.parse(text.slice(start, end + 1));
    } catch {
        return undefined;
    }
    if (!isJsonRecord(root)) {
        return undefined;
    }
    const metadata = isJsonRecord(root.metadata) ? root.metadata : {};
    const raw = stringField(metadata, 'raw');
    let rawInner: Record<string, unknown> | undefined;
    if (raw?.startsWith('{')) {
        try {
            const parsed: unknown = JSON.parse(raw);
            rawInner = isJsonRecord(parsed) ? parsed : undefined;
        } catch {
            rawInner = undefined;
        }
    }
    const innerError = rawInner && (typeof rawInner.error === 'string'
        ? rawInner.error
        : isJsonRecord(rawInner.error) ? stringField(rawInner.error, 'message') : undefined);
    const prose = raw && !raw.startsWith('{') ? raw : undefined;
    const providerCode = typeof root.code === 'number' ? root.code : Number(stringField(metadata, 'provider_error_code'));
    return {
        ...(Number.isFinite(providerCode) ? { code: providerCode } : {}),
        ...(stringField(metadata, 'provider_name') ? { providerName: stringField(metadata, 'provider_name') } : {}),
        ...((prose ?? innerError ?? stringField(root, 'message')) ? { message: prose ?? innerError ?? stringField(root, 'message') } : {}),
        ...(stringField(metadata, 'remedy_hint') ? { remedyHint: stringField(metadata, 'remedy_hint') } : {}),
        ...(stringField(metadata, 'limit_source') ? { limitSource: stringField(metadata, 'limit_source') } : {}),
    };
}

/** A 429 from a shared upstream pool ("temporarily rate-limited upstream"): not the user's account. */
const SHARED_POOL_UPSTREAM_TEXT = /\btemporarily\s+rate-?limited\s+upstream\b/i;
const SHARED_POOL_LIMIT_SOURCE = /\bupstream_provider_shared_pool\b/i;

export function isSharedPoolRateLimitText(sample: string): boolean {
    return SHARED_POOL_UPSTREAM_TEXT.test(sample) || SHARED_POOL_LIMIT_SOURCE.test(sample);
}

/** A 5xx code inside a provider error envelope (`"code":503`, `"provider_name":...`). */
const TRANSIENT_PROVIDER_CODE = /\\?"code\\?"\s*:\s*(?:502|503|504|529)\b/;

/** True when the text reports a transient upstream outage (502/503/504/529, "no upstreams available"). */
function isTransientUpstreamFailureText(sample: string): boolean {
    if (matchesAny(sample, PROVIDER_REJECTED_EXCLUDED_PATTERNS) || matchesAny(sample, AUTH_PATTERNS)
        || matchesAny(sample, AUTH_ENVELOPE_ONLY_PATTERNS)) {
        return false;
    }
    if (matchesAny(sample, TRANSIENT_UPSTREAM_PATTERNS)) {
        return true;
    }
    return TRANSIENT_PROVIDER_CODE.test(sample) && (PROVIDER_REJECTED_TEXT.test(sample) || PROVIDER_NAME_FIELD.test(sample));
}

/**
 * The provider answered the request itself with an error ("Provider returned error", OpenRouter's
 * wrapper for an upstream host's 4xx/5xx). Neither the user's key nor the model's name is at fault
 * here, so the card says the provider rejected the request and offers another model.
 */
const PROVIDER_REJECTED_TEXT = /\bprovider\s+returned\s+error\b/i;
const PROVIDER_REJECTED_JSON_CODE = /\\?"code\\?"\s*:\s*[45]\d\d\b/;
const PROVIDER_NAME_FIELD = /\\?"provider_name\\?"\s*:\s*\\?"([^"\\]+)\\?"/;
/** Statuses owned by other classes: the user's key or sign-in (401/403) and the rate limit (429). */
const PROVIDER_REJECTED_EXCLUDED_PATTERNS: readonly RegExp[] = [
    // As a status only (`"code":401`, `status 403`, a leading `429:`), never any number in the body.
    /\\?"(?:code|status)\\?"\s*:\s*(?:401|403|429)\b/i,
    /\b(?:status|http)\s*(?:code\s*)?:?\s*(?:401|403|429)\b/i,
    /^\s*(?:401|403|429)\s*[:\s]/,
    /\bno\s+api\s+key\s+found\b/i,
];

const PROVIDER_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
    // Not `\b` at the end: OpenRouter's daily free-tier 429 only names it as `"limit_source":"openrouter_free_tier_daily"`.
    [/\bopen\s?router(?![a-z0-9])/i, 'OpenRouter'],
    [/\bhugging\s?face\b/i, 'Hugging Face'],
    [/\bnvidia\b(?!\/)/i, 'NVIDIA'],
    [/\banthropic\b/i, 'Anthropic'],
    [/\bopenai\b/i, 'OpenAI'],
    [/\b(?:google|gemini)\b/i, 'Google'],
];

/** Provider named in the failure (preflight note first), for "Your {provider} key was rejected". */
export function detectAgentFailureProviderLabel(log: string | undefined): string | undefined {
    const sample = log ?? '';
    const preflight = PROVIDER_PREFLIGHT_LINE.exec(sample);
    if (preflight) {
        return preflight[1];
    }
    return PROVIDER_LABELS.find(([pattern]) => pattern.test(sample))?.[1];
}

/** Provider named by an OpenRouter-style body (`"provider_name":"AtlasCloud"`), as the provider reported it. */
export function extractAgentFailureProviderName(text: string | undefined): string | undefined {
    return PROVIDER_NAME_FIELD.exec(text ?? '')?.[1]?.trim() || undefined;
}

/** A provider error for the request itself: not the user's key, a sign-in, or a rate limit. */
function isProviderRejectedText(sample: string): boolean {
    const providerError = PROVIDER_REJECTED_TEXT.test(sample)
        || (PROVIDER_NAME_FIELD.test(sample) && PROVIDER_REJECTED_JSON_CODE.test(sample));
    return providerError
        && !matchesAny(sample, PROVIDER_REJECTED_EXCLUDED_PATTERNS)
        && !matchesAny(sample, AUTH_PATTERNS)
        && !matchesAny(sample, AUTH_ENVELOPE_ONLY_PATTERNS);
}

function classifyProviderKeyEvidence(sample: string, envelope: string): QaapAgentFailureKind | undefined {
    const preflight = PROVIDER_PREFLIGHT_LINE.exec(sample);
    if (preflight) {
        return PROVIDER_PREFLIGHT_KIND[preflight[2] as QaapProviderKeyVerdict];
    }
    if (matchesAny(sample, PROVIDER_DATA_POLICY_PATTERNS)) {
        return 'provider_data_policy';
    }
    if (matchesAny(sample, PROVIDER_FREE_LIMIT_PATTERNS)) {
        return 'provider_free_limit';
    }
    if (matchesAny(sample, PROVIDER_CREDITS_PATTERNS) || (/\b402\b/.test(envelope) && /\bcredits?\b/i.test(envelope))) {
        return 'provider_credits';
    }
    if (matchesAny(sample, PROVIDER_KEY_REJECTED_PATTERNS)
        || sample.split('\n').some(line => PROVIDER_KEY_REVOKED_LINE.test(line) && PROVIDER_LABELS.some(([pattern]) => pattern.test(line)))) {
        return 'provider_key_rejected';
    }
    // A bare 401/403 is only the BYOK key when the provider's own error envelope says so.
    if (/\bopen\s?router\b/i.test(envelope)
        && (matchesAny(envelope, OPENROUTER_KEY_REJECTED_PATTERNS) || /\b(?:401|403)\b|\bunauthorized\b|\bforbidden\b/i.test(envelope))) {
        return 'provider_key_rejected';
    }
    return undefined;
}

/** Failure kinds caused by the user's own provider key or account (BYOK), fixed in Settings → BYOK. */
export function isProviderKeyFailureKind(kind: QaapAgentFailureKind | undefined): boolean {
    return kind === 'provider_key_rejected' || kind === 'provider_credits'
        || kind === 'provider_data_policy' || kind === 'provider_free_limit';
}

const LEGACY_AGENT_FAILURE_REGEX = /^Agent\s+(failed|interrupted|cancelled)(?:\s+\(exit\s+(\d+)\))?\.?$/i;

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
    return patterns.some(pattern => pattern.test(text));
}

function sanitizeFailureDisplayText(text: string): string {
    return text.replace(/\uFFFD+/g, '').trim();
}

function truncateAgentFailureHint(text: string): string {
    const trimmed = sanitizeFailureDisplayText(text);
    if (trimmed.length <= AGENT_LOG_HINT_MAX_LENGTH) {
        return trimmed;
    }
    return `${trimmed.slice(0, AGENT_LOG_HINT_MAX_LENGTH - 1)}…`;
}

function truncateCollapsedFailureReason(text: string): string {
    const trimmed = sanitizeFailureDisplayText(text);
    if (trimmed.length <= COLLAPSED_FAILURE_REASON_MAX_LENGTH) {
        return trimmed;
    }
    return `${trimmed.slice(0, COLLAPSED_FAILURE_REASON_MAX_LENGTH - 1)}…`;
}

function firstMeaningfulFailureLine(text: string | undefined): string | undefined {
    if (!text) {
        return undefined;
    }
    for (const line of text.replace(ANSI_REGEX, '').split('\n')) {
        const trimmed = sanitizeFailureDisplayText(line);
        if (trimmed) {
            return trimmed;
        }
    }
    return undefined;
}

function readJsonFailureHint(value: unknown): string | undefined {
    if (!value || typeof value !== 'object') {
        return undefined;
    }
    const record = value as Record<string, unknown>;
    const directMessage = record.message;
    if (typeof directMessage === 'string' && directMessage.trim()) {
        return truncateAgentFailureHint(directMessage);
    }
    const error = record.error;
    if (typeof error === 'string' && error.trim()) {
        return truncateAgentFailureHint(error);
    }
    if (error && typeof error === 'object') {
        const nested = readJsonFailureHint(error);
        if (nested) {
            return nested;
        }
    }
    // opencode `run --format json` wraps errors as { name, data: { message } } (NamedError).
    const data = record.data;
    if (data && typeof data === 'object') {
        const nested = readJsonFailureHint(data);
        if (nested) {
            return nested;
        }
    }
    return undefined;
}

/**
 * What the agent CLI itself said about a failure, kept apart from the tool output it streamed:
 * a `curl` 403 or an `npm error` the agent recovered from is not why the turn died.
 */
interface AgentFailureEvidence {
    /** Error text of the CLI's final result envelope (`is_error` result, Codex `turn.failed`). */
    readonly envelope?: string;
    /** Raw top-level error records (`{"type":"error"}`, provider error bodies), newest first. */
    readonly errorRecords: readonly string[];
    /** Lines outside the JSON stream (CLI stderr/stdout, runner notes), in log order. */
    readonly plainLines: readonly string[];
    /** The input had a JSON event stream, i.e. it is an agent log rather than a bare error string. */
    readonly structured: boolean;
    /**
     * Provider retry records (`system/api_retry`) after the CLI's last other JSON record: the CLI was
     * still retrying when the log ended. Not evidence on their own (a recovered retry is noise); they
     * only explain why the runner's idle timer killed the run.
     */
    readonly trailingRetryRecords: readonly string[];
}

/** At most this many plain lines and no JSON stream: the input is an error message, not a log. */
const STANDALONE_ERROR_MAX_LINES = 2;

const FINAL_ENVELOPE_SCAN_LINES = 200;
const FINAL_ENVELOPE_LINE = /^\{\s*"type"\s*:\s*"(?:result|turn\.failed|turn\.completed)"/;

/** The last {@link AGENT_FAILURE_SCAN_LIMIT} characters, starting on a whole line: the death is at the end. */
function tailOfAgentLog(log: string): string {
    if (log.length <= AGENT_FAILURE_SCAN_LIMIT) {
        return log;
    }
    const tail = log.slice(-AGENT_FAILURE_SCAN_LIMIT);
    const lineStart = tail.indexOf('\n');
    return lineStart >= 0 ? tail.slice(lineStart + 1) : tail;
}

/** Error of the newest final envelope; `undefined` when that envelope reports success or none exists. */
function findFinalErrorEnvelope(log: string): string | undefined {
    let end = log.length;
    for (let scanned = 0; end > 0 && scanned < FINAL_ENVELOPE_SCAN_LINES; scanned++) {
        const start = log.lastIndexOf('\n', end - 1) + 1;
        const line = log.slice(start, end).trim();
        end = start - 1;
        if (FINAL_ENVELOPE_LINE.test(line)) {
            return extractAgentTurnError(line);
        }
    }
    return undefined;
}

function isTopLevelErrorRecord(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const record = value as Record<string, unknown>;
    if (record.type === 'error') {
        return true;
    }
    // Raw provider bodies (`{"error":{…}}`) have no stream type; typed stream records such as
    // `{"type":"system","subtype":"api_retry","error":"rate_limit"}` are retries, not the death.
    return record.type === undefined && record.error !== undefined && record.error !== null;
}

/**
 * The error of a Pi assistant message that ended on a provider error (`message_end` with
 * `stopReason: "error"`). Pi exits 0 after it, so this record is the only place the failure is written.
 */
function piAssistantErrorText(value: unknown): string | undefined {
    if (!isJsonRecord(value) || value.type !== 'message_end' || !isJsonRecord(value.message)) {
        return undefined;
    }
    const message = value.message;
    if (message.role !== 'assistant' || message.stopReason !== 'error') {
        return undefined;
    }
    if (typeof message.errorMessage !== 'string' || !message.errorMessage.trim()) {
        return undefined;
    }
    // The error body rarely names the provider (OpenRouter's 401 is just "User not found."); Pi does, on the message.
    const provider = typeof message.provider === 'string' && message.provider.trim() ? message.provider.trim() : undefined;
    return provider ? `${message.errorMessage.trim()} (provider: ${provider})` : message.errorMessage.trim();
}

/**
 * The text of a Claude Code assistant message the CLI synthesized for an API error: it carries a typed
 * `error` (`"rate_limit"`, `"billing_error"`, …) beside the message, e.g. "You've hit your weekly limit ·
 * resets 3am (UTC)". Claude can exit without a `result` envelope after it, so this is the failure's text.
 */
function claudeAssistantErrorText(value: unknown): string | undefined {
    if (!isJsonRecord(value) || value.type !== 'assistant' || typeof value.error !== 'string' || !value.error.trim()) {
        return undefined;
    }
    const content = isJsonRecord(value.message) && Array.isArray(value.message.content) ? value.message.content : [];
    const text = content
        .map(part => isJsonRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text.trim() : '')
        .filter(Boolean)
        .join('\n');
    return text || undefined;
}

const PI_ASSISTANT_MESSAGE_END_LINE = /^\{"type":"message_end","message":\{"role":"assistant"/;

/**
 * Pi closes its stream with an `agent_end` record that repeats every message of the session, system
 * prompt included, so that one line can be longer than the scanned tail and push the failed
 * `message_end` out of it. The latest assistant `message_end` of the whole log decides, as in the
 * task runner: a later successful answer clears an earlier error.
 */
function findPiAssistantErrorBeforeTail(log: string): string | undefined {
    let end = log.length;
    while (end > 0) {
        const start = log.lastIndexOf('\n', end - 1) + 1;
        // Only the head of the line is tested, so a multi-megabyte `agent_end` line is never copied.
        if (PI_ASSISTANT_MESSAGE_END_LINE.test(log.slice(start, Math.min(end, start + 80)))) {
            try {
                return piAssistantErrorText(JSON.parse(log.slice(start, end)));
            } catch {
                return undefined;
            }
        }
        end = start - 1;
    }
    return undefined;
}

function isProviderRetryRecord(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const record = value as Record<string, unknown>;
    return record.type === 'system' && record.subtype === 'api_retry';
}

/**
 * Lines of an auxiliary model that runs beside the turn (OpenCode's title and summary agents log
 * `small=true agent=title`). A failure there is not the turn's failure: the main reply completed.
 */
const AUXILIARY_AGENT_LOG_LINE = /\bsmall=true\b|\bagent=(?:title|summary|compaction)\b|"agent"\s*:\s*"(?:title|summary|compaction)"/;

/** Start of an OpenCode `--print-logs` record; a pasted or whitespace-collapsed log keeps several on one line. */
const OPENCODE_LOG_RECORD_START = /[ \t]+(?=timestamp=\d{4}-\d{2}-\d{2}T\S+\s+level=)/g;

function withoutAuxiliaryAgentLogLines(text: string): string {
    return text.replace(OPENCODE_LOG_RECORD_START, '\n').split('\n').filter(line => !AUXILIARY_AGENT_LOG_LINE.test(line)).join('\n');
}

function collectAgentFailureEvidence(log: string | undefined): AgentFailureEvidence {
    const full = withoutAuxiliaryAgentLogLines((log ?? '').trim()).trim();
    const errorRecords: string[] = [];
    const plainLines: string[] = [];
    let trailingRetryRecords: string[] = [];
    let structured = false;
    if (!full) {
        return { errorRecords, plainLines, structured, trailingRetryRecords };
    }
    for (const rawLine of tailOfAgentLog(full).replace(ANSI_REGEX, '').split('\n')) {
        const line = rawLine.trim();
        if (!line) {
            continue;
        }
        if (line.startsWith('{') || line.startsWith('[')) {
            try {
                const parsed = JSON.parse(line);
                structured = true;
                if (isTopLevelErrorRecord(parsed)) {
                    errorRecords.unshift(line);
                }
                const piAssistantError = piAssistantErrorText(parsed);
                if (piAssistantError) {
                    errorRecords.unshift(piAssistantError);
                }
                const claudeAssistantError = claudeAssistantErrorText(parsed);
                if (claudeAssistantError) {
                    errorRecords.unshift(claudeAssistantError);
                }
                trailingRetryRecords = isProviderRetryRecord(parsed) ? [...trailingRetryRecords, line] : [];
                continue;
            } catch {
                /* not JSON: CLI text that happens to start with a brace */
            }
        }
        plainLines.push(line);
    }
    if (errorRecords.length === 0 && full.length > AGENT_FAILURE_SCAN_LIMIT) {
        const piAssistantError = findPiAssistantErrorBeforeTail(full);
        if (piAssistantError) {
            structured = true;
            errorRecords.unshift(piAssistantError);
        }
    }
    return { envelope: findFinalErrorEnvelope(full), errorRecords, plainLines, structured, trailingRetryRecords };
}

/** Everything the CLI said about the failure (envelope, error records, plain lines). */
function agentFailureEvidenceText(evidence: AgentFailureEvidence): string {
    return [evidence.envelope, ...evidence.errorRecords, ...evidence.plainLines]
        .filter((part): part is string => !!part)
        .join('\n');
}

/**
 * Only the CLI's own error envelope — where a bare 401/403/"forbidden" really means auth. A
 * plain-text log interleaves tool output (`Error: Request failed with status code 403`) with the
 * CLI's stderr, so there only its last line or a provider error line counts, as for timeouts.
 */
function agentFailureEnvelopeText(evidence: AgentFailureEvidence): string {
    const interleaved = !evidence.structured && evidence.plainLines.length > STANDALONE_ERROR_MAX_LINES;
    const lastIndex = evidence.plainLines.length - 1;
    const plain = evidence.plainLines.filter((line, index) => CLI_ERROR_ENVELOPE_LINE.test(line)
        && (!interleaved || index === lastIndex || CLI_PROVIDER_ERROR_LINE.test(line)));
    return [evidence.envelope, ...evidence.errorRecords, ...plain]
        .filter((part): part is string => !!part)
        .join('\n');
}

/**
 * Where a timeout can be read: the CLI's error envelope, the last line it printed, the runner's own
 * idle line, our stored timeout copy, or an input that is itself a short error message, not a log.
 */
function agentFailureTimeoutText(evidence: AgentFailureEvidence): string {
    const standalone = !evidence.structured && evidence.plainLines.length <= STANDALONE_ERROR_MAX_LINES;
    const lastIndex = evidence.plainLines.length - 1;
    const plain = standalone
        ? evidence.plainLines
        // The last plain line is what the CLI printed as it died; earlier lines may be test output.
        : evidence.plainLines.filter((line, index) => index === lastIndex
            || CLI_PROVIDER_ERROR_LINE.test(line)
            || RUNNER_IDLE_TIMEOUT_LINE.test(line)
            || STORED_IDLE_TIMEOUT.test(line)
            || STORED_MAX_DURATION.test(line)
            || STORED_APPROVAL_WAIT.test(line));
    return [evidence.envelope, ...evidence.errorRecords, ...plain]
        .filter((part): part is string => !!part)
        .join('\n');
}

function isPlainFailureHintLine(line: string): boolean {
    return /^(Error|error|npm error|failed to|Cannot find|fatal:)/i.test(line)
        // Windows cmd.exe: "FIND: formato de parámetros incorrecto"
        || WINDOWS_CMD_ERROR_LINE.test(line)
        || /\bis not recognized as an internal or external command\b/i.test(line)
        || /^The system cannot find (?:the )?(?:path|file) specified/i.test(line)
        || /command line is too long|l[ií\uFFFD]?nea de comandos es demasiado larga/i.test(line)
        // QAIQ/Codex often emit a bare credential line without an `Error:` prefix
        // ("Codex auth is required for gpt-5.5. Set CODEX_API_KEY…").
        || /\b(?:auth(?:entication)?\s+is\s+required|CODEX_API_KEY|invalid[_\s-]?api[_\s-]?key)\b/i.test(line);
}

/** npm closes every failure with the same footer; the cause is the first line of its block. */
const NPM_ERROR_PREFIX = /^npm error\b/i;
const NPM_ERROR_BOILERPLATE = /^npm error\s*(?:$|A complete log of this run|To see a list of|\s+npm run\b)/i;

function extractPlainFailureHint(lines: readonly string[]): string | undefined {
    for (let index = lines.length - 1; index >= 0; index--) {
        if (!isPlainFailureHintLine(lines[index])) {
            continue;
        }
        if (NPM_ERROR_PREFIX.test(lines[index])) {
            let blockStart = index;
            while (blockStart > 0 && NPM_ERROR_PREFIX.test(lines[blockStart - 1])) {
                blockStart--;
            }
            const cause = lines.slice(blockStart, index + 1).find(line => !NPM_ERROR_BOILERPLATE.test(line));
            return truncateAgentFailureHint(cause ?? lines[index]);
        }
        return truncateAgentFailureHint(lines[index]);
    }
    return undefined;
}

/**
 * The JSON body of an error record. A record is either a JSON line or a provider error text around
 * one (Pi: `400 {"error":{…}} (provider: github-copilot)`); undefined when it carries no JSON object.
 */
function parseErrorRecordJson(record: string): unknown {
    const start = record.indexOf('{');
    const end = record.lastIndexOf('}');
    if (start < 0 || end <= start) {
        return undefined;
    }
    try {
        return JSON.parse(record.slice(start, end + 1));
    } catch {
        return undefined;
    }
}

/**
 * Pull a short, readable hint from agent stderr/stdout when no known kind matches. Reads the end
 * of the log and prefers the CLI's final error envelope over anything streamed before it.
 */
export function extractAgentLogFailureHint(log: string | undefined): string | undefined {
    const evidence = collectAgentFailureEvidence(log);
    if (evidence.envelope) {
        return truncateAgentFailureHint(evidence.envelope.replace(/\s+/g, ' '));
    }
    for (const record of evidence.errorRecords) {
        const hint = readJsonFailureHint(parseErrorRecordJson(record));
        if (hint) {
            return hint;
        }
    }
    return extractPlainFailureHint(evidence.plainLines);
}

/**
 * One-line reason for the collapsed "Task failed" banner so the user does not
 * have to open "Show details" to learn why the turn stopped.
 */
export function summarizeCollapsedAgentFailure(input: {
    readonly formatted: string;
    readonly generic: string;
    readonly technicalContent?: string;
    readonly persistedError?: string;
    readonly exitCode?: number;
}): string | undefined {
    const sample = [input.technicalContent, input.persistedError]
        .filter((part): part is string => !!part?.trim())
        .join('\n');
    const hint = extractAgentLogFailureHint(sample) ?? extractAgentLogFailureHint(input.formatted);
    if (hint) {
        return truncateCollapsedFailureReason(hint);
    }
    if (!input.formatted || input.formatted === input.generic) {
        const first = firstMeaningfulFailureLine(input.technicalContent);
        if (first && first !== input.generic) {
            return truncateCollapsedFailureReason(first);
        }
    }
    if (input.exitCode !== undefined && input.exitCode !== 0) {
        return nls.localize('qaap/agentFailure/exitCodeShort', 'Exit code {0}', String(input.exitCode));
    }
    return undefined;
}

/** Classify agent CLI/API stderr or transcript text for user-facing failure copy. */
export function detectAgentFailureKind(log: string | undefined): QaapAgentFailureKind | undefined {
    return classifyAgentFailureEvidence(collectAgentFailureEvidence(log));
}

/**
 * The usage limit behind a run the idle timer killed, read only from the CLI's own error records
 * and the retries it was still making (see {@link AgentFailureEvidence.trailingRetryRecords}):
 * a 429 printed by a workspace command earlier in the log did not silence the agent.
 */
function classifyIdleUsageLimitEvidence(evidence: AgentFailureEvidence): 'quota' | 'rate_limit' | undefined {
    const records = [evidence.envelope, ...evidence.errorRecords, ...evidence.trailingRetryRecords]
        .filter((part): part is string => !!part)
        .join('\n');
    if (!records) {
        return undefined;
    }
    if (matchesAny(records, QUOTA_PATTERNS)) {
        return 'quota';
    }
    return matchesAny(records, RATE_LIMIT_PATTERNS) ? 'rate_limit' : undefined;
}

function classifyAgentFailureEvidence(evidence: AgentFailureEvidence): QaapAgentFailureKind | undefined {
    const sample = agentFailureEvidenceText(evidence);
    if (!sample) {
        return undefined;
    }
    // Our own persisted model-access copy names credits and keys as possible causes; it must keep
    // reading as the model failure it is, not as a quota or auth error, when classified again.
    if (STORED_MODEL_ACCESS_DENIED.test(sample)) {
        return 'model_unavailable';
    }
    if (matchesAny(sample, CLI_MISSING_PATTERNS)) {
        return 'cli_missing';
    }
    // A retired model (410 / end of life / endpoint 404) is definitive: no key, credit or
    // rate-limit reading applies, and it must reach the model fallback, not an endless Retry.
    if (matchesAny(sample, MODEL_RETIRED_PATTERNS)) {
        return 'model_unavailable';
    }
    // The harness's provider account is signed in but cannot pay for the turn (no balance, model switched
    // off). Before every auth reading: OpenCode answers "Model access is disabled" with a 403 and a
    // `permission_error`, which the envelope check below would otherwise turn into "Sign in required".
    const billing = classifyBillingFailureText(sample);
    if (billing) {
        return billing.kind;
    }
    // Before quota/rate limit/model: an OpenRouter "free-models-per-day" 429 or a rejected key
    // behind QAIQ's "issue with the selected model" is the user's key, not the model or Qaap.
    const providerKind = classifyProviderKeyEvidence(sample, agentFailureEnvelopeText(evidence));
    if (providerKind) {
        return providerKind;
    }
    // A shared free pool that is busy right now is transient: another model can finish the turn. The
    // user's own account limits (BYOK key, credits, plan) never carry this marker and stay account-level.
    if (isSharedPoolRateLimitText(sample) && !matchesAny(sample, AUTH_PATTERNS)) {
        return 'model_unavailable';
    }
    if (matchesAny(sample, QUOTA_PATTERNS)) {
        return 'quota';
    }
    if (matchesAny(sample, RATE_LIMIT_PATTERNS)) {
        return 'rate_limit';
    }
    // Before model_unavailable: "does not support tool use" must not read as a missing model.
    if (matchesAny(sample, TOOL_UNSUPPORTED_PATTERNS)) {
        return 'tool_unsupported';
    }
    if (matchesAny(sample, MODEL_UNAVAILABLE_PATTERNS)) {
        return 'model_unavailable';
    }
    // A 502/503/504/529 or "no upstreams available" is transient: the next model of the chain can finish
    // the turn, while the user's key and plan are fine. Account-level statuses never reach this line.
    if (isTransientUpstreamFailureText(sample)) {
        return 'model_unavailable';
    }
    // After quota, rate limit and model_unavailable (an explicit "model not found" keeps the model
    // fallback), and never for a key or sign-in problem (see isProviderRejectedText).
    if (isProviderRejectedText(sample)) {
        return 'provider_rejected';
    }
    // The tenant egress proxy (Squid) answers a blocked host with 403 "Access Denied": a network
    // refusal, not an expired sign-in. Checked before the envelope's bare 403 reads as auth.
    if (matchesAny(sample, EGRESS_PROXY_PATTERNS)) {
        return 'network';
    }
    if (matchesAny(sample, AUTH_PATTERNS) || matchesAny(agentFailureEnvelopeText(evidence), AUTH_ENVELOPE_ONLY_PATTERNS)) {
        return 'auth';
    }
    if (matchesAny(agentFailureTimeoutText(evidence), TIMEOUT_PATTERNS)) {
        return 'timeout';
    }
    if (matchesAny(sample, NETWORK_PATTERNS)) {
        return 'network';
    }
    return undefined;
}

export function localizeAgentFailureMessage(kind: QaapAgentFailureKind, providerLabel?: string): string {
    const provider = providerLabel?.trim() || nls.localize('qaap/agentFailure/providerFallback', 'provider');
    switch (kind) {
        case 'provider_key_rejected':
            if (!providerLabel?.trim()) {
                return nls.localize(
                    'qaap/agentFailure/providerKeyRejectedAnyProvider',
                    'The provider refused this turn. Connect a harness in Settings → Harness, then retry.',
                );
            }
            return nls.localize(
                'qaap/agentFailure/providerKeyRejected',
                'The {0} provider refused this turn. Connect a harness in Settings → Harness, then retry.',
                provider,
            );
        case 'provider_credits':
            return nls.localize(
                'qaap/agentFailure/providerCredits',
                'The {0} account is out of credits. Add credits with {0}, or connect a harness in Settings → Harness.',
                provider,
            );
        case 'provider_data_policy':
            return nls.localize(
                'qaap/agentFailure/providerDataPolicy',
                'This {0} free model may be unavailable right now, or your {0} privacy settings block free endpoints. Pick another model, or allow free endpoints in your {0} privacy settings.',
                provider,
            );
        case 'provider_free_limit':
            return nls.localize(
                'qaap/agentFailure/providerFreeLimit',
                '{0} free-model limit reached. Wait for the daily reset, add credits with {0}, or pick another model.',
                provider,
            );
        case 'provider_rejected':
            return localizeProviderRejectedMessage(providerLabel);
        case 'credits_exhausted':
        case 'model_access_disabled':
            return localizeAgentBillingFailureMessage({ kind, providerLabel: providerLabel?.trim() || undefined });
        case 'quota':
            return nls.localize(
                'qaap/agentFailure/quotaReached',
                'This model has reached its quota. Switch model or effort in the composer, or wait until the limit resets.',
            );
        case 'rate_limit':
            return nls.localize(
                'qaap/agentFailure/rateLimited',
                'Rate limit reached for this model. Wait a moment or switch model or effort in the composer.',
            );
        case 'model_unavailable':
            return nls.localize(
                'qaap/agentFailure/modelUnavailable',
                'This model is unavailable. Try OpenCode or another model in the composer.',
            );
        case 'tool_unsupported':
            return nls.localize(
                'qaap/agentFailure/toolUnsupported',
                'This model can\'t use tools (function calling), which the coding agent needs. Pick another model in the composer.',
            );
        case 'auth':
            // Prefer session-login copy; callers with a log should use
            // {@link localizeAgentAuthFailureMessage} via {@link resolveAgentTurnFailureMessage}.
            return localizeAgentAuthFailureMessage({ mode: 'session' });
        case 'timeout':
            return nls.localize(
                'qaap/agentFailure/timeout',
                'The agent timed out before finishing. Try a shorter prompt or switch model.',
            );
        case 'network':
            return nls.localize(
                'qaap/agentFailure/network',
                'The agent could not reach the model provider. Check your connection and try again.',
            );
        case 'cli_missing':
            return localizeMissingCodingAgentMessage();
    }
}

/** The provider rejected this request; {@link providerLabel} names it when the error body did. */
export function localizeProviderRejectedMessage(providerLabel?: string): string {
    const provider = providerLabel?.trim();
    return provider
        ? nls.localize(
            'qaap/agentFailure/providerRejectedNamed',
            '{0} rejected this request. The model may be unavailable or not support this agent\'s tools. Pick another model and retry.',
            provider,
        )
        : nls.localize(
            'qaap/agentFailure/providerRejected',
            'The model\'s provider rejected this request. The model may be unavailable or not support this agent\'s tools. Pick another model and retry.',
        );
}

/** Persisted (English, backend-locale) forms of {@link localizeProviderRejectedMessage}. */
const STORED_PROVIDER_REJECTED = /rejected this request\. The model may be unavailable or not support this agent's tools\. Pick another model and retry\.$/;

/** Shown when Work Hub would otherwise run a natural-language prompt as a raw Shell command. */
export function localizeMissingCodingAgentMessage(): string {
    if (readQaapHostedRuntime()) {
        return localizeHostedMissingCodingAgentMessage();
    }
    return nls.localize(
        'qaap/agentFailure/noCodingAgent',
        'No coding agent CLI is installed. Install Cursor Agent, Claude Code, Codex, or OpenCode, then restart Qaap.',
    );
}

/** Shown when the Qaap Work Hub flow specifically requires the QAIQ runtime. */
export function localizeMissingQaiqMessage(): string {
    return nls.localize(
        'qaap/agentFailure/qaiqMissing',
        'QAIQ is not installed or is not on the server PATH. Install QAIQ in the QAAP server/container, then restart the backend and try again.',
    );
}

/**
 * Turn refused before spawn: the user's saved key for `providerLabel` (e.g. "OpenRouter") is sealed with a
 * key this server does not hold, so it cannot be used. Entering it again stores it with this server's key.
 */
export function localizeProviderKeyUnreadableMessage(providerLabel: string): string {
    return nls.localize(
        'qaap/agentFailure/providerKeyUnreadable',
        'Your saved {0} key cannot be read on this server. Enter it again in Settings → Harness, then retry.',
        providerLabel,
    );
}

/**
 * Turn refused before spawning QAIQ: the provider its model routes to has no API key for this
 * owner. Provider keys are BYOK (per user, never shared), so the fix is the user's own Settings. `providerLabel` names that provider (e.g. "OpenRouter"); omit it when no model could be
 * resolved at all. No Sign-in action: only a key in Settings (or another agent) fixes it.
 */
export function localizeQaiqProviderKeyMissingMessage(providerLabel?: string): string {
    const label = providerLabel?.trim();
    if (label) {
        return nls.localize(
            'qaap/agentFailure/qaiqProviderKeyMissing',
            'Connect a harness in Settings → Harness to run this turn, or pick another agent from the agent chip.',
            label,
        );
    }
    return nls.localize(
        'qaap/agentFailure/qaiqAnyProviderKeyMissing',
        'Connect a harness in Settings → Harness to run this turn, or pick another agent from the agent chip.',
    );
}

/**
 * The provider answered "no such model / no access" for `model`. On QAIQ's OpenAI-compatible
 * providers (OpenRouter above all) that one 404 covers a model unavailable or retired at its
 * endpoint (most common: a free model whose only endpoint is down), a missing or invalid key, an
 * account without credits and a free model blocked by privacy settings, so name all of them.
 */
export function localizeProviderModelAccessMessage(model: string): string {
    return nls.localize(
        'qaap/agentFailure/providerModelAccessDenied',
        'The model provider refused {0}. The model may be unavailable or retired at the provider right now, its API key may be missing or invalid, '
        + 'the account may be out of credits, or (for free OpenRouter models) your privacy settings may block it. '
        + 'Pick another model, or connect a harness in Settings → Harness.',
        model,
    );
}

/**
 * Whether `text` carries the runner's "add your provider API key to use QAIQ" refusal
 * ({@link localizeQaiqProviderKeyMissingMessage}): its fix is a key in Settings, never a sign-in.
 */
export function isQaiqProviderKeyMissingFailure(text: string | undefined): boolean {
    return !!text && STORED_PROVIDER_KEY_MISSING.test(text);
}

/** Model named by a provider "issue with the selected model (…)" failure, if the text has one. */
export function extractSelectedModelAccessFailure(text: string | undefined): string | undefined {
    const model = text ? SELECTED_MODEL_ACCESS_FAILURE.exec(text)?.[1]?.trim() : undefined;
    return model || undefined;
}

export function localizeGenericAgentFailureMessage(
    state: QaapAgentTurnFailureState,
    exitCode?: number,
): string {
    switch (state) {
        case 'interrupted':
            return nls.localize(
                'qaap/agentFailure/interrupted',
                'The agent stopped before it could finish — often after a server restart. Send a follow-up to continue.',
            );
        case 'cancelled':
            return nls.localize(
                'qaap/agentFailure/cancelled',
                'This turn was cancelled.',
            );
        case 'failed':
        default:
            if (exitCode === undefined) {
                return nls.localize(
                    'qaap/agentFailure/failedToStart',
                    'The agent could not start this turn. Check your agent setup and try again.',
                );
            }
            return nls.localize(
                'qaap/agentFailure/stoppedUnexpectedly',
                'The agent stopped unexpectedly. Retry, or send a follow-up to continue.',
            );
    }
}

/**
 * Why the backend paused a turn that was still streaming: silence, the absolute cap, or a
 * permission approval left unanswered past its (much longer) wait cap.
 */
export type QaapAgentTurnTimeoutCause = 'idle' | 'max_duration' | 'approval_wait';

/**
 * Reason recorded when the backend pauses a turn (turn watchdog or the task runner's idle
 * timer). The turn ends `interrupted`, so the copy points at Continue rather than Retry. The
 * timer copies start with "Timed out"; every form is matched by `TIMEOUT_PATTERNS` and
 * `isStoredAgentTurnTimeout`.
 */
export function localizeAgentTurnTimeoutMessage(cause: QaapAgentTurnTimeoutCause, minutes: number): string {
    const rounded = String(Math.max(1, Math.round(minutes)));
    if (cause === 'approval_wait') {
        return nls.localize(
            'qaap/agentFailure/approvalWaitTimeout',
            'Waited {0} hours for your approval. Continue picks it up again.',
            String(Math.max(1, Math.round(minutes / 60))),
        );
    }
    if (cause === 'idle') {
        return nls.localize(
            'qaap/agentFailure/idleTimeout',
            'Timed out after {0} minutes without output. Continue picks it up again.',
            rounded,
        );
    }
    return nls.localize(
        'qaap/agentFailure/maxDuration',
        'Timed out at the {0}-minute task limit. Continue picks it up again.',
        rounded,
    );
}

/**
 * Reason recorded when a backend restart (or a failed restart resume) killed a turn. Its work is
 * kept, so it points at Continue (the row's one-tap recovery), like the timeout pauses.
 */
export function localizeAgentTurnRestartInterruptedMessage(): string {
    return nls.localize(
        'qaap/agentFailure/backendRestartInterrupted',
        'The backend restarted while this turn was in progress, so it was interrupted. Continue picks it up again.',
    );
}

/** Watchdog copy persisted before the inactivity timeout existed. */
const LEGACY_WATCHDOG_STOP = /^Stopped automatically after .+: the turn exceeded the maximum allowed time\.?$/;
/** Copy recorded when a backend restart (or a failed restart resume) killed the turn. */
const RESTART_INTERRUPTED = /^The backend restarted while this turn was in progress\b/;

function formatStoredAgentTurnTimeout(error: string): string | undefined {
    const idle = STORED_IDLE_TIMEOUT.exec(error);
    if (idle) {
        return localizeAgentTurnTimeoutMessage('idle', Number(idle[1]));
    }
    const max = STORED_MAX_DURATION.exec(error);
    if (max) {
        return localizeAgentTurnTimeoutMessage('max_duration', Number(max[1]));
    }
    const approvalWait = STORED_APPROVAL_WAIT.exec(error);
    if (approvalWait) {
        return localizeAgentTurnTimeoutMessage('approval_wait', Number(approvalWait[1]) * 60);
    }
    // Older rows persisted "… Retry to continue." under a turn the row now offers Continue for.
    if (RESTART_INTERRUPTED.test(error)) {
        return localizeAgentTurnRestartInterruptedMessage();
    }
    return undefined;
}

function isStoredAgentTurnTimeout(error: string): boolean {
    return STORED_IDLE_TIMEOUT.test(error) || STORED_MAX_DURATION.test(error) || STORED_APPROVAL_WAIT.test(error)
        || LEGACY_WATCHDOG_STOP.test(error);
}

/**
 * True when a persisted turn error means the turn was cut short (timeout pause, backend
 * restart) rather than failing on its own — the row and card should offer Continue, not Retry.
 */
export function isAgentTurnInterruptedError(error: string | undefined): boolean {
    const trimmed = error?.trim() ?? '';
    if (!trimmed) {
        return false;
    }
    if (isStoredAgentTurnTimeout(trimmed) || RESTART_INTERRUPTED.test(trimmed)) {
        return true;
    }
    const legacy = LEGACY_AGENT_FAILURE_REGEX.exec(trimmed);
    return legacy?.[1].toLowerCase() === 'interrupted' || trimmed === localizeGenericAgentFailureMessage('interrupted');
}

/** Normalize legacy technical copy persisted on older conversations. */
export function formatStoredAgentFailureMessage(error: string | undefined): string {
    const trimmed = (error ?? '').trim();
    if (!trimmed) {
        return '';
    }
    const legacy = LEGACY_AGENT_FAILURE_REGEX.exec(trimmed);
    if (legacy) {
        const state = legacy[1].toLowerCase() as QaapAgentTurnFailureState;
        const exitCode = legacy[2] ? Number(legacy[2]) : undefined;
        return localizeGenericAgentFailureMessage(state, exitCode);
    }
    const timeout = formatStoredAgentTurnTimeout(trimmed);
    if (timeout) {
        return timeout;
    }
    // Already our product copy (model access / missing key): keep it, model name included.
    if (STORED_MODEL_ACCESS_DENIED.test(trimmed) || STORED_PROVIDER_KEY_MISSING.test(trimmed)) {
        return trimmed;
    }
    const kind = detectAgentFailureKind(trimmed);
    if (kind === 'model_unavailable') {
        // A raw `API Error: 410 {…end of life…}` persisted verbatim reads as product copy.
        if (isRetiredModelFailureText(trimmed)) {
            return localizeRetiredModelMessage(extractRetiredModelId(trimmed));
        }
        const model = extractSelectedModelAccessFailure(trimmed);
        if (model) {
            return localizeProviderModelAccessMessage(model);
        }
    }
    if (kind === 'provider_rejected') {
        return localizeProviderRejectedMessage(extractAgentFailureProviderName(trimmed));
    }
    if (isAgentBillingFailureKind(kind)) {
        return localizeAgentBillingFailureMessage(extractAgentBillingFailure(trimmed) ?? { kind });
    }
    if (kind) {
        return localizeAgentFailureMessage(kind, detectAgentFailureProviderLabel(trimmed));
    }
    return trimmed;
}

/**
 * Whether Pi's final provider error (`errorMessage` of its last `message_end`, e.g.
 * `401: {"message":"User not found.","code":401}`) is the provider refusing Pi's sign-in or key.
 * Read from that one field, so a 401 a workspace command printed earlier never counts.
 */
export function isPiProviderSignInRefusal(errorMessage: string | undefined): boolean {
    const text = errorMessage?.trim();
    if (!text) {
        return false;
    }
    if (/^(?:401|403)\b/.test(text)) {
        return true;
    }
    const kind = detectAgentFailureKind(text);
    return kind === 'auth' || kind === 'provider_key_rejected';
}

/**
 * Pi signs in to its providers itself (`/login`, kept in `~/.pi/agent/auth.json`), and that sign-in wins
 * over a key from Settings. A Pi turn the provider refuses for its key or auth (OpenRouter's 401
 * "User not found." for a revoked token) therefore means Pi's own sign-in no longer holds: the fix is
 * signing in again from the composer, not a key in Settings.
 */
export function isPiSignInRejectedFailure(agentId: string | undefined, kind: string | undefined): boolean {
    return agentId?.trim().toLowerCase() === 'pi' && (kind === 'auth' || kind === 'provider_key_rejected');
}

/** Copy for {@link isPiSignInRejectedFailure}. "needs you to sign in" gives the turn its Sign-in action. */
export function localizePiSignInRejectedMessage(providerLabel?: string): string {
    const label = providerLabel?.trim();
    if (label) {
        return nls.localize(
            'qaap/agentFailure/piSignInRejected',
            'Pi needs you to sign in again: {0} refused its sign-in. Sign in from the agent chip, then retry.',
            label,
        );
    }
    return nls.localize(
        'qaap/agentFailure/piSignInRejectedAnyProvider',
        'Pi needs you to sign in again: the provider refused its sign-in. Sign in from the agent chip, then retry.',
    );
}

export interface QaapAgentFailedToolContext {
    readonly name: string;
    readonly args?: string;
    readonly result?: string;
    readonly exitCode?: number;
}

export interface QaapAgentTurnFailureOptions {
    readonly log?: string;
    readonly state?: QaapAgentTurnFailureState;
    readonly exitCode?: number;
    readonly agentMessage?: Pick<QaapAgentMessageDTO, 'segments' | 'traceEvents' | 'role' | 'content'>;
    /** Harness of the turn: a key error of a sign-in harness (every one but QAIQ) asks for sign-in. */
    readonly agentId?: string;
    /** The silent-start cut ran and no other free model was left to take the turn. */
    readonly freeModelsExhausted?: boolean;
}

function parseExitCodeFromToolResult(result: string | undefined): number | undefined {
    if (!result?.trim()) {
        return undefined;
    }
    const match = /(?:exit(?:\s+code)?|code)\s*[:=]?\s*(\d+)/i.exec(result)
        ?? /exited with (?:code )?(\d+)/i.exec(result);
    if (!match) {
        return undefined;
    }
    const code = Number(match[1]);
    return Number.isFinite(code) ? code : undefined;
}

function isFailedToolSegment(
    segment: { readonly name?: string; readonly finished?: boolean; readonly result?: string },
): boolean {
    if (!segment.finished) {
        return false;
    }
    // A tool that finished without a result told us nothing; it is not evidence of failure.
    const result = segment.result?.trim() ?? '';
    if (!result) {
        return false;
    }
    return isAgentToolResultFailure(result, { toolName: segment.name }) || isTranscriptErrorOutput(result);
}

/**
 * The tool to blame for a turn failure — only when a failed tool call was the agent's LAST step
 * before it died. A failure the agent moved past (another tool, or a reply) is not the cause.
 */
export function extractLastFailedToolFromMessage(
    message: Pick<QaapAgentMessageDTO, 'segments' | 'traceEvents' | 'role' | 'content'> | undefined,
): QaapAgentFailedToolContext | undefined {
    if (!message || message.role !== 'agent') {
        return undefined;
    }
    const segments = resolveAgentMessageSegments(message);
    for (let index = segments.length - 1; index >= 0; index--) {
        const segment = segments[index];
        if (segment.type === 'thinking' || (segment.type === 'text' && !segment.content.trim())) {
            continue;
        }
        if (segment.type !== 'tool' || !isFailedToolSegment(segment)) {
            return undefined;
        }
        const result = segment.result?.trim() ?? '';
        return {
            name: segment.name,
            args: segment.args,
            result: result || undefined,
            exitCode: parseExitCodeFromToolResult(result),
        };
    }
    return undefined;
}

/** Technical body for failure details — prefers persisted content, then failed tool stdout/stderr. */
export function resolveAgentTurnFailureTechnicalContent(
    message: Pick<QaapAgentMessageDTO, 'content' | 'segments' | 'traceEvents' | 'role' | 'error'> | undefined,
    log?: string,
): string | undefined {
    const persisted = message?.content?.trim();
    const summary = message?.error?.trim();
    if (persisted && persisted !== summary) {
        return persisted;
    }
    const failedTool = extractLastFailedToolFromMessage(message);
    if (failedTool?.result?.trim()) {
        return failedTool.result;
    }
    const trimmedLog = log?.trim();
    return trimmedLog || undefined;
}

/**
 * User-facing turn failure — prefers product copy derived from agent logs over exit codes.
 */
/**
 * Gemini CLI signed in with a personal Google account on the free "Gemini Code Assist for
 * individuals" tier, which Google no longer serves to this client (`IneligibleTierError`,
 * `UNSUPPORTED_CLIENT`). The sign-in worked; a new sign-in or Retry cannot fix it.
 */
const GEMINI_INELIGIBLE_TIER_PATTERN = /\bIneligibleTierError\b|\bUNSUPPORTED_CLIENT\b[\s\S]{0,200}\bGemini Code Assist\b|\bno longer supported for Gemini Code Assist for individuals\b/i;

export function isGeminiIneligibleTierText(text: string | undefined): boolean {
    return !!text && GEMINI_INELIGIBLE_TIER_PATTERN.test(text);
}

export function localizeGeminiIneligibleTierMessage(): string {
    return nls.localize(
        'qaap/agentFailure/geminiIneligibleTier',
        'Google no longer serves Gemini CLI to personal Google accounts ("Gemini Code Assist for individuals"), so signing in again will not fix this. The Antigravity harness runs on Google\'s Antigravity CLI (agy): if this still appears, the host is running the old Gemini CLI, so reconnect Antigravity from Settings → Harness. You can also pick another agent in the composer.',
    );
}

/** The agent's visible reply when it is a limit notice ({@link isAgentLimitNoticeReply}), cleaned of its glyph. */
function resolveAgentLimitNoticeReply(agentMessage: QaapAgentTurnFailureOptions['agentMessage']): string | undefined {
    if (!agentMessage) {
        return undefined;
    }
    const texts = [agentMessage.content, ...resolveAgentMessageSegments(agentMessage)
        .map(segment => segment.type === 'text' ? segment.content : undefined)];
    for (const text of texts) {
        const trimmed = text?.trim();
        if (trimmed && isAgentLimitNoticeReply(trimmed)) {
            return trimmed.replace(LIMIT_NOTICE_LEADING_NOISE, '').trim();
        }
    }
    return undefined;
}

export function resolveAgentTurnFailureMessage(
    log: string | undefined,
    options?: QaapAgentTurnFailureOptions | string,
): string {
    const resolvedOptions: QaapAgentTurnFailureOptions = typeof options === 'string'
        ? { state: 'failed' }
        : (options ?? { state: 'failed' });
    const evidence = collectAgentFailureEvidence(log);
    // The runner refused to spawn QAIQ (no key for its provider): its line is already the product copy.
    const keyMissing = evidence.plainLines.find(line => STORED_PROVIDER_KEY_MISSING.test(line));
    if (keyMissing) {
        return keyMissing;
    }
    if (isGeminiIneligibleTierText(agentFailureEvidenceText(evidence) || log)) {
        return localizeGeminiIneligibleTierMessage();
    }
    const freeModelSilent = RUNNER_FREE_MODEL_SILENT_LINE.exec(evidence.plainLines.join('\n'));
    if (freeModelSilent && resolvedOptions.freeModelsExhausted) {
        return nls.localize(
            'qaap/agentFailure/freeModelSilentExhausted',
            'The free model did not respond within {0}s, and no other free model could take the turn. Pick another model to continue.',
            freeModelSilent[1],
        );
    }
    if (freeModelSilent) {
        return nls.localize(
            'qaap/agentFailure/freeModelSilent',
            'The free model did not respond within {0}s — trying another free model.',
            freeModelSilent[1],
        );
    }
    let kind: QaapAgentFailureKind | undefined;
    const idleTimeout = RUNNER_IDLE_TIMEOUT_LINE.exec(evidence.plainLines.join('\n'));
    if (idleTimeout) {
        // A CLI stuck retrying a rate limit or an exhausted quota goes quiet too: name the provider
        // limit, not the timer that stopped it. Otherwise the idle line is the reason.
        kind = classifyIdleUsageLimitEvidence(evidence);
        if (!kind) {
            return localizeAgentTurnTimeoutMessage('idle', Number(idleTimeout[1]) / 60);
        }
    } else {
        kind = classifyAgentFailureEvidence(evidence);
    }
    if (isAgentBillingFailureKind(kind)) {
        return localizeAgentBillingFailureMessage(classifyBillingFailureText(agentFailureEvidenceText(evidence)) ?? { kind });
    }
    if (isPiSignInRejectedFailure(resolvedOptions.agentId, kind)) {
        return localizePiSignInRejectedMessage(detectAgentFailureProviderLabel(agentFailureEvidenceText(evidence)));
    }
    const challengeOptions = resolvedOptions.agentId ? { agentId: resolvedOptions.agentId } : undefined;
    if (kind === 'auth') {
        return localizeAgentAuthFailureMessage(extractAgentAuthLoginChallenge(agentFailureEvidenceText(evidence), challengeOptions));
    }
    if (isProviderKeyFailureKind(kind)) {
        return localizeAgentFailureMessage(kind!, detectAgentFailureProviderLabel(agentFailureEvidenceText(evidence)));
    }
    if (kind === 'quota' || kind === 'rate_limit') {
        // Prefer the provider's concrete line (incl. "Resets in …") over generic copy.
        const hint = extractAgentLogFailureHint(log);
        if (hint && detectAgentFailureKind(hint) === kind) {
            return hint.replace(/^Error:\s*/i, '').trim();
        }
        // A plain notice such as "⚠ Individual quota reached … Resets in 108h4m27s." has no "Error:" prefix
        // for the hint extractor: keep the CLI's line so the card shows when the limit lifts.
        const limitNotice = findAgentLimitNoticeWithReset([...evidence.errorRecords, ...evidence.plainLines]);
        if (limitNotice) {
            return limitNotice;
        }
        return localizeAgentFailureMessage(kind);
    }
    if (kind === 'model_unavailable') {
        const evidenceText = agentFailureEvidenceText(evidence);
        if (isRetiredModelFailureText(evidenceText)) {
            return localizeRetiredModelMessage(extractRetiredModelId(evidenceText));
        }
        // "Issue with the selected model (X)" is the provider refusing X, most often over the key:
        // say so and name the model instead of the generic "model unavailable".
        const model = extractSelectedModelAccessFailure(agentFailureEvidenceText(evidence));
        if (model) {
            return localizeProviderModelAccessMessage(model);
        }
    }
    if (kind === 'provider_rejected') {
        return localizeProviderRejectedMessage(extractAgentFailureProviderName(agentFailureEvidenceText(evidence)));
    }
    if (kind) {
        return localizeAgentFailureMessage(kind);
    }
    // Nothing in the log explains the exit, but the agent's own reply is a limit notice (the CLI printed it
    // as its answer, then died): report the limit, never "The agent stopped unexpectedly".
    const limitReply = resolveAgentLimitNoticeReply(resolvedOptions.agentMessage);
    if (limitReply) {
        return limitReply;
    }
    const failedTool = extractLastFailedToolFromMessage(resolvedOptions.agentMessage);
    const logHint = extractAgentLogFailureHint(log);
    if (logHint && !isHintFromRecoveredTool(logHint, resolvedOptions.agentMessage, failedTool)) {
        return nls.localize(
            'qaap/agentFailure/logHint',
            'The agent hit an error: {0}',
            logHint,
        );
    }
    if (failedTool) {
        const toolLog = failedTool.result;
        // Tool output is the workspace talking, not the agent CLI: a 403 from `curl` or a 429
        // from the npm registry is a failed command, not a sign-in or model quota problem.
        // Only a missing agent CLI (the agent shelling out to itself) keeps its setup copy.
        if (detectAgentFailureKind(toolLog) === 'cli_missing') {
            return localizeAgentFailureMessage('cli_missing');
        }
        const toolHint = extractAgentLogFailureHint(toolLog);
        if (toolHint) {
            return nls.localize(
                'qaap/agentFailure/toolFailedWithHint',
                '{0} failed: {1}',
                failedTool.name,
                toolHint,
            );
        }
        const exitCode = failedTool.exitCode ?? resolvedOptions.exitCode;
        if (exitCode !== undefined && exitCode !== 0) {
            return nls.localize(
                'qaap/agentFailure/toolExitCode',
                '{0} exited with code {1}.',
                failedTool.name,
                exitCode,
            );
        }
        return nls.localize(
            'qaap/agentFailure/toolFailedGeneric',
            '{0} did not complete successfully.',
            failedTool.name,
        );
    }
    if (resolvedOptions.state) {
        return localizeGenericAgentFailureMessage(resolvedOptions.state, resolvedOptions.exitCode);
    }
    if (typeof options === 'string') {
        return formatStoredAgentFailureMessage(options) || options;
    }
    return localizeGenericAgentFailureMessage('failed', resolvedOptions.exitCode);
}

/**
 * Plain-text CLIs interleave tool output with their own stderr, so an `npm error` line in the log
 * may be from a command the agent already moved past. Such a hint is not why the turn died.
 */
function isHintFromRecoveredTool(
    hint: string,
    message: Pick<QaapAgentMessageDTO, 'segments' | 'traceEvents' | 'role' | 'content'> | undefined,
    terminalFailedTool: QaapAgentFailedToolContext | undefined,
): boolean {
    if (!message || message.role !== 'agent') {
        return false;
    }
    const needle = hint.replace(/…$/, '').slice(0, 80);
    if (!needle || terminalFailedTool?.result?.includes(needle)) {
        return false;
    }
    return resolveAgentMessageSegments(message)
        .some(segment => segment.type === 'tool' && !!segment.result?.includes(needle));
}

/** The short reasons a failed turn is reduced to in rows and card titles. */
export type QaapAgentFailureReasonKind =
    | 'stopped'
    | 'timeout'
    | 'sign_in'
    | 'command_failed'
    | 'usage_limit'
    | 'rate_limit'
    | 'model'
    | 'agent_setup'
    | 'network'
    /** The provider has no API key for the agent (refused before the agent ran). */
    | 'api_key'
    /** The provider rejected access to the model (key, credits or provider privacy settings). */
    | 'model_access'
    | 'provider_key'
    | 'provider_policy'
    /** The provider rejected this request (its own error, not the key or the model's name). */
    | 'provider_rejected'
    /** The harness's provider account has no credits left (signed in, not a sign-in problem). */
    | 'credits_exhausted'
    /** The provider account has the selected model switched off. */
    | 'model_access_disabled';

export interface QaapAgentFailureReason {
    readonly kind: QaapAgentFailureReasonKind;
    /** Short localized reason, e.g. "Timed out" or "A command failed". */
    readonly label: string;
    /** The full persisted message (localized where we own the copy) for a "Details" affordance. */
    readonly detail?: string;
    /** The turn was cut short (timeout pause, restart): offer Continue rather than Retry. */
    readonly interrupted: boolean;
}

export interface QaapAgentFailureReasonOptions {
    /** Agent display name for "Sign in to {agent}"; without it the label reads "Sign in required". */
    readonly agentLabel?: string;
}

/**
 * Persisted copy that names a tool which was the turn's last, failed step. Provider lines in the
 * same shape (`Request failed: 429 quota exceeded`, persisted verbatim as a usage-limit hint) name
 * an HTTP step, not a tool, so those words are excluded.
 */
const STORED_TOOL_FAILURE = /^(?!(?:Process|Agent|Request|Fetch|Connection|Upload|Download|Authentication|Login)\b)[\w.:/-]+ (?:failed: |exited with code -?\d+\.?$|did not complete successfully\.?$)/;
/** CLI envelopes that end a run after repeated tool failures. */
const REPEATED_TOOL_FAILURE = /\brepeated tool failures\b|\bfailed \d+ times with\b/i;

function classifyStoredAgentFailure(error: string): QaapAgentFailureReasonKind {
    if (isStoredAgentTurnTimeout(error)) {
        return 'timeout';
    }
    if (STORED_TOOL_FAILURE.test(error) || REPEATED_TOOL_FAILURE.test(error)) {
        return 'command_failed';
    }
    // Before the sign-in wording: an account without credits is signed in.
    if (matchesAny(error, MODEL_ACCESS_DISABLED_PATTERNS)) {
        return 'model_access_disabled';
    }
    if (matchesAny(error, CREDITS_EXHAUSTED_PATTERNS)) {
        return 'credits_exhausted';
    }
    if (/needs you to sign in|sign in required/i.test(error)) {
        return 'sign_in';
    }
    if (STORED_PROVIDER_KEY_MISSING.test(error)) {
        return 'api_key';
    }
    if (STORED_PROVIDER_REJECTED.test(error)) {
        return 'provider_rejected';
    }
    if (STORED_PROVIDER_KEY_REJECTED.test(error)) {
        return 'provider_key';
    }
    // The raw CLI 404 only when nothing more specific (a provider key/credits/policy check) explains it.
    if (STORED_MODEL_ACCESS_DENIED.test(error)
        || (extractSelectedModelAccessFailure(error) && detectAgentFailureKind(error) === 'model_unavailable')) {
        return 'model_access';
    }
    switch (detectAgentFailureKind(error)) {
        case 'auth':
            return 'sign_in';
        case 'quota':
        case 'provider_credits':
        case 'provider_free_limit':
            return 'usage_limit';
        case 'rate_limit':
            return 'rate_limit';
        case 'provider_key_rejected':
            return 'provider_key';
        case 'provider_data_policy':
            return 'provider_policy';
        case 'provider_rejected':
            return 'provider_rejected';
        case 'credits_exhausted':
            return 'credits_exhausted';
        case 'model_access_disabled':
            return 'model_access_disabled';
        case 'model_unavailable':
        case 'tool_unsupported':
            return 'model';
        case 'cli_missing':
            return 'agent_setup';
        case 'timeout':
            return 'timeout';
        case 'network':
            return 'network';
        default:
            return 'stopped';
    }
}

function localizeUsageLimitReasonLabel(sample: string, agentLabel: string | undefined): string {
    if (!isAgentUsageLimitText(sample)) {
        return nls.localize('qaap/mobileProjects/transcriptQuotaReached', 'Quota reached');
    }
    const reset = extractAgentUsageLimitResetText(sample);
    if (agentLabel && reset) {
        return nls.localize('qaap/agentFailure/reasonUsageLimitAgentReset', '{0} usage limit reached — resets {1}', agentLabel, reset);
    }
    if (agentLabel) {
        return nls.localize('qaap/agentFailure/reasonUsageLimitAgent', '{0} usage limit reached', agentLabel);
    }
    if (reset) {
        return nls.localize('qaap/agentFailure/reasonUsageLimitReset', 'Usage limit reached — resets {0}', reset);
    }
    return nls.localize('qaap/agentFailure/reasonUsageLimit', 'Usage limit reached');
}

function localizeAgentFailureReasonLabel(
    kind: QaapAgentFailureReasonKind,
    sample: string,
    options?: QaapAgentFailureReasonOptions,
): string {
    switch (kind) {
        case 'timeout':
            return nls.localize('qaap/agentFailure/reasonTimeout', 'Timed out');
        case 'sign_in': {
            const agentLabel = options?.agentLabel?.trim();
            return agentLabel
                ? nls.localize('qaap/agentFailure/reasonSignInTo', 'Sign in to {0}', agentLabel)
                : nls.localize('qaap/mobileProjects/transcriptSignInRequired', 'Sign in required');
        }
        case 'command_failed':
            return nls.localize('qaap/agentFailure/reasonCommandFailed', 'A command failed');
        case 'usage_limit':
            return localizeUsageLimitReasonLabel(sample, options?.agentLabel?.trim() || undefined);
        case 'rate_limit':
            return nls.localize('qaap/agentFailure/reasonRateLimited', 'Rate limited — try again in a moment');
        case 'model':
            return nls.localize('qaap/agentFailure/reasonModelUnavailable', 'Model unavailable');
        case 'agent_setup':
            return nls.localize('qaap/mobileProjects/transcriptAgentCliMissing', 'Agent CLI missing');
        case 'network':
            return nls.localize('qaap/agentFailure/reasonNetwork', 'Could not reach the model provider');
        case 'api_key':
            return nls.localize('qaap/agentFailure/reasonApiKeyMissing', 'Connect a harness');
        case 'model_access':
            return nls.localize('qaap/agentFailure/reasonModelAccessDenied', 'Model access denied');
        case 'provider_key':
            return nls.localize('qaap/agentFailure/reasonProviderKey', 'Provider rejected the key');
        case 'provider_policy':
            return nls.localize('qaap/agentFailure/reasonProviderPolicy', 'Blocked by provider settings');
        case 'provider_rejected':
            return nls.localize('qaap/agentFailure/reasonProviderRejected', 'Model provider rejected the request');
        case 'credits_exhausted': {
            const provider = detectBillingProviderLabel(sample, CREDITS_EXHAUSTED_PATTERNS);
            return provider
                ? nls.localize('qaap/agentFailure/reasonCreditsExhaustedProvider', 'No {0} credits left', provider)
                : nls.localize('qaap/agentFailure/reasonCreditsExhausted', 'No credits left');
        }
        case 'model_access_disabled':
            return nls.localize('qaap/agentFailure/reasonModelAccessDisabled', 'Model access disabled');
        case 'stopped':
        default:
            return nls.localize('qaap/agentFailure/reasonStopped', 'The agent stopped unexpectedly');
    }
}

/**
 * Reduce a persisted turn failure (`message.error`) to one short localized reason, keeping the
 * full message as {@link QaapAgentFailureReason.detail}. `undefined` only for an empty error.
 */
export function describeAgentTurnFailure(
    error: string | undefined,
    options?: QaapAgentFailureReasonOptions,
): QaapAgentFailureReason | undefined {
    const sample = error?.trim();
    if (!sample) {
        return undefined;
    }
    const kind = classifyStoredAgentFailure(sample);
    const label = localizeAgentFailureReasonLabel(kind, sample, options);
    const formatted = formatStoredAgentFailureMessage(sample);
    return {
        kind,
        label,
        ...(formatted && formatted !== label ? { detail: formatted } : {}),
        interrupted: isAgentTurnInterruptedError(sample),
    };
}

/**
 * Short, user-facing cause for a persisted turn failure (`message.error`): one of the reasons in
 * {@link QaapAgentFailureReasonKind}, e.g. "Sign in required" or "A command failed". Returns
 * `undefined` only when there is no error. Use {@link describeAgentTurnFailure} for the detail.
 */
export function localizeAgentFailureShortReason(
    error: string | undefined,
    options?: QaapAgentFailureReasonOptions,
): string | undefined {
    return describeAgentTurnFailure(error, options)?.label;
}
