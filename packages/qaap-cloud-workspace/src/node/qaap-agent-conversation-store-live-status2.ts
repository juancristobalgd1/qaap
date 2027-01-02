// Extracted from qaap-agent-conversation-store.ts
import { QaapTeamMention } from '@theia/qaap-shared-core/lib/common/qaap-team-mention';
import { buildNamedTeamPromptBlock } from '../common/qaap-team-delegation';
import { logTurnCreatedExtracted } from './qaap-agent-turn-create-log';
import { composeSideChatPrompt } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-side-chat';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

import { randomUUID } from 'crypto';

import type { QaapLinkedPullRequest } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';

import { QaapAgentConversation, QaapAgentConversationEvent, QaapAgentMessage, toConversationSummary } from '../common/qaap-agent-conversation';
import { formatQaapAgentAttachmentPromptLine } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';

import { DEFAULT_QAAP_CONTEXT_WINDOW, totalTokensFromContextUsage } from '@theia/qaap-shared-core/lib/common/qaap-agent-context-usage';

import { autoContinueAllowedForInteraction } from '@theia/qaap-transcript/lib/common/qaap-agent-turn-completion';

import { buildConversationAgentPrompt } from '../common/qaap-agent-conversation-prompt';
import {
    QAAP_MAX_TURN_MINUTES_ENV,
    hasStreamingTurnReachedCap,
    resolveQaapMaxTurnMinutes,
    type QaapExpiredStreamingTurn,
    type QaapTurnWatchdogLimits,
} from '../common/qaap-agent-turn-watchdog';
import { clippedPromptTitle, deriveConversationTitle, isComposerAttachmentPreambleTitle, quickActionConversationTitle, quickActionTitleForStoredTitle } from '../common/qaap-conversation-title';

import { isTeamSynthesisUserMessage } from '../common/qaap-team-mailbox';

import type { QaapAgentTask } from '../common/qaap-agent-task';

import { countCompressedWireFields, logQaapStreamMetrics } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';

import { applyQaapAgUiEventToReducer, buildAgentMessageFromQaapAgUiReducer, createQaapAgUiTraceReducer, type QaapAgUiEvent } from '@theia/qaap-shared-core/lib/common/qaap-ag-ui-transcript-adapter';

import { backfillConversationTraceEvents } from '@theia/qaap-shared-core/lib/common/qaap-transcript-trace-backfill';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

import { QAAP_VISUAL_REPAIR_REQUIRED_MARKER } from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';

import { resolveRunAgentMessageId as resolveRunAgentMessageIdHelper, sweepZombieStreamingTurns as sweepZombieStreamingTurnsHelper, forceStopZombieTurn as forceStopZombieTurnHelper, fireAgentMessageWireUpdate as fireAgentMessageWireUpdateHelper } from './qaap-agent-conversation-store-helpers';

import { backfillQaapWorktreeOrdinals, parseQaapWorktreeOrdinalHighWater } from './qaap-worktree-ordinal-allocator';
import { resolveAdaptiveStreamingPersistDelayMs } from './qaap-agent-conversation-persist-policy';
import { formatQaapProjectClosingRulesBlock } from './qaap-agent-verification';
import { readProjectVerifyConfigSyncForCwd } from './qaap-agent-task-runner-utils2';
import { isConversationalOnlyMessage } from '../common/qaap-agent-conversational-turn';
import {
    QAAP_CONVERSATION_HIGH_WATER_ROW_KEY,
    hasActiveConversationDelta,
    loadConversationRows,
    markLoadedConversationDelta,
    readConversationRowState,
    resolveQaapConversationSetting,
    startFullConversationSweep,
    syncConversationRowsWithLegacy,
} from './qaap-agent-conversation-store-rows';
import { QAAP_CONVERSATION_HOT_CACHE_DEFAULT_MAX } from './qaap-tracked-conversation-map';
import { isGoalLoopStateActive } from '../common/qaap-agent-goal-loop';
import { TURN_WATCHDOG_SWEEP_MS, QAAP_AUTO_RESUME_TURNS_ENABLED, MAX_RESTART_RESUMES } from './qaap-agent-conversation-store-constants';
import { turnSpawnOptions } from './qaap-agent-conversation-store-attachment-seed';

/**
 * The text the agent reads for one message: its content plus one line per composer attachment (absolute storage
 * path). Earlier turns replay their lines too, since each turn is a fresh process reading a text transcript.
 */
