// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentTask, QaapCreateAgentTaskQaiqModel } from './qaap-agent-task';
import type { QaapAgentModelFallbackReason } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    agentSupportsModelPicker,
    curatedOpenRouterFallbackRank,
    isExcludedOpenRouterModelSlug,
    isFreeAgentModel,
    orderFreeModelsByTrust,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-model-selection';
import {
    agentUsesNativeModelCatalog,
    agentUsesSettingsModelCatalog,
    listStaticNativeAgentModels,
} from './qaap-agent-native-model-catalog';
import { isOpenCodeFreeModelId } from '@theia/qaap-shared-core/lib/common/qaap-opencode-model-catalog';
import {
    findQaiqByokProvider,
    type QaapQaiqByokProviderDescriptor,
} from '@theia/qaap-shared-core/lib/common/qaap-qaiq-byok-provider-registry';
import { detectAgentFailureKind, type QaapAgentFailureKind } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import {
    agentTurnLooksLikeToolCallEmittedAsText,
    looksLikeToolCallJsonText,
    qaiqModelSupportsToolCalls,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-support';
import {
    traceEventsToSegments,
    type QaapTranscriptTraceEventDTO,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-model';

/** Max alternate models to try after the first pick fails (inclusive of the original). */
export const MAX_AGENT_MODEL_FALLBACK_ATTEMPTS = 4;

/**
 * Failure kinds that belong to the user's account rather than to the model: every model of the
 * agent runs on the same key and the same plan, so a fallback would fail the same way. Shared by
 * the conversation path ({@link agentTurnQualifiesForModelFallback}) and the standalone task path.
 */
export const AGENT_ACCOUNT_LEVEL_FAILURE_KINDS: ReadonlySet<QaapAgentFailureKind> = new Set<QaapAgentFailureKind>([
    'auth',
    'quota',
    'provider_key_rejected',
    'provider_credits',
    'provider_free_limit',
    // The harness's provider account has no credits / the model switched off: the user picks another model.
    'credits_exhausted',
    'model_access_disabled',
    'cli_missing',
]);

/**
 * Canonical id of a model for "is this the same model?": case-insensitive, without the OpenRouter `~`
 * alias and without the `openrouter/` provider prefix, so `openrouter/x:free`, `~x:free` and `x:free`
 * are one model. The vendor is not part of identity: a fallback chain is per agent, and the same slug
 * can arrive tagged with different vendors (the composer's `openrouter` vs the slug's own org).
 * The key namespace is fixed to `openrouter/` so existing key values stay stable.
 */
export function normalizeAgentModelId(modelId: string): string {
    let id = modelId.trim().toLowerCase();
    if (id.startsWith('~')) {
        id = id.slice(1);
    }
    if (id.startsWith('openrouter/')) {
        id = id.slice('openrouter/'.length);
    }
    return id;
}

/** Identity key of a model in fallback chains: one fixed namespace plus the normalized id (see {@link normalizeAgentModelId}). */
export function agentModelKey(model: QaapCreateAgentTaskQaiqModel | undefined): string | undefined {
    const modelId = model?.modelId ? normalizeAgentModelId(model.modelId) : '';
    return modelId ? `openrouter/${modelId}` : undefined;
}

function optionToAgentModel(option: {
    readonly provider: QaapCreateAgentTaskQaiqModel['provider'];
    readonly vendor: string;
    readonly modelId: string;
}): QaapCreateAgentTaskQaiqModel {
    return {
        provider: option.provider,
        vendor: option.vendor,
        modelId: option.modelId,
    };
}

function modelsFromByokDescriptor(descriptor: QaapQaiqByokProviderDescriptor): QaapCreateAgentTaskQaiqModel[] {
    const fallback = descriptor.fallbackModels ?? [];
    return fallback.map(modelId => optionToAgentModel({
        provider: descriptor.provider,
        vendor: descriptor.vendor,
        modelId,
    }));
}

/** Free-model rule shared with the composer (Paid badge, paid-send confirmation); see the shared module. */
export { isFreeAgentModel };

/**
 * Ordered model candidates for one agent — current pick first, then fallbacks. Native catalogs prefer
 * the models the owner's CLI reports (`discoveredModels`, when there are any) over the curated list,
 * ordering verified multi-provider OpenRouter free models ahead of raw alphabetical `:free` slugs so
 * the capped fallback ladder does not spend all attempts on one alphabetical band or upstream pool.
 */
export function buildAgentModelFallbackChain(
    agentId: string,
    current: QaapCreateAgentTaskQaiqModel | undefined,
    discoveredModels?: readonly QaapCreateAgentTaskQaiqModel[],
): readonly QaapCreateAgentTaskQaiqModel[] {
    const normalized = agentId.trim().toLowerCase();
    let candidates: QaapCreateAgentTaskQaiqModel[] = [];
    if (agentUsesSettingsModelCatalog(normalized)) {
        const vendor = current?.vendor?.trim().toLowerCase() ?? 'openrouter';
        const descriptor = findQaiqByokProvider(vendor);
        if (descriptor) {
            candidates = modelsFromByokDescriptor(descriptor);
        }
    } else if (agentUsesNativeModelCatalog(normalized)) {
        candidates = discoveredModels?.length
            ? [...discoveredModels].sort((a, b) => curatedOpenRouterFallbackRank(a.modelId) - curatedOpenRouterFallbackRank(b.modelId))
            : listStaticNativeAgentModels(normalized).map(optionToAgentModel);
    }
    const chain: QaapCreateAgentTaskQaiqModel[] = [];
    const seen = new Set<string>();
    const push = (model: QaapCreateAgentTaskQaiqModel | undefined): void => {
        const key = agentModelKey(model);
        if (!model || !key || seen.has(key)) {
            return;
        }
        seen.add(key);
        chain.push(model);
    };
    push(current);
    // Policy (every harness): an automatic fallback only moves a free model to another free model. A paid
    // pick never falls back (its failure card is shown instead), and a paid model is never a fallback target.
    if (current && !isFreeAgentModel(current)) {
        return chain;
    }
    // The trusted free model (OpenCode `big-pickle`) is tried before the rest, which keep their catalog order.
    for (const model of orderFreeModelsByTrust(candidates)) {
        // Confirmed tool-less or excluded models can never carry an agent turn — skip them as fallbacks.
        if (qaiqModelSupportsToolCalls(model.modelId) === false || isExcludedOpenRouterModelSlug(model.modelId) || !isFreeAgentModel(model)) {
            continue;
        }
        push(model);
    }
    return chain.slice(0, MAX_AGENT_MODEL_FALLBACK_ATTEMPTS);
}

/**
 * The free OpenCode model the CLI itself suggested for an id it did not find, if any is still untried: the
 * suggestions come from the binary that runs the tasks, so they beat any catalog the backend listed (see
 * {@link opencodeSuggestedModelIds}). Same policy as the chain: a paid pick never falls back, a suggestion is
 * only taken when it is free, and a model confirmed tool-less is skipped.
 */
function untriedSuggestedOpencodeModel(
    agentId: string,
    current: QaapCreateAgentTaskQaiqModel | undefined,
    triedModelKeys: ReadonlySet<string>,
    suggestedModelIds: readonly string[] | undefined,
): QaapCreateAgentTaskQaiqModel | undefined {
    if (!suggestedModelIds?.length || agentId.trim().toLowerCase() !== OPENCODE_AGENT_ID || (current && !isFreeAgentModel(current))) {
        return undefined;
    }
    for (const modelId of suggestedModelIds) {
        const candidate: QaapCreateAgentTaskQaiqModel = { provider: 'openai', vendor: OPENCODE_AGENT_ID, modelId };
        const key = agentModelKey(candidate);
        if (key && !triedModelKeys.has(key) && isOpenCodeFreeModelId(modelId) && qaiqModelSupportsToolCalls(modelId) !== false) {
            return candidate;
        }
    }
    return undefined;
}

/**
 * Next untried model in the chain, or undefined when the chain is exhausted. `suggestedModelIds` are the ids OpenCode
 * proposed in its own "Model not found" error (see {@link opencodeSuggestedModelIds}); they are tried first.
 */
export function resolveNextFallbackAgentModel(
    agentId: string,
    current: QaapCreateAgentTaskQaiqModel | undefined,
    triedModelKeys: ReadonlySet<string>,
    discoveredModels?: readonly QaapCreateAgentTaskQaiqModel[],
    suggestedModelIds?: readonly string[],
): QaapCreateAgentTaskQaiqModel | undefined {
    const suggested = untriedSuggestedOpencodeModel(agentId, current, triedModelKeys, suggestedModelIds);
    if (suggested) {
        return suggested;
    }
    const chain = buildAgentModelFallbackChain(agentId, current, discoveredModels);
    for (const model of chain) {
        const key = agentModelKey(model);
        if (key && !triedModelKeys.has(key)) {
            return model;
        }
    }
    return undefined;
}

/** The `**Error:** ...` notice the stream parsers append to a turn that ended with a provider error. */
const PROVIDER_ERROR_NOTICE = /\n*\*\*Error:\*\*[\s\S]*$/;

/** The text of a turn without its provider error notice: what the agent actually answered. */
function withoutProviderErrorNotice(text: string | undefined): string {
    return (text ?? '').replace(PROVIDER_ERROR_NOTICE, '').trim();
}

interface FallbackClassifierSegment {
    readonly type: string;
    readonly content?: string;
    readonly result?: string;
    readonly finished?: boolean;
}

interface FallbackClassifierMessage {
    readonly content?: string;
    readonly segments?: readonly FallbackClassifierSegment[];
    readonly traceEvents?: readonly QaapTranscriptTraceEventDTO[];
}

function resolveClassifierSegments(agentMessage: FallbackClassifierMessage): readonly FallbackClassifierSegment[] {
    if (agentMessage.segments?.length) {
        return agentMessage.segments;
    }
    return agentMessage.traceEvents?.length ? traceEventsToSegments(agentMessage.traceEvents) : [];
}

/**
 * True when a failed turn produced no user-visible agent answer worth keeping. A provider error that the
 * parser printed as its notice is not an answer: a turn that only carried the error has no output.
 */
export function agentTurnHasRetryableEmptyOutput(
    agentMessage: FallbackClassifierMessage | undefined,
): boolean {
    if (!agentMessage) {
        return true;
    }
    const segments = resolveClassifierSegments(agentMessage);
    if (segments.length) {
        const hasText = segments.some(
            segment => segment.type === 'text' && !!withoutProviderErrorNotice(segment.content),
        );
        const hasFinishedTool = segments.some(
            segment => segment.type === 'tool' && segment.finished,
        );
        return !hasText && !hasFinishedTool;
    }
    return !withoutProviderErrorNotice(agentMessage.content);
}

function collectAgentMessageDetails(agentMessage: FallbackClassifierMessage): string {
    return [
        agentMessage.content,
        ...resolveClassifierSegments(agentMessage).flatMap(segment => [segment.content, segment.result]),
    ].filter((value): value is string => typeof value === 'string' && value.length > 0).join('\n');
}

/**
 * True when a provider explicitly reports exhausted credits/quota.
 * Used for classification / inbox lanes — Work Hub no longer auto-retries
 * quota by silently switching model/effort (Antigravity encodes effort in
 * the model label). The failure dialog asks the user to pick another model.
 */
export function agentTurnHasRetryableQuotaFailure(
    agentMessage: FallbackClassifierMessage | undefined,
): boolean {
    if (!agentMessage) {
        return false;
    }
    return detectAgentFailureKind(collectAgentMessageDetails(agentMessage)) === 'quota';
}

/**
 * True when the provider reports the selected model no longer exists or is inaccessible
 * (decommissioned free-tier models are common on OpenRouter). Same reasoning as quota:
 * repeating the SAME model cannot help — the next curated model is the only way forward,
 * even when the turn already produced partial work.
 */
export function agentTurnHasRetryableModelFailure(
    agentMessage: FallbackClassifierMessage | undefined,
): boolean {
    if (!agentMessage) {
        return false;
    }
    return detectAgentFailureKind(collectAgentMessageDetails(agentMessage)) === 'model_unavailable';
}

/**
 * True when the turn shows the selected model cannot drive tools: either the provider said so
 * explicitly ("No endpoints found that support tool use"), or the turn "succeeded" by emitting
 * tool-call-shaped JSON as plain text without running a single tool (models without native
 * function calling). Retrying the SAME model cannot help — only a tool-capable fallback can.
 */
export function agentTurnHasRetryableToolSupportFailure(
    agentMessage: FallbackClassifierMessage | undefined,
): boolean {
    if (!agentMessage) {
        return false;
    }
    if (detectAgentFailureKind(collectAgentMessageDetails(agentMessage)) === 'tool_unsupported') {
        return true;
    }
    const segments = resolveClassifierSegments(agentMessage);
    if (segments.length) {
        return agentTurnLooksLikeToolCallEmittedAsText(segments);
    }
    return looksLikeToolCallJsonText(agentMessage.content);
}

/**
 * OpenCode's `UnknownError` / "Unexpected server error": its free gateway failing server-side for that model
 * (Dec 2026: `ling-3.0-flash-fin-free` and `mimo-v2.5-free` answered it in ~8 s). `opencode run` exits 0 after it, so the
 * text is the only signal. It is the model's route that failed, not the user's account, so the next free model can help.
 */
const OPENCODE_SERVER_ERROR = /\bUnknownError\b|\bUnexpected server error\b/i;

/**
 * OpenCode's "model not found" for an id its gateway no longer serves (staging, 3 Dec 2026:
 * `ProviderModelNotFoundError: Model not found: opencode/beam-free`). The id is wrong, not the account, so the next
 * model of the chain can take the turn. It also reads as `model_unavailable` in the failure classifier.
 */
const OPENCODE_MODEL_NOT_FOUND = /\bProviderModelNotFoundError\b|\bModel not found: opencode\//i;

/**
 * True when `text` reports an OpenCode error that is about the model, not the account: its server-side model error
 * (see {@link OPENCODE_SERVER_ERROR}) or a model id it does not serve (see {@link OPENCODE_MODEL_NOT_FOUND}).
 */
export function isOpencodeServerErrorText(text: string | undefined): boolean {
    return !!text && (OPENCODE_SERVER_ERROR.test(text) || OPENCODE_MODEL_NOT_FOUND.test(text));
}

/** The suggestion list of OpenCode's "model not found" error: `… Did you mean: a, b, c?` (ends at the `?`, a quote or the line). */
const OPENCODE_DID_YOU_MEAN = /Did you mean:\s*([^?\n"\\]+)\?/gi;

/** A bare OpenCode model id as the error prints it (`mimo-v2.6-flash-free`). */
const OPENCODE_BARE_MODEL_ID = /^[a-z0-9][a-z0-9._-]*$/i;

/**
 * The model ids OpenCode itself suggested when it answered "Model not found" (staging, 3 Dec 2026:
 * `ProviderModelNotFoundError: Model not found: opencode/mimo-v2.5-free. Did you mean: mimo-v2.6-flash-free,
 * deepseek-v4.1-flash-free, flint-40b-free?`), as `opencode/<id>`, in the order the CLI printed them. That list comes from the
 * binary that runs the tasks, so it is the authority on what the gateway serves, whatever the backend's own listing
 * says. Ids of another provider are dropped. Empty when the text has no such error. The last suggestion list wins.
 */
export function opencodeSuggestedModelIds(text: string | undefined): readonly string[] {
    if (!text || !OPENCODE_MODEL_NOT_FOUND.test(text)) {
        return [];
    }
    const lists = [...text.matchAll(OPENCODE_DID_YOU_MEAN)];
    const raw = lists.length > 0 ? lists[lists.length - 1][1] : '';
    const ids: string[] = [];
    for (const part of raw.split(',')) {
        const bare = part.trim().replace(/^opencode\//i, '');
        const modelId = `opencode/${bare}`;
        if (OPENCODE_BARE_MODEL_ID.test(bare) && !ids.some(id => id.toLowerCase() === modelId.toLowerCase())) {
            ids.push(modelId);
        }
    }
    return ids;
}

/** {@link opencodeSuggestedModelIds} for a turn's own text and tool output (a conversation turn's evidence). */
export function agentTurnOpencodeSuggestedModelIds(agentMessage: QaapAgentModelFallbackEvidence | undefined): readonly string[] {
    return agentMessage ? opencodeSuggestedModelIds(collectAgentMessageDetails(agentMessage)) : [];
}

/**
 * OpenCode's free-tier usage limit for the model a turn asked for ("AI_APICallError: Free usage limit reached.
 * Subscribe to OpenCode Go …"). Classified as `quota`, and read as a per-model limit by the fallback (see
 * {@link agentTurnQualifiesForModelFallback}): on staging the next free model answered right after it.
 */
const OPENCODE_FREE_USAGE_LIMIT = /\bfree\s+usage\s+limit\s+reached\b/i;

/** True when `text` reports OpenCode's free-tier usage limit (see {@link OPENCODE_FREE_USAGE_LIMIT}). */
export function isOpencodeFreeUsageLimitText(text: string | undefined): boolean {
    return !!text && OPENCODE_FREE_USAGE_LIMIT.test(text);
}

/** True when the turn's own text (not its tool results) reports OpenCode's free-tier usage limit. */
function agentTurnHasOpencodeFreeUsageLimit(agentMessage: QaapAgentModelFallbackEvidence | undefined): boolean {
    if (!agentMessage) {
        return false;
    }
    const texts = [
        agentMessage.content,
        ...(agentMessage.segments ?? []).filter(segment => segment.type === 'text').map(segment => segment.content),
    ];
    return texts.some(text => isOpencodeFreeUsageLimitText(text));
}

/**
 * The line the task runner writes when it cuts a free OpenCode run that printed no model event for the whole
 * first-output window (`qaap-opencode-silent-start-watch.ts`). The same text is read by the failure message.
 */
const FREE_MODEL_STALL_LOG_LINE = /^\[qaap\] The free model did not respond within \d+s\b/m;

/**
 * True when the task log carries the silent-start cut. The CLI's stderr retry chatter that sits in the same log
 * is not an answer, so the fallback decision must not read it as one (see {@link freeModelStallEvidence}).
 */
export function isOpencodeFreeModelStallLog(log: string | undefined): boolean {
    return !!log && FREE_MODEL_STALL_LOG_LINE.test(log);
}

/**
 * The evidence a silent-start cut gives the fallback decision: no answer at all. The backfill of the transcript
 * reads the CLI's stderr retry lines as text, which would read a stalled turn as answered and never move on.
 */
export function freeModelStallEvidence(): QaapAgentModelFallbackEvidence {
    return { content: '' };
}

/**
 * True when the turn's own text carries an OpenCode server-side model error (see {@link OPENCODE_SERVER_ERROR}).
 * Tool results are not read: a test run that prints the same words is the project's output, not the model's failure.
 */
export function agentTurnHasRetryableServerError(
    agentMessage: QaapAgentModelFallbackEvidence | undefined,
): boolean {
    if (!agentMessage) {
        return false;
    }
    const texts = [
        agentMessage.content,
        ...(agentMessage.segments ?? []).filter(segment => segment.type === 'text').map(segment => segment.content),
    ];
    return texts.some(text => isOpencodeServerErrorText(text));
}

/**
 * Why a settled turn is being re-run on another model, for the transcript notice: the selected model
 * was reported unavailable, or the turn produced no usable answer for any other reason.
 */
export function resolveAgentModelFallbackReason(
    agentMessage: QaapAgentModelFallbackEvidence | undefined,
): QaapAgentModelFallbackReason {
    return agentTurnHasRetryableModelFailure(agentMessage) ? 'model-unavailable' : 'turn-failed';
}

/** Agent output a fallback decision reads: a transcript message, or the parsed log of a task. */
export interface QaapAgentModelFallbackEvidence {
    readonly content?: string;
    readonly segments?: readonly {
        readonly type: string;
        readonly content?: string;
        readonly result?: string;
        readonly finished?: boolean;
    }[];
}

/**
 * Gate shared by every fallback decision: the agent has a model chain at all, and nothing proved
 * that the user's key (which every model of the agent shares) is what stopped the turn — a
 * pre-spawn refusal for a missing key, or a preflight verdict of a rejected key / no credits.
 */
export function agentTurnMayFallBackToAnotherModel(
    turnAgentId: string,
    task: Pick<QaapAgentTask, 'providerKeyVerdict' | 'preflightFailure'>,
): boolean {
    if (!agentSupportsModelPicker(turnAgentId)) {
        return false;
    }
    if (task.preflightFailure === 'provider_key_missing' || task.preflightFailure === 'sign_in_required') {
        return false;
    }
    return task.providerKeyVerdict !== 'key_rejected' && task.providerKeyVerdict !== 'no_credits';
}

/**
 * Whether a settled agent turn should be re-run on the next model of its agent's fallback chain.
 * One contract for every caller — conversation turns (imperative and turn-graph) and standalone
 * tasks — so the paths cannot drift:
 * - only agents with a model picker have a chain;
 * - never after a pre-spawn refusal for a missing key, or a preflight proving the BYOK key is
 *   rejected or out of credits: every model of the agent runs on the same key;
 * - a tool-support failure qualifies in any state (it also arrives on clean exits);
 * - otherwise only a `failed` turn with no usable output or a `model_unavailable` classification.
 *   Account-level kinds (see {@link AGENT_ACCOUNT_LEVEL_FAILURE_KINDS}) are deliberately neither; an `interrupted`
 *   turn went quiet rather than failing, so the user gets Continue instead of a silent model swap.
 */
export function agentTurnQualifiesForModelFallback(
    turnAgentId: string,
    task: Pick<QaapAgentTask, 'state' | 'providerKeyVerdict' | 'preflightFailure'>,
    agentMessage: QaapAgentModelFallbackEvidence | undefined,
): boolean {
    if (!agentTurnMayFallBackToAnotherModel(turnAgentId, task)) {
        return false;
    }
    // A turn the user stopped (or the watchdog paused) never swaps model: Stop is final. This runs before the
    // tool-support shortcut, which would otherwise qualify a stopped turn whose partial output looks like a tool call.
    if (task.state === 'cancelled' || task.state === 'interrupted') {
        return false;
    }
    if (agentTurnHasRetryableToolSupportFailure(agentMessage)) {
        return true;
    }
    // An account-level failure (quota, a usage cap, a key the provider refuses) repeats on every model
    // of the chain: switching model silently would spend or retry on the same account. It runs before the
    // server-error shortcut, which would otherwise qualify `UnknownError: Insufficient balance` on a clean exit.
    const failureKind = agentMessage ? detectAgentFailureKind(collectAgentMessageDetails(agentMessage)) : undefined;
    // OpenCode's free-tier limit is read per model: the free models are separate routes, and on staging (3 Dec 2026)
    // the next free model answered right after DeepSeek hit it. The chain is still bounded by MAX_AGENT_MODEL_FALLBACK_ATTEMPTS.
    const openCodeFreeLimit = turnAgentId.trim().toLowerCase() === OPENCODE_AGENT_ID && agentTurnHasOpencodeFreeUsageLimit(agentMessage);
    if (failureKind && AGENT_ACCOUNT_LEVEL_FAILURE_KINDS.has(failureKind) && !openCodeFreeLimit) {
        return false;
    }
    // A model-side OpenCode error (server error, or a model id it no longer serves) that the CLI survived (exit 0):
    // a settled turn with no answer of its own moves on, whatever state the exit code gave it. A failed turn
    // qualifies below even when it kept partial output.
    const openCodeModelError = agentTurnHasRetryableServerError(agentMessage) || openCodeFreeLimit;
    if (openCodeModelError && agentTurnHasRetryableEmptyOutput(agentMessage)) {
        return true;
    }
    if (task.state !== 'failed') {
        return false;
    }
    return agentTurnHasRetryableEmptyOutput(agentMessage)
        || agentTurnHasRetryableModelFailure(agentMessage)
        || openCodeModelError;
}

/** The OpenCode agent id: its free-tier limit is per model, see {@link agentTurnQualifiesForModelFallback}. */
const OPENCODE_AGENT_ID = 'opencode';