export function messageContentWithAttachmentLines(ctx: QaapAgentConversationStoreContext, message: QaapAgentMessage, ownerLogin: string | undefined): string {
    const refs = message.role === 'user' ? message.attachments ?? [] : [];
    if (!refs.length) {
        return message.content;
    }
    const lines = ctx.attachmentPromptLines?.(refs, ownerLogin) ?? refs.map(ref => formatQaapAgentAttachmentPromptLine(ref, undefined));
    return message.content.trim() ? `${message.content}\n\n${lines.join('\n')}` : lines.join('\n');
}

export function buildPromptExtracted(ctx: QaapAgentConversationStoreContext, sourceConv: QaapAgentConversation, turnAgentId = sourceConv.agentId): string {
    const lastContent = sourceConv.messages[sourceConv.messages.length - 1].content;
    // With the qaaq tools (their own guidance rides with them) the older `qaap-task` command would only compete with them.
    const helpers = ctx.taskRunner?.offersAgentHelpers?.(turnAgentId, sourceConv.ownerLogin) === true;
    const skipDelegation = helpers || isTeamSynthesisUserMessage(lastContent);
    const team = !sourceConv.delegation && turnAgentId !== 'shell' ? QaapTeamMention.parse(lastContent) : [];
    const withAttachments: QaapAgentConversation = sourceConv.messages.some(message => message.role === 'user' && message.attachments?.length)
        ? {
            ...sourceConv,
            messages: sourceConv.messages.map(message => message.role === 'user' && message.attachments?.length
                ? { ...message, content: messageContentWithAttachmentLines(ctx, message, sourceConv.ownerLogin) }
                : message),
        }
        : sourceConv;
    // Agents read the names, as the user does; who they are is in the block of the team.
    const conv: QaapAgentConversation = {
        ...withAttachments,
        messages: withAttachments.messages.map(message => message.role === 'user' ? { ...message, content: QaapTeamMention.plain(message.content) } : message),
    };
    const lastUser = conv.messages[conv.messages.length - 1];
    const compaction = conv.contextCompaction?.status === 'complete' && conv.contextCompaction.summary?.trim()
        ? conv.contextCompaction
        : undefined;
    const historyStart = compaction?.compactedMessageCount ?? 0;
    const history = conv.messages.slice(historyStart, -1);
    // A side chat's first message keeps its background on the message, not in its text: the agent reads both.
    const latestUserText = ctx.stripLeadingAgentMention(lastUser.content);
    const latestUser = lastUser.contextPreamble
        ? composeSideChatPrompt(latestUserText, lastUser.contextPreamble, true)
        : latestUserText;
    // Conversational turns ("hi", "thanks") intentionally skip closing rules so they stay on the
    // fast minimal no-tools conversational prompt and keep their verification exemption.
    const closingRulesBlock = !lastUser.contextPreamble && isConversationalOnlyMessage(latestUserText)
        ? undefined
        : formatQaapProjectClosingRulesBlock(
            readProjectVerifyConfigSyncForCwd(conv.cwd)?.closingRules,
        );
    const appendClosingRules = (text: string): string =>
        [text, closingRulesBlock, team.length > 0 ? buildNamedTeamPromptBlock(team, helpers) : undefined].filter(Boolean).join('\n\n');
    if (history.length === 0) {
        const prompt = compaction
            ? `${ctx.contextPreambleWithCompaction(conv.contextPreamble, compaction.summary!)}\n\nNow respond to the latest user message:\n\nUSER: ${latestUser}`
            : latestUser;
        const withRules = appendClosingRules(prompt);
        return skipDelegation ? withRules : ctx.appendTeamDelegation(withRules, turnAgentId, conv.ownerLogin);
    }
    const transcript = buildConversationAgentPrompt({
        history,
        latestUserContent: latestUser,
        contextPreamble: compaction
            ? ctx.contextPreambleWithCompaction(conv.contextPreamble, compaction.summary!)
            : conv.contextPreamble,
        contextWindowSize: conv.contextWindowSize,
    });
    const withRules = appendClosingRules(transcript);
    return skipDelegation ? withRules : ctx.appendTeamDelegation(withRules, turnAgentId, conv.ownerLogin);
}

export function resolveRunAgentMessageIdExtracted(ctx: QaapAgentConversationStoreContext, conv: QaapAgentConversation,
    run: { readonly userMessageId: string; readonly agentMessageId?: string }, ): string | undefined {
    return resolveRunAgentMessageIdHelper(conv, run);
}

export function applyAgUiTranscriptEventExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
    event: QaapAgUiEvent,
    /** Mutated in place: an agent message created here is written back onto the run's ref. */
    run?: { readonly userMessageId: string; readonly turnAgentId?: string; agentMessageId?: string }, ): QaapAgentConversation | undefined {
    const conv = ctx.conversations.get(conversationId);
    if (!conv) {
        return undefined;
    }
    const now = Date.now();
    let agentMessageId = run
        ? ctx.resolveRunAgentMessageId(conv, run)
        : conv.messages[conv.messages.length - 1]?.role === 'agent'
            ? conv.messages[conv.messages.length - 1].id
            : undefined;
    let messages = conv.messages;
    if (!agentMessageId) {
        agentMessageId = randomUUID();
        const seed: QaapAgentMessage = {
            id: agentMessageId,
            role: 'agent',
            content: '',
            traceEvents: [],
            createdAt: now,
            ...(run ? { runUserMessageId: run.userMessageId } : {}),
        };
        messages = [...conv.messages, seed];
        if (run) {
            run.agentMessageId = agentMessageId;
        }
        ctx.agUiReducerByAgentMessageId.delete(agentMessageId);
    }
    const previousReducer = ctx.agUiReducerByAgentMessageId.get(agentMessageId);
    let previousMessageIndex = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index].id === agentMessageId) {
            previousMessageIndex = index;
            break;
        }
    }
    const previousMessage = previousMessageIndex >= 0 ? messages[previousMessageIndex] : undefined;
    const agentId = run?.turnAgentId
        ?? (previousMessage ? ctx.resolveAgentIdForAgentMessage(conv, previousMessage) : conv.agentId);
    const reducer = applyQaapAgUiEventToReducer(previousReducer ?? createQaapAgUiTraceReducer(agentMessageId), event);
    ctx.agUiReducerByAgentMessageId.set(agentMessageId, reducer);
    const rebuilt = buildAgentMessageFromQaapAgUiReducer(
        reducer,
        previousMessage?.createdAt ?? now,
    );
    // The reducer only knows the trace, so it rebuilds the message from scratch every tick.
    // Which run owns the message, and whether that run is still live, are not part of that
    // trace — carry both across, or they would survive exactly until the next event arrived.
    // `runActive` is carried, never re-asserted: once the turn settles and clears it, a late
    // event must not resurrect the marker.
    const runOwner = previousMessage?.runUserMessageId ?? run?.userMessageId;
    const agentMessage: QaapAgentMessage = {
        ...rebuilt,
        ...(runOwner ? { runUserMessageId: runOwner } : {}),
        ...(previousMessage?.runActive ? { runActive: true } : {}),
        ...(previousMessage?.runFinishedAt !== undefined ? { runFinishedAt: previousMessage.runFinishedAt } : {}),
    };
    if (previousMessageIndex >= 0) {
        const updatedMessages = messages.slice();
        updatedMessages[previousMessageIndex] = agentMessage;
        messages = updatedMessages;
    }
    const next: QaapAgentConversation = {
        ...conv,
        status: 'streaming',
        updatedAt: now,
        messages,
        ...(totalTokensFromContextUsage(conv.contextUsage) === 0 ? { contextUsageEstimated: true } : {}),
        contextWindowSize: conv.contextWindowSize ?? DEFAULT_QAAP_CONTEXT_WINDOW,
    };
    ctx.conversations.set(conversationId, next);
    ctx.fireAgentMessageWireUpdate(conversationId, next.cwd, agentId, agentMessage);
    ctx.fire({ type: 'updated', conversation: toConversationSummary(next) });
    ctx.schedulePersist();
    // Optimization A: drain queued messages at tool-round boundaries. When a tool
    // call completes (TOOL_CALL_END or TOOL_CALL_RESULT), inject pending follow-ups
    // into the live stream-json agent so the next LLM round sees them.
    if (event.type === 'TOOL_CALL_END' || event.type === 'TOOL_CALL_RESULT') {
        ctx.maybeDrainAtToolRoundBoundary(conversationId);
    }
    return next;
}

export function clearAgUiReducerExtracted(ctx: QaapAgentConversationStoreContext, agentMessageId: string | undefined): void {
    if (agentMessageId) {
        ctx.agUiReducerByAgentMessageId.delete(agentMessageId);
    }
}

export function stageWireMetricsBaselineExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
    messageId: string,
    baseline: QaapAgentConversationEvent, ): void {
    ctx.wireMetricsBaselines.set(`${conversationId}:${messageId}`, baseline);
}

export function recordStreamMetricsExtracted(ctx: QaapAgentConversationStoreContext, event: QaapAgentConversationEvent): void {
    const conversationId = event.type === 'message' || event.type === 'message_delta'
        ? event.conversationId
        : event.type === 'updated' || event.type === 'created'
            ? event.conversation.id
            : undefined;
    if (!conversationId) {
        return;
    }
    const baselineKey = event.type === 'message_delta'
        ? `${event.conversationId}:${event.messageId}`
        : event.type === 'message'
            ? `${event.conversationId}:${event.message.id}`
            : undefined;
    const baseline = baselineKey ? ctx.wireMetricsBaselines.get(baselineKey) : undefined;
    if (baselineKey) {
        ctx.wireMetricsBaselines.delete(baselineKey);
    }
    ctx.streamMetrics.recordWireEvent(conversationId, event.type, event, {
        uncompressedPayload: baseline,
        compressedFieldCount: countCompressedWireFields(event),
    });
    if (event.type === 'updated' && event.conversation.status !== 'streaming') {
        logQaapStreamMetrics(ctx.streamMetrics.finishTurn(conversationId));
    }
}

export function fireAgentMessageWireUpdateExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string,
    cwd: string,
    agentId: string,
    message: QaapAgentMessage,
    options?: { forceFullMessage?: boolean }, ): void {
    fireAgentMessageWireUpdateHelper(conversationId, cwd, agentId, message, options, {
        lastWireMessageById: ctx.lastWireMessageById,
        stageWireMetricsBaseline: (cid, mid, evt) => ctx.stageWireMetricsBaseline(cid, mid, evt),
        fire: e => ctx.fire(e),
    });
}

export function schedulePersistExtracted(ctx: QaapAgentConversationStoreContext): void {
    if (ctx.persistTimer !== undefined) {
        return;
    }
    // Adaptive: the wait grows with the measured cost of the last synchronous store rewrite, so a
    // large store cannot starve the event loop while a turn streams. Turn-close, Stop and other
    // settle paths call flushPersistExtracted, which bypasses this delay.
    // Deliberately ref'd (not unref'd): if the process exits while this timer is pending, the debounced
    // write is lost. The timer must keep the event loop alive until the write has run.
    ctx.persistTimer = setTimeout(() => {
        ctx.persistTimer = undefined;
        void ctx.persist();
    }, resolveAdaptiveStreamingPersistDelayMs(ctx.lastPersistDurationMs));
}

export function flushPersistExtracted(ctx: QaapAgentConversationStoreContext): void {
    if (ctx.persistTimer !== undefined) {
        clearTimeout(ctx.persistTimer);
        ctx.persistTimer = undefined;
    }
    void ctx.persist();
}

export function tryAutoLinkConversationToGitBranchExtracted(ctx: QaapAgentConversationStoreContext, conv: QaapAgentConversation): QaapAgentConversation | undefined {
    if (conv.linkedPullRequest?.number) {
        return undefined;
    }
    return linkConversationToGitBranch(conv, ctx.parseGithubRepoFromCwd(conv.cwd), ctx.readGitBranch(conv.cwd));
}

/** `conv` linked to `branch` of `repo`; `undefined` when nothing changes. */
export function linkConversationToGitBranch(
    conv: QaapAgentConversation, repo: { readonly owner: string; readonly name: string } | undefined, branch: string | undefined,
): QaapAgentConversation | undefined {
    if (conv.linkedPullRequest?.number || !repo || !branch) {
        return undefined;
    }
    const link: QaapLinkedPullRequest = {
        ...conv.linkedPullRequest,
        owner: repo.owner,
        repo: repo.name,
        branch,
    };
    if (conv.linkedPullRequest
        && conv.linkedPullRequest.owner === link.owner
        && conv.linkedPullRequest.repo === link.repo
        && conv.linkedPullRequest.branch === link.branch) {
        return undefined;
    }
    return { ...conv, linkedPullRequest: link, updatedAt: Date.now() };
}

export function cwdMatchesGithubRepoExtracted(ctx: QaapAgentConversationStoreContext, cwd: string, owner: string, repo: string): boolean {
    const parsed = ctx.parseGithubRepoFromCwd(cwd);
    if (!parsed) {
        return false;
    }
    return parsed.owner.toLowerCase() === owner.toLowerCase()
        && parsed.name.toLowerCase() === repo.toLowerCase();
}

/** Runs one restore phase without allowing a corrupt conversation to abort the remaining set. */
export async function runQaapConversationRestoreStep<T extends { readonly id: string }>(
    conversations: Iterable<T>,
    phase: string,
    step: (conversation: T) => Promise<boolean>,
): Promise<boolean> {
    let changedAny = false;
    for (const conversation of conversations) {
        try {
            changedAny = await step(conversation) || changedAny;
        } catch (error) {
            console.warn(`[qaap-conversation-store] ${phase} failed for ${conversation.id}:`, error);
        }
    }
    return changedAny;
}

export async function restoreFromDiskExtracted(ctx: QaapAgentConversationStoreContext): Promise<void> {
    try {
        const legacy = ctx.getSqliteStore();
        try {
            legacy.migrateLegacy<QaapAgentConversation[]>(raw => [['conversations', JSON.parse(raw) as QaapAgentConversation[]]]);
        } catch {
            // A malformed legacy file must not hide valid SQLite state.
        }
        // First import of the legacy aggregate, or a merge when an earlier build wrote it after the
        // mark (rollback). A throw lands in the catch below and keeps conversations unavailable, so
        // v2 is never written without the legacy data.
        const rows = ctx.getSqliteStoreV2();
        const sync = syncConversationRowsWithLegacy(legacy, rows);
        if (sync.kind !== 'none') {
            console.info(`[qaap-conversation-store] legacy ${sync.kind}: ${sync.conversations} conversation(s) read, ${sync.written} row(s) written, `
                + `${sync.durationMs} ms, WAL truncated: ${sync.walTruncated ?? 'not needed'}`);
        }
        const loadStartedAt = Date.now();
        const staleDeltaKeys: string[] = [];
        const loaded = loadConversationRows(rows, staleDeltaKeys);
        let anyChanged = false;
        for (const { conversation: conv, hash, hadDelta } of loaded) {
            // Leave a persisted 'streaming' status as-is here — sweepZombieStreamingTurns below
            // (run once every restart, after every conversation is loaded) force-stops any turn
            // that already exceeded the max duration with a proper failed/error trace. A restart
            // always drops the live task handle, so a turn still within budget can never complete
            // on its own either; that case is finalized as interrupted (also with a visible trace)
            // via interruptStreamingTurnForRestart rather than silently reset to 'idle'.
            // See the identical cast/comment in qaap-agent-conversation-store-render2.ts#getExtracted:
            // trace-backfill helpers are typed against the client QaapAgentConversationDTO but only
            // read/spread fields structurally shared with the server QaapAgentConversation.
            const { conversation: backfilled, changed } = backfillConversationTraceEvents(conv as unknown as QaapAgentConversationDTO);
            const conversation = repairAttachmentPreambleTitle(backfilled as unknown as QaapAgentConversation);
            const needsCompaction = Boolean(hadDelta) || changed || conversation !== (backfilled as unknown as QaapAgentConversation);
            // Loaded without tracking: only the rows this restore actually changed (or folded from a crash delta) are marked dirty.
            ctx.conversations.load(conversation.id, conversation, hash, needsCompaction ? { hasPersistedBase: false } : undefined);
            if (hadDelta) {
                markLoadedConversationDelta(ctx, conversation.id);
            }
            if (needsCompaction) {
                anyChanged = true;
                ctx.conversations.markDirty(conversation.id);
            }
        }
        const storedHighWater = rows.get<unknown>(QAAP_CONVERSATION_HIGH_WATER_ROW_KEY);
        const highWater = ctx.worktreeOrdinalHighWater;
        if (highWater) {
            for (const [key, value] of parseQaapWorktreeOrdinalHighWater(storedHighWater)) {
                highWater.set(key, Math.max(value, highWater.get(key) ?? 0));
            }
        }
        // Freeze `<projectName>_<n>` labels of worktree conversations created before ordinals existed.
        // Its `set` calls mark exactly the rows it changed.
        const backfillChanged = backfillQaapWorktreeOrdinals(ctx);
        if (backfillChanged) {
            anyChanged = true;
        }
        // The high-water mark is written only when it differs from what is stored, so record the stored value.
        ctx.persistedHighWaterJson = storedHighWater !== undefined && !backfillChanged && highWater && highWater.size > 0
            ? JSON.stringify(Object.fromEntries(highWater))
            : undefined;
        // Writes stay disabled until this point: earlier writes could land before the migration.
        ctx.conversationRowsReady = true;
        if (staleDeltaKeys.length > 0) {
            try {
                rows.applyRawBatch([], staleDeltaKeys);
            } catch (cleanupError) {
                console.warn('[qaap-conversation-store] failed to clean up stale delta sidecars:', cleanupError);
            }
        }
        startFullConversationSweep(ctx);
        console.info(`[qaap-conversation-store] loaded ${loaded.length} conversation(s) in ${Date.now() - loadStartedAt} ms`);
        // The task runner restores its own index asynchronously and refuses `create` until it is
        // done. Resuming before that threw "storage unavailable", burned the resume budget and
        // left "The backend restarted…" on turns that could have continued on their own.
        await ctx.taskRunner.whenRecovered?.();
        const now = Date.now();
        // First try to auto-resume turns the restart interrupted (bounded, persisted counter).
        // A turn that resumes gets a live task, so the sweep below skips it (getActiveTaskIds guard).
        const resumedAny = await runQaapConversationRestoreStep(
            [...ctx.conversations.values()] as QaapAgentConversation[],
            'restart resume',
            async conv => conv.status === 'streaming' && ctx.maybeAutoResumeInterruptedTurn(conv.id, now),
        );
        const sweptAny = ctx.sweepZombieStreamingTurns(now, { resetSurvivorsToIdle: true });
        // Evidence is persisted before its repair process is spawned. A hard kill in that
        // narrow gap therefore leaves an idle tail with `[QAAP repair required]`; resume it
        // here through the same idempotent loop instead of silently abandoning the result.
        const visualRepairResumedAny = await runQaapConversationRestoreStep(
            [...ctx.conversations.values()] as QaapAgentConversation[],
            'visual repair resume',
            async conv => {
                const last = conv.messages[conv.messages.length - 1];
                if (conv.status !== 'idle' || last?.role !== 'agent'
                    || last.visualRepairProposedAt !== undefined
                    || !last.content.includes(QAAP_VISUAL_REPAIR_REQUIRED_MARKER)) {
                    return false;
                }
                const before = ctx.conversations.get(conv.id);
                const after = await ctx.continueVisualRepairLoop(conv.id, last.id);
                return after !== before;
            },
        );
        if (ctx.isTurnGraphEnabled()) {
            // After resume and sweep have settled every conversation's fate, close graph runs
            // whose turn is no longer live (lost terminal report, deleted conversation).
            await ctx.reapOrphanedChatTurnRuns().catch((error: unknown) => {
                console.warn('[qaap-conversation-store] orphaned graph-run reap failed:', error);
            });
        }
        if (anyChanged || resumedAny || sweptAny || visualRepairResumedAny) {
            await ctx.persist();
        }
        // Release full documents of clean, idle conversations beyond the hot LRU cap from V8 RAM.
        // Summaries stay resident for O(1) listing; cold rows re-hydrate from SQLite on demand.
        const maxHotEntries = resolveQaapConversationSetting(
            process.env.QAAP_CONVERSATION_HOT_CACHE_MAX,
            QAAP_CONVERSATION_HOT_CACHE_DEFAULT_MAX,
        );
        ctx.conversations.attachColdStorage({
            maxHotEntries,
            hasPendingDelta: id => hasActiveConversationDelta(ctx, id),
            loadRow: id => {
                try {
                    const state = readConversationRowState(ctx.getSqliteStoreV2(), id);
                    if (state?.deltaRowFound) {
                        markLoadedConversationDelta(ctx, id);
                    }
                    return state?.conversation;
                } catch (parseError) {
                    console.warn(`[qaap-conversation-store] failed to hydrate cold conversation ${id}:`, parseError);
                    return undefined;
                }
            },
            isPinned: (id, conv) => conv.status === 'streaming'
                || isGoalLoopStateActive(conv.goalLoop)
                || ctx.getActiveTaskIdsForConversation(id).length > 0,
        });
    } catch (error) {
        if (!ctx.conversationRowsReady) {
            // Writing now would overwrite stored conversations with an empty or partial map, so
            // writes stay off. That must not look like an empty history: see `storageHealth`.
            const message = error instanceof Error ? error.message : String(error);
            ctx.conversationStorageFailure = message;
            console.error('[qaap-conversation-store] restore failed; conversations are unavailable and nothing will be written '
                + `until this is fixed and the backend restarts: ${message}`, error);
        } else {
            console.warn('[qaap-conversation-store] a post-restore step failed:', error);
        }
    }
}

export function startTurnWatchdogExtracted(ctx: QaapAgentConversationStoreContext): void {
    if (ctx.turnWatchdogTimer !== undefined) {
        return;
    }
    ctx.turnWatchdogTimer = setInterval(() => {
        ctx.sweepZombieStreamingTurns(Date.now());
    }, TURN_WATCHDOG_SWEEP_MS);
    ctx.turnWatchdogTimer.unref?.();
}

export function sweepZombieStreamingTurnsExtracted(ctx: QaapAgentConversationStoreContext, nowMs: number, options?: { readonly resetSurvivorsToIdle?: boolean }): boolean {
    return sweepZombieStreamingTurnsHelper(nowMs, options, {
        conversations: ctx.conversations,
        pendingApprovalSince: (c, start) => ctx.pendingApprovalSince(c, start),
        turnWaitLedger: ctx.turnWaitLedger,
        forceStopZombieTurn: (turn, limits) => ctx.forceStopZombieTurn(turn, limits),
        getActiveTaskIdsForConversation: id => ctx.getActiveTaskIdsForConversation(id),
        interruptStreamingTurnForRestart: (id, t) => ctx.interruptStreamingTurnForRestart(id, t),
        flushPersist: () => ctx.flushPersist(),
    });
}

export function forceStopZombieTurnExtracted(ctx: QaapAgentConversationStoreContext, turn: QaapExpiredStreamingTurn, limits: QaapTurnWatchdogLimits): boolean {
    return forceStopZombieTurnHelper(turn, limits, {
        conversations: ctx.conversations,
        taskToConversation: ctx.taskToConversation,
        taskRunner: ctx.taskRunner,
        turnWatchdogPausedTaskIds: ctx.turnWatchdogPausedTaskIds,
        appendRunCancelledTrace: (c, aid, r) => ctx.appendRunCancelledTrace(c, aid, r),
        finalizeStreamingAgentMessage: (c, aid, r) => ctx.finalizeStreamingAgentMessage(c, aid, r),
        markTurnFailed: (c, info) => ctx.markTurnFailed(c, info),
        publishFinalizedAgentMessage: (id, c, aid) => ctx.publishFinalizedAgentMessage(id, c, aid),
        fire: e => ctx.fire(e),
    });
}

export async function maybeAutoResumeInterruptedTurnExtracted(ctx: QaapAgentConversationStoreContext, conversationId: string, nowMs: number): Promise<boolean> {
    if (!QAAP_AUTO_RESUME_TURNS_ENABLED || MAX_RESTART_RESUMES <= 0) {
        return false;
    }
    const conv = ctx.conversations.get(conversationId);
    if (!conv || conv.status !== 'streaming') {
        return false;
    }
    // Resume runs before the startup sweep: a turn already past the absolute cap must not be
    // relaunched (it would only be paused again, after re-spending its work). Leave it streaming
    // so the sweep right after records the cap reason.
    if (hasStreamingTurnReachedCap(conv, nowMs, resolveQaapMaxTurnMinutes(process.env[QAAP_MAX_TURN_MINUTES_ENV]))) {
        return false;
    }
    // A turn deliberately paused on a human decision (plan/ask mode, request-approval /
    // manual-approve) must NOT be relaunched as an autonomous run — that would execute the very
    // tool the user was about to approve or reject. Same guard as maybeAutoContinueIncompleteTurn.
    if (!autoContinueAllowedForInteraction(conv)) {
        return false;
    }
    const turnUserMessage = [...conv.messages].reverse().find(message => message.role === 'user' && message.taskId)
        ?? [...conv.messages].reverse().find(message => message.role === 'user');
    const turnAgentId = turnUserMessage?.turnAgentId ?? conv.agentId;
    if (!turnUserMessage || !turnAgentId) {
        return false;
    }
    const userMessageId = turnUserMessage.id;
    // Charge the counter to the human-authored root so an auto-continue chain shares one budget.
    const rootUserMessageId = ctx.resolveLoopBudgetKey(conv, userMessageId);
    const rootUserMessage = conv.messages.find(message => message.id === rootUserMessageId && message.role === 'user')
        ?? turnUserMessage;
    if ((rootUserMessage.restartResumeCount ?? 0) >= MAX_RESTART_RESUMES) {
        return false;
    }
    if (ctx.isTurnGraphEnabled() && ctx.workflowRuns) {
        return ctx.resumeInterruptedTurnViaGraph(conv, turnUserMessage, rootUserMessage, turnAgentId, nowMs);
    }
    const nextResumeCount = (rootUserMessage.restartResumeCount ?? 0) + 1;
    const lastMessage = conv.messages[conv.messages.length - 1];
    const agentMessageId = lastMessage?.role === 'agent' ? lastMessage.id : undefined;
    // Drop the orphaned partial agent output (the CLI is stateless; context is rebuilt from the
    // conversation), clear the dead task link, and stamp the incremented resume counter.
    const messages = conv.messages
        .filter(message => message.id !== agentMessageId)
        .map(message => {
            let next = message;
            if (message.id === userMessageId) {
                next = { ...next, error: undefined, taskId: undefined };
            }
            if (message.id === rootUserMessageId) {
                next = { ...next, restartResumeCount: nextResumeCount };
            }
            return next;
        });
    // Restart recovery keeps `updatedAt`: the sidebar order must reflect real activity only.
    const resumeConv: QaapAgentConversation = { ...conv, status: 'streaming', updatedAt: conv.updatedAt, messages };
    // Persist the incremented counter BEFORE spawning. persist() is best-effort/async, so if we
    // spawned first and the container were OOM-killed again before the counter reached disk, the
    // next boot would read the stale lower count and resume forever. Awaiting the flush here makes
    // progress monotonic under a hard kill: each turn resumes at most MAX_RESTART_RESUMES times
    // across ALL restarts.
    ctx.conversations.set(conversationId, resumeConv);
    await ctx.persist();
    let spawned: QaapAgentTask;
    try {
        spawned = ctx.taskRunner.create(
            ctx.buildTaskCreateRequest(resumeConv, turnAgentId, undefined, userMessageId),
            resumeConv.ownerLogin,
            turnSpawnOptions(ctx.seedWorktreeTurnAttachments?.(resumeConv)),
        );
        logTurnCreatedExtracted('live-status2:resume', resumeConv.id, userMessageId, spawned.id);
    } catch {
        // cwd gone / runner refused: degrade to the manual "Retry to continue" flow. The counter
        // is already persisted, so this turn will not be retried automatically again.
        ctx.interruptStreamingTurnForRestart(conversationId, nowMs);
        return true;
    }
    const messagesWithTask = resumeConv.messages.map(message => message.id === userMessageId
        ? { ...message, taskId: spawned.id, turnAgentId: spawned.agentId ?? turnAgentId }
        : message);
    const nextConv = { ...resumeConv, messages: messagesWithTask };
    ctx.conversations.set(conversationId, nextConv);
    ctx.taskToConversation.set(spawned.id, {
        conversationId,
        userMessageId,
        turnAgentId: spawned.agentId ?? turnAgentId,
    });
    ctx.fire({ type: 'updated', conversation: toConversationSummary(nextConv) });
    void ctx.persist();
    console.warn(
        `[qaap-agent-conversation-resume] auto-resumed conversation ${conversationId} after restart `
        + `(attempt ${nextResumeCount}/${MAX_RESTART_RESUMES}).`,
    );
    return true;
}

/**
 * Titles derived before attachment-aware titling were the raw composer preamble ("The user attached
 * the following context…"). Re-derive them once from the first user message; returns the same object
 * when nothing needs repair.
 */
function repairAttachmentPreambleTitle(conv: QaapAgentConversation): QaapAgentConversation {
    const firstUser = conv.messages.find(message => message.role === 'user');
    // A task started from a quick-action chip used to be titled with the clipped canned prompt.
    const quickActionTitle = firstUser ? quickActionConversationTitle(firstUser.content) : undefined;
    if (quickActionTitle && conv.title !== quickActionTitle && conv.title === clippedPromptTitle(firstUser!.content)) {
        return { ...conv, title: quickActionTitle };
    }
    // Same repair when the first message is gone: the stored title is exactly a chip's clipped prompt.
    const storedQuickActionTitle = quickActionTitleForStoredTitle(conv.title);
    if (storedQuickActionTitle) {
        return { ...conv, title: storedQuickActionTitle };
    }
    if (!isComposerAttachmentPreambleTitle(conv.title)) {
        return conv;
    }
    const title = firstUser ? deriveConversationTitle(firstUser.content) : '';
    return title && title !== conv.title ? { ...conv, title } : conv;
}
