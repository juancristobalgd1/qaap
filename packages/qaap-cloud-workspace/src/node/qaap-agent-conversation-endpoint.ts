// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_DELETE_PROCESS_EXIT_TIMEOUT_MS } from './qaap-agent-conversation-store-streaming2';
import { isQaapPlanCommand } from '@theia/qaap-shared-core/lib/common/qaap-plan-command';
import { QaapAgentLimitResumeService } from './qaap-agent-limit-resume-service';
import { COMPOSER_GIT_ACTION_ERROR_MAX_CHARS, type ComposerGitActionDisplayMetadata } from '@theia/qaap-shared-core/lib/common/qaap-composer-git-action-display';
import { QaapTaskPullRequestService } from './qaap-task-pull-request-service';
import { QaapPullRequestWatchError, QaapPullRequestWatchService } from './qaap-pull-request-watch-service';
import { QaapAgentBackgroundJobError, QaapAgentBackgroundJobService } from './qaap-agent-background-job-service';
import type { QaapStartPullRequestWatchBody } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-watch';
import { QaapTaskPlanError, QaapTaskPlanFanOutService } from './qaap-task-plan-fanout-service';
import type { QaapTaskPlanEditRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-plan';
import type { QaapTaskPullRequestCommitsResponse, QaapTaskPullRequestConsentRequest } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { resolveAgentBrand } from '@theia/qaap-shared-core/lib/common/qaap-agent-branding';
import { Application, Request, Response } from '@theia/core/shared/express';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { QaapDeviceServiceApi } from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import { WebSocketServer, WebSocket as WsClient } from 'ws';
import {
    QAAP_AGENT_CONVERSATION_API_PATH,
    QAAP_DEFAULT_DELIVERY_MODE,
    QaapAgentConversationAllResponse,
    QaapAgentConversationListResponse,
    QaapApplyConversationWorktreeRequest,
    QaapApplyConversationWorktreeResponse,
    QaapCreateAgentConversationRequest,
    QaapMessageDeliveryMode,
    QaapPostAgentMessageRequest,
    QaapPostAgUiTranscriptEventRequest,
    QaapPostPreviewBootstrapFailureRequest,
    QaapUpdateAgentConversationRequest,
    QaapWorktreeApplyAction,
    toConversationSummary,
} from '../common/qaap-agent-conversation';
import {
    QAAP_AGENT_CONVERSATION_LIVE_PROTOCOL_V2,
    QAAP_AGENT_CONVERSATION_WS_PATH,
    parseQaapAgentConversationWsClientMessage,
} from '../common/qaap-agent-conversation-ws';
import { QaapConversationLiveSession } from './qaap-conversation-live-session';
import { parseQaapConversationEventId, type QaapConversationLogEntry } from './qaap-conversation-event-log';
import type { QaapAgentConversationIsolation, QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { messageRequestsDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';
import { trimConversationMessagesText } from '@theia/qaap-shared-core/lib/common/qaap-agent-message-text-trim';
import type { QaapAgentApprovalPolicyId } from '@theia/qaap-shared-core/lib/common/qaap-sticky-composer-approval-policy';
import type { QaapAgUiEvent } from '@theia/qaap-shared-core/lib/common/qaap-ag-ui-transcript-adapter';
import type { QaapTurnLatencyMark } from '@theia/qaap-shared-core/lib/common/qaap-agent-stream-metrics';
import type { QaapAgentToolApprovalRules } from '../common/qaap-agent-conversation';
import {
    aggregateQaapAgentToolUsage,
    QAAP_AGENT_TOOL_USAGE_ROUTE,
    type QaapAgentToolUsageResponse,
    type QaapAgentToolUsageRow,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-tool-usage';
import { parseSideChatContextPreamble, parseSideChatCreateFields, type QaapSideChatCreateFields } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-side-chat';
import { resolveEffectiveToolApprovalRules } from '../common/qaap-agent-approval-flags';
import { QaapAgentConversationStore, QaapMaxConcurrentRunsError } from './qaap-agent-conversation-store';
import { QaapAgentAttachmentStore } from './qaap-agent-attachment-store';
import { sendQaapAgentAttachment } from './qaap-agent-attachment-endpoint';
import { isQaapAgentAttachmentId, parseQaapAgentAttachmentIds, type QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';
import { parseRewindRestoreOptions } from '@theia/qaap-shared-core/lib/common/qaap-conversation-rewind-preview';
import { QaapRewindConfirmationRequiredError } from './qaap-agent-conversation-rewind-preview-git';
import { QaapBillingStore } from './qaap-billing-store';
import { cwdIsGitRepository } from './qaap-agent-conversation-store-git';
import { QaapDefaultBranchSyncService } from './qaap-default-branch-sync-service';
import { QaapConversationWorktreeService } from './qaap-conversation-worktree';
import { computeTreeDiff } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';
import { summarizeTurnFiles } from '@theia/qaap-shared-core/lib/common/qaap-turn-diff-stats';
import { findPreTurnCheckpoint } from './qaap-agent-conversation-store-pre-turn-checkpoint';
import { headHasNoFiles, readDirtyWorkspace, resolveTaskIsolationMode } from './qaap-task-workspace-dirty';
import { QaapAgentGoalLoopError, QaapAgentGoalLoopRunner } from './qaap-agent-goal-loop-runner';
import type { QaapAgentGoalLoopResponse, QaapStartAgentGoalLoopRequest } from '../common/qaap-agent-goal-loop';
import {
    QAAP_REPOSITORY_CLONE_UNAVAILABLE_CODE,
    QaapMissingCloneRecovery,
} from '@theia/qaap-shared-core/lib/node/qaap-missing-clone-recovery';
import {
    QaapGithubAuthGuard,
    type QaapGithubAuthContext,
} from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';
import { QaapRawWebSocketUpgradeGate } from '@theia/qaap-shared-core/lib/node/qaap-raw-websocket-upgrade-gate';
import type { QaapAgentConversation, QaapAgentConversationCwdGroup, QaapAgentConversationEvent, QaapAgentMessage } from '../common/qaap-agent-conversation';
import {
    normalizeQaapVisualPreviewUrl,
    type QaapPreviewVisualValidationResult,
} from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import { readQaapPluginIds } from '@theia/qaap-plugins/lib/common/qaap-plugin-manifest';
import { QaapAsyncRoute } from '@theia/qaap-shared-core/lib/node/qaap-async-route';
import { sendJsonMaybeCompressed } from '@theia/qaap-shared-core/lib/node/qaap-http-json-response';
import { QaapAgentEffort } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import { isQaapConversationWritableHere } from './qaap-handoff-conversation-guard';
import { QaapUserMcpGateway } from './user-mcp/qaap-user-mcp-gateway';
import { QaapUserMcpCreateAttachments } from './user-mcp/qaap-user-mcp-create-attachments';

const SSE_HEARTBEAT_MS = 25_000;
/** A v2 socket that never sends `hello` is served a full `resync` after this long. */
const WS_V2_HELLO_TIMEOUT_MS = 3_000;
const VISUAL_EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;
/** Ping interval for WebSocket connections — keeps the socket alive through proxies. */
const WS_PING_MS = 25_000;
/**
 * Negotiate permessage-deflate so large tool-result JSON frames shrink on the wire without
 * holding per-connection zlib context buffers (~300KB/socket) or burning level-6 CPU.
 */
const WS_PER_MESSAGE_DEFLATE = {
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    zlibDeflateOptions: { level: 1 },
    zlibInflateOptions: { chunkSize: 16 * 1024 },
    concurrencyLimit: 10,
    threshold: 2048,
};
/** Minimum UTF-8 payload bytes before gzip-compressing conversation HTTP JSON responses. */
/** Bytes above which a conversation JSON response is gzip-encoded (shared helper in `@theia/qaap-shared-core`). */
const CONVERSATION_PAGE_DEFAULT_LIMIT = 30;
const CONVERSATION_PAGE_MAX_LIMIT = 500;

/** HTTP surface for the persistent agent-conversation store. */
@injectable()
export class QaapAgentConversationEndpoint implements BackendApplicationContribution {

    @inject(QaapAgentLimitResumeService) @optional()
    protected readonly limitResumes: QaapAgentLimitResumeService | undefined;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapDefaultBranchSyncService)
    protected readonly branchSync: QaapDefaultBranchSyncService;

    @inject(QaapConversationWorktreeService)
    protected readonly worktrees: QaapConversationWorktreeService;

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(QaapAgentAttachmentStore)
    protected readonly attachments: QaapAgentAttachmentStore;

    /** Theia's WebSocket validators for this endpoint's raw upgrade listener (see {@link QaapRawWebSocketUpgradeGate}). */
    @inject(QaapRawWebSocketUpgradeGate)
    protected readonly upgradeGate: QaapRawWebSocketUpgradeGate;

    /** Clones a project again when its clone is missing from disk; absent, a missing clone is denied. */
    @inject(QaapMissingCloneRecovery) @optional()
    protected readonly cloneRecovery: QaapMissingCloneRecovery | undefined;

    protected conversationHasLiveRun(conversationId: string, conv: QaapAgentConversation): boolean {
        return conv.status === 'streaming' && this.store.getActiveTaskIdsForConversation(conversationId).length > 0;
    }

    @inject(QaapUserMcpGateway) @optional()
    protected readonly userMcpGateway?: QaapUserMcpGateway;

    @inject(QaapBillingStore) @optional()
    protected readonly billingStore: QaapBillingStore | undefined;

    @inject(QaapAgentGoalLoopRunner) @optional()
    protected readonly goalLoops: QaapAgentGoalLoopRunner | undefined;

    @inject(QaapTaskPullRequestService) @optional()
    protected readonly taskPullRequests: QaapTaskPullRequestService | undefined;

    @inject(QaapPullRequestWatchService) @optional()
    protected readonly pullRequestWatches: QaapPullRequestWatchService | undefined;

    @inject(QaapAgentBackgroundJobService) @optional()
    protected readonly backgroundJobs: QaapAgentBackgroundJobService | undefined;

    @inject(QaapTaskPlanFanOutService) @optional()
    protected readonly taskPlans: QaapTaskPlanFanOutService | undefined;

    @inject(QaapDeviceServiceApi) @optional()
    protected readonly devices: QaapDeviceServiceApi | undefined;

    /**
     * Idempotency guard for conversation creation: `${ownerLogin}:${clientRequestId}` → the id of the
     * conversation that request already created. A create POST can take >60s under load; the client
     * gives up (its bounded submit times out) but the backend still creates the conversation, and a
     * user retry would spawn a DUPLICATE. When the retry carries the same client-generated
     * `clientRequestId`, we return the already-created conversation instead of making another. Bounded
     * to the newest {@link CLIENT_REQUEST_DEDUP_MAX} entries so it can never grow without limit.
     */
    protected readonly clientRequestDedup = new Map<string, { conversationId: string; at: number }>();
    /** Dedup keys whose create is in progress (reserved before the first await) to block a concurrent fan-out. */
    protected readonly clientRequestInFlight = new Set<string>();
    protected static readonly CLIENT_REQUEST_DEDUP_MAX = 512;
    /** A remembered `clientRequestId` short-circuits retries only within this window (ten minutes). */
    protected static readonly CLIENT_REQUEST_DEDUP_TTL_MS = 10 * 60 * 1000;
    /**
     * Text window: `${owner}\0${cwd}\0${message}` → the create that claimed that text, with a promise that settles
     * to its conversation (or `undefined` if it failed). A double-click submits two creates with DIFFERENT
     * clientRequestIds, so the id key alone cannot catch it; a same-text create inside the window awaits the
     * first one and returns its conversation instead of starting a second agent on the same working tree.
     */
    protected readonly recentTextCreates = new Map<string, { at: number; settled: Promise<{ id: string } | undefined> }>();
    protected static readonly TEXT_DEDUP_WINDOW_MS = 5_000;
    protected static readonly TEXT_DEDUP_MAX = 512;
    /** HTTP 409 body of a merge-back refused because another thread runs in the target working tree. */
    static readonly MERGE_BUSY: QaapApplyConversationWorktreeResponse = {
        ok: false,
        reason: 'busy',
        error: 'Another thread is running in this repository; merge when it finishes.',
    };
    /** Repository key → creates in flight that will share its working tree (closes the 'auto' isolation race). */
    protected readonly repoClaims = new Map<string, number>();

    configure(app: Application): void {
        // A failed restore must not look like an empty history or accept turns that would be lost.
        app.use(QAAP_AGENT_CONVERSATION_API_PATH, (_req, res, next) => {
            const failure = this.store.storageHealth().failure;
            if (failure === undefined) {
                next();
                return;
            }
            res.status(503).json({ error: `Conversation storage is unavailable: ${failure}`, code: 'conversation-storage-unavailable' });
        });
        // List for one cwd (or all).
        app.get(QAAP_AGENT_CONVERSATION_API_PATH, (req, res) => {
            const ctx = this.requireAuth(req, res);
            if (!ctx) {
                return;
            }
            const cwd = typeof req.query.cwd === 'string' ? req.query.cwd : undefined;
            if (cwd && !this.auth.ownsWorkspacePath(ctx, cwd)) {
                this.auth.denyForbidden(res, req, 'agent_conversation', { cwd });
                return;
            }
            const conversations = this.store.list(cwd).filter(summary => this.auth.ownsWorkspacePath(ctx, summary.cwd));
            sendJsonMaybeCompressed(req, res, { conversations } satisfies QaapAgentConversationListResponse);
        });
        // Cross-project dashboard feed — static segments before the `:id` handler.
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/all`, (req, res) => {
            const ctx = this.requireAuth(req, res);
            if (!ctx) {
                return;
            }
            // Snapshot cut: flush the batcher, then read cursor and state in the same tick.
            const cursor = this.snapshotCursor();
            const groups = this.filterGroups(ctx, this.store.listAllGroupedByCwd());
            if (req.query.peek === '1') {
                // Existence/count probe (onboarding guards) — skips serializing the full
                // conversation summaries (~340KB) just to answer a boolean.
                res.json({
                    groups: groups.map(group => ({
                        cwd: group.cwd,
                        streamingCount: group.streamingCount,
                        conversationCount: group.conversations.length,
                    })),
                });
                return;
            }
            sendJsonMaybeCompressed(req, res, {
                groups,
                // Snapshot cut: flush first so the groups and the cursor describe the same instant.
                ...cursor,
            } satisfies QaapAgentConversationAllResponse);
        });
        // The owner's most used skills, MCP servers and tools (Settings → Profile). Static segment before `:id`.
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/${QAAP_AGENT_TOOL_USAGE_ROUTE}`, (req, res) => {
            const ctx = this.requireAuth(req, res);
            if (!ctx) {
                return;
            }
            res.setHeader('Cache-Control', 'no-store');
            res.json({ rows: this.toolUsageFor(ctx) } satisfies QaapAgentToolUsageResponse);
        });
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/stream`, (req, res) => {
            this.handleStream(req, res);
        });
        app.post(QAAP_AGENT_CONVERSATION_API_PATH, QaapAsyncRoute.wrap('qaap-agent-conversation', (req, res) => this.handleCreate(req, res)));
        // An attachment of one of the conversation's messages (transcript preview). Only ids the conversation references.
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/attachments/:attachmentId`, (req, res) => {
            this.handleGetAttachment(req, res);
        });
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/visual-verifications/:evidenceId`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            const file = this.store.resolveVisualVerificationFile(req.params.id, req.params.evidenceId);
            if (!file) {
                res.sendStatus(404);
                return;
            }
            // Evidence files are immutable per id; res.sendFile handles Range requests, which
            // Safari requires before it will play <video> sources at all.
            res.set({
                'Cache-Control': 'private, max-age=31536000, immutable',
                'X-Content-Type-Options': 'nosniff',
                'Content-Type': file.contentType,
            });
            // `dotfiles`: the evidence folder is below a hidden one, which Express 5 answers with 404 by default. The file name is a
            // checked UUID inside that folder (see resolveVisualVerificationFile).
            res.sendFile(file.path, { acceptRanges: true, dotfiles: 'allow' }, error => {
                if (error && !res.headersSent) {
                    res.sendStatus(404);
                }
            });
        });
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/messages`, (req, res) => {
            const compact = firstString(req.query.compact) !== '0';
            const conv = this.getConversationIfOwned(req, res, req.params.id, { compact });
            if (!conv) {
                return;
            }
            // If an active conversation's ephemeral worktree vanished (e.g. after a container
            // redeploy), warm-restore it in the background from its branch so diffs, files, and
            // follow-up turns work seamlessly without re-creating already-merged worktrees.
            if (conv.worktreeBranch
                && conv.parallelBaseCwd
                && conv.cwd !== conv.parallelBaseCwd
                && conv.pullRequestWatch?.stopReason !== 'merged'
                && conv.linkedPullRequest?.state !== 'merged'
                && this.worktrees?.restoreWorktree
                && !fs.existsSync(conv.cwd)) {
                void this.worktrees.restoreWorktree({
                    worktreePath: conv.cwd,
                    branch: conv.worktreeBranch,
                    baseCwd: conv.parallelBaseCwd,
                    ownerLogin: conv.ownerLogin,
                });
            }
            const limit = parsePositivePageLimit(req.query.limit, CONVERSATION_PAGE_DEFAULT_LIMIT, CONVERSATION_PAGE_MAX_LIMIT);
            const beforeMessageId = firstString(req.query.before);
            const beforeIndexRaw = firstString(req.query.beforeIndex);
            const totalMessageCount = conv.messages.length;
            let endIndex = totalMessageCount;
            if (beforeMessageId !== undefined) {
                const foundIndex = conv.messages.findIndex(message => message.id === beforeMessageId);
                if (foundIndex >= 0) {
                    endIndex = foundIndex;
                } else if (beforeIndexRaw !== undefined) {
                    const parsed = Number.parseInt(beforeIndexRaw, 10);
                    endIndex = Number.isFinite(parsed) ? Math.max(0, Math.min(totalMessageCount, parsed)) : 0;
                } else {
                    endIndex = 0;
                }
            } else if (beforeIndexRaw !== undefined) {
                const parsed = Number.parseInt(beforeIndexRaw, 10);
                if (Number.isFinite(parsed)) {
                    endIndex = Math.max(0, Math.min(totalMessageCount, parsed));
                }
            }
            const startIndex = Math.max(0, endIndex - limit);
            const page = conv.messages.slice(startIndex, endIndex);
            const messages = compact && firstString(req.query.trim) === '1'
                ? trimMessagesText(conv, page, { includesLast: endIndex === totalMessageCount })
                : page;
            sendJsonMaybeCompressed(req, res, {
                conversationId: conv.id,
                messages,
                totalMessageCount,
                oldestLoadedIndex: startIndex,
                hasOlderMessages: startIndex > 0,
                ...(startIndex > 0 && messages[0]?.id ? { nextBeforeMessageId: messages[0].id } : {}),
            });
        });
        // The whole text behind a trimmed one (`trim=1`), read when the reader opens that tool output.
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/messages/:messageId/events/:eventId`, (req, res) => {
            const conv = this.getConversationIfOwned(req, res, req.params.id, { compact: true });
            if (!conv) {
                return;
            }
            const event = conv.messages.find(message => message.id === req.params.messageId)
                ?.traceEvents?.find(candidate => candidate.id === req.params.eventId);
            if (!event) {
                res.status(404).json({ error: 'Step not found.' });
                return;
            }
            res.setHeader?.('Cache-Control', 'private, no-cache');
            sendJsonMaybeCompressed(req, res, event);
        });
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id`, (req, res) => {
            // Snapshot cut: flush first so `{epoch, seq}` covers every event reflected in the document.
            const cursor = this.snapshotCursor();
            const compact = firstString(req.query.compact) === '1';
            const trim = compact && firstString(req.query.trim) === '1';
            const owned = this.getConversationIfOwned(req, res, req.params.id, { compact });
            if (!owned) {
                return;
            }
            const conv = this.withSecretRequestPending(owned);
            // If an active conversation's ephemeral worktree vanished (e.g. after a container
            // redeploy), warm-restore it in the background from its branch so diffs, files, and
            // follow-up turns work seamlessly without re-creating already-merged worktrees.
            if (conv.worktreeBranch
                && conv.parallelBaseCwd
                && conv.cwd !== conv.parallelBaseCwd
                && conv.pullRequestWatch?.stopReason !== 'merged'
                && conv.linkedPullRequest?.state !== 'merged'
                && this.worktrees?.restoreWorktree
                && !fs.existsSync(conv.cwd)) {
                void this.worktrees.restoreWorktree({
                    worktreePath: conv.cwd,
                    branch: conv.worktreeBranch,
                    baseCwd: conv.parallelBaseCwd,
                    ownerLogin: conv.ownerLogin,
                });
            }
            const limitRaw = firstString(req.query.limit);
            const limit = limitRaw !== undefined
                ? parsePositivePageLimit(limitRaw, CONVERSATION_PAGE_DEFAULT_LIMIT, 1000)
                : undefined;
            const etag = buildConversationEtag(conv, limit, compact, trim);
            if (typeof res.setHeader === 'function') {
                res.setHeader('ETag', etag);
                res.setHeader('Cache-Control', 'private, no-cache');
                res.setHeader('X-Qaap-Live-Epoch', cursor.epoch);
                res.setHeader('X-Qaap-Live-Seq', String(cursor.seq));
            }
            if (firstString(req.headers?.['if-none-match']) === etag) {
                if (typeof res.sendStatus === 'function') {
                    res.sendStatus(304);
                } else {
                    res.status(304).end?.();
                }
                return;
            }
            sendJsonMaybeCompressed(req, res, {
                ...pageConversation(conv, limit, trim),
                // A page cannot answer this about the messages before it (see the dev preview autopilot).
                ...(limit === undefined ? {} : {
                    devPreviewRequested: conv.messages.some(message => message.role === 'user' && messageRequestsDevPreview(message.content)),
                    summary: toConversationSummary(conv),
                }),
                ...cursor,
            });
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/messages`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
                return;
            }
            await this.handlePostMessage(req, res);
        }));
        app.delete(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/queued-messages/:queuedMessageId`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handleCancelQueuedMessage(req, res);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/queued-messages/:queuedMessageId/dispatch`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
                return;
            }
            await this.handleDispatchQueuedMessage(req, res);
        }));
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/ag-ui/events`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handlePostAgUiEvent(req, res);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/preview-bootstrap-failure`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handlePostPreviewBootstrapFailure(req, res);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/visual-verifications`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
                return;
            }
            await this.handlePostVisualVerification(req, res);
        }));
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/visual-repair`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            const body = (req.body ?? {}) as { sourceAgentMessageId?: unknown };
            const sourceAgentMessageId = typeof body.sourceAgentMessageId === 'string' ? body.sourceAgentMessageId.trim() : '';
            if (!sourceAgentMessageId) {
                res.status(400).json({ error: 'sourceAgentMessageId is required.' });
                return;
            }
            void this.store.startVisualRepairProposal(req.params.id, sourceAgentMessageId).then(conv => {
                if (!conv) {
                    res.status(409).json({ error: 'No open repair proposal on that message.' });
                    return;
                }
                sendJsonMaybeCompressed(req, res, conv);
            }, (error: unknown) => {
                res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
            });
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/visual-verification-failures`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
                return;
            }
            await this.handlePostVisualVerificationFailure(req, res);
        }));
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/git-actions`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handlePostGitAction(req, res);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/visual-evidence-images`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
                return;
            }
            await this.handlePostVisualEvidenceImage(req, res);
        }));
        app.patch(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handleUpdate(req, res);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/task-pull-request/consent`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
                return;
            }
            await this.handleTaskPullRequestConsent(req, res);
        }));
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/task-pull-request/commits`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (this.getConversationIfOwned(req, res, req.params.id as string)) {
                const pending = await this.taskPullRequests?.hasUnpublishedCommits(req.params.id as string) ?? false;
                res.json({ pending } satisfies QaapTaskPullRequestCommitsResponse);
            }
        }));
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/task-pull-request/commits`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (this.getConversationIfOwned(req, res, req.params.id as string)) {
                await this.handlePushOwnCommits(req, res);
            }
        }));
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/pull-request-watch`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
                return;
            }
            await this.handleStartPullRequestWatch(req, res);
        }));
        app.delete(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/pull-request-watch`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handleStopPullRequestWatch(req, res);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/pull-request-watch/merge-when-ready`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handleMergeWhenReady(req, res);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/pull-request-watch/autofix/retry`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
                return;
            }
            await this.handleRetryPullRequestAutofix(req, res);
        }));
        app.delete(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/background-jobs/:jobId`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handleStopBackgroundJob(req, res);
        });
        app.patch(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/task-plan`, (req, res) => {
            this.handleTaskPlan(req, res, plans => plans.edit(req.params.id, (req.body ?? {}) as QaapTaskPlanEditRequest));
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/task-plan/run`, (req, res) => {
            this.handleTaskPlan(req, res, plans => plans.run(req.params.id));
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/task-plan/run-single`, (req, res) => {
            this.handleTaskPlan(req, res, plans => plans.runSingle(req.params.id));
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/task-plan/cancel`, (req, res) => {
            this.handleTaskPlan(req, res, plans => plans.cancel(req.params.id));
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/worktree/apply`, QaapAsyncRoute.wrap('qaap-agent-conversation', (req, res) => this.handleApplyWorktree(req, res)));
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/fork`, (req, res) => {
            const conv = this.getConversationIfOwned(req, res, req.params.id);
            if (!conv) {
                return;
            }
            const forked = this.store.fork(req.params.id);
            if (!forked) {
                res.status(404).json({ error: 'Conversation not found.' });
                return;
            }
            res.status(201);
            sendJsonMaybeCompressed(req, res, forked);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/cancel`, (req, res) => this.handleCancel(req, res));
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/goal-loop`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handleGoalLoop(res, req.params.id, runner => runner.status(req.params.id));
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/goal-loop/start`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            const raw = (req.body ?? {}) as Partial<QaapStartAgentGoalLoopRequest>;
            const resolvedAttachments = this.resolveRequestAttachments(res, this.auth.resolveUserLogin(this.auth.authenticate(req)), raw.attachments);
            if (!resolvedAttachments) {
                return;
            }
            // Never the client's own `resolvedAttachments`: only refs the store resolved for this owner.
            const body: Partial<QaapStartAgentGoalLoopRequest> = { ...raw, resolvedAttachments: resolvedAttachments.length ? resolvedAttachments : undefined };
            this.handleGoalLoop(res, req.params.id, runner => runner.start(req.params.id, body), 201);
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/goal-loop/cancel`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            this.handleGoalLoop(res, req.params.id, runner => runner.cancel(req.params.id));
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/limit-resume`, (req, res) => {
            if (!this.getConversationIfOwned(req, res, req.params.id)) {
                return;
            }
            const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
            if (typeof enabled !== 'boolean' || !this.limitResumes) {
                res.status(400).json({ error: '"enabled" must be a boolean.' });
                return;
            }
            try {
                res.json(this.limitResumes.setByPerson(req.params.id, enabled));
            } catch {
                res.status(409).json({ error: nls.localize('qaap/agentConversation/noLimitToWaitFor', 'This task is not waiting for a usage limit.') });
            }
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/retry`, (req, res) => {
            void (async () => {
                const owned = this.getConversationIfOwned(req, res, req.params.id);
                if (!owned || !await this.ensureConversationWorkspaceReady(this.auth.authenticate(req), owned, res)) {
                    return;
                }
                try {
                    const body = (req.body ?? {}) as {
                        force?: unknown;
                        agentId?: unknown;
                        agentModel?: unknown;
                    };
                    const force = body.force === true;
                    const agentId = typeof body.agentId === 'string' && body.agentId.trim()
                        ? body.agentId.trim()
                        : undefined;
                    if (agentId && this.rejectUnavailableHarness(res, agentId, '', !!owned.delegation)) {
                        return;
                    }
                    const rawModel = body.agentModel;
                    const agentModel = rawModel && typeof rawModel === 'object'
                        && typeof (rawModel as { modelId?: unknown }).modelId === 'string'
                        && (rawModel as { modelId: string }).modelId.trim()
                        ? rawModel as QaapCreateAgentConversationRequest['agentModel']
                        : undefined;
                    const conv = await this.store.retry(req.params.id, {
                        force,
                        ...(agentId ? { agentId } : {}),
                        ...(agentModel ? { agentModel } : {}),
                    });
                    sendJsonMaybeCompressed(req, res, conv);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    const status = message.includes('not found') ? 404 : 400;
                    res.status(status).json({ error: message });
                }
            })();
        });
        // Old turns saved only totals. Resolve both immutable objects server-side from the owned conversation.
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/checkpoints/:checkpointId/files`, QaapAsyncRoute.wrap('qaap-agent-conversation', async (req, res) => {
            const conv = this.getConversationIfOwned(req, res, req.params.id as string);
            if (!conv) {
                return;
            }
            const post = conv.checkpoints?.find(cp => cp.id === req.params.checkpointId && !cp.kind && !cp.restoredFrom);
            if (post?.fileSummary) {
                res.json(post.fileSummary);
                return;
            }
            const pre = post && findPreTurnCheckpoint(conv, post.messageId);
            if (!post || !pre || pre.capturedAt > post.capturedAt || post.added === undefined || post.removed === undefined) {
                res.sendStatus(404);
                return;
            }
            const diff = await computeTreeDiff(conv.cwd, pre.commit, post.commit, (cwd, args) => this.store.readGit(cwd, args));
            if (!diff || diff.added !== post.added || diff.removed !== post.removed) {
                res.sendStatus(404);
                return;
            }
            res.json(summarizeTurnFiles(diff.files));
        }));
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/checkpoints/:checkpointId/restore`, (req, res) => {
            void (async () => {
                if (!this.getConversationIfOwned(req, res, req.params.id)) {
                    return;
                }
                try {
                    const conv = await this.store.restoreCheckpoint(
                        req.params.id,
                        req.params.checkpointId,
                        parseRewindRestoreOptions(req.body),
                    );
                    if (!conv) {
                        res.status(404).json({ error: 'Conversation not found.' });
                        return;
                    }
                    sendJsonMaybeCompressed(req, res, conv);
                } catch (error) {
                    const status = error instanceof QaapRewindConfirmationRequiredError ? 409 : 400;
                    res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
                }
            })();
        });
        app.get(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/rewind/preview`, (req, res) => {
            void (async () => {
                if (!this.getConversationIfOwned(req, res, req.params.id)) {
                    return;
                }
                const checkpointId = typeof req.query.checkpoint === 'string' ? req.query.checkpoint : undefined;
                const messageId = typeof req.query.messageId === 'string' ? req.query.messageId : undefined;
                try {
                    const preview = await this.store.previewRewind(req.params.id, { checkpointId, messageId });
                    if (!preview) {
                        res.status(404).json({ error: 'Conversation not found.' });
                        return;
                    }
                    res.json(preview);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    const status = message === 'Message not found.' || message === 'Checkpoint not found.' ? 404 : 400;
                    res.status(status).json({ error: message });
                }
            })();
        });
        app.post(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id/messages/:messageId/rewind`, (req, res) => {
            void (async () => {
                if (!this.getConversationIfOwned(req, res, req.params.id)) {
                    return;
                }
                try {
                    const conv = await this.store.rewindToMessage(
                        req.params.id,
                        req.params.messageId,
                        parseRewindRestoreOptions(req.body),
                    );
                    if (!conv) {
                        res.status(404).json({ error: 'Conversation not found.' });
                        return;
                    }
                    sendJsonMaybeCompressed(req, res, conv);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    const status = error instanceof QaapRewindConfirmationRequiredError ? 409 : message === 'Message not found.' ? 404 : 400;
                    res.status(status).json({ error: message });
                }
            })();
        });
        app.delete(`${QAAP_AGENT_CONVERSATION_API_PATH}/:id`, (req, res) => this.handleDelete(req, res));
    }

    /**
     * Permanently deletes an owned conversation. `?keepDirtyWorktree=1` (the Settings → Projects "Delete" action) keeps
     * the thread's own worktree and branch when the worktree holds uncommitted changes: deleting the thread must never
     * silently discard the user's work.
     */
    protected handleDelete(req: Request, res: Response): void {
        const conv = this.getConversationIfOwned(req, res, req.params.id as string);
        if (!conv) {
            return;
        }
        const tasksExit = this.store.stopForDeletion(req.params.id as string);
        const ok = this.store.delete(req.params.id as string);
        if (ok) {
            this.closeConversationDevices(req.params.id as string);
            // Read after the delete: its event stops the jobs that Stop left alone.
            const jobsExit = this.backgroundJobs?.waitForJobsExit(req.params.id as string, QAAP_DELETE_PROCESS_EXIT_TIMEOUT_MS);
            const cleanup = (): void => this.cleanupDeletedConversationWorktree(conv, req.query?.keepDirtyWorktree === '1');
            if (tasksExit || jobsExit) {
                void this.afterProcessesExit(conv.id, [tasksExit, jobsExit], cleanup);
            } else {
                cleanup();
            }
        }
        res.status(ok ? 204 : 404).end();
    }

    /** The answer does not wait for this: a process that is still stopping may write in the worktree until it ends. */
    protected async afterProcessesExit(conversationId: string, exits: ReadonlyArray<Promise<boolean> | undefined>, cleanup: () => void): Promise<void> {
        const exited = await Promise.all(exits.map(exit => exit ?? true));
        if (exited.includes(false)) {
            console.warn(`[qaap-delete] a process of ${conversationId} did not end: its worktree is kept`);
            return;
        }
        cleanup();
    }

    onStart(server: http.Server | https.Server): void {
        this.attachWebSocketServer(server);
    }

    /**
     * Bidirectional WebSocket at {@link QAAP_AGENT_CONVERSATION_WS_PATH}. The server sends a
     * `snapshot` on connect (equivalent to GET `/all`) and then streams the same
     * {@link QaapAgentConversationEvent} payloads as SSE. Clients may send `cancel` for
     * instant turn interruption without an extra HTTP round-trip.
     */
    protected attachWebSocketServer(server: http.Server | https.Server): void {
        const wss = new WebSocketServer({ noServer: true, perMessageDeflate: WS_PER_MESSAGE_DEFLATE });

        server.on('upgrade', (request, socket, head) => {
            try {
                const pathname = new URL(request.url ?? '', `http://${request.headers.host}`).pathname;
                if (pathname === QAAP_AGENT_CONVERSATION_WS_PATH) {
                    // Theia's WebSocket validators first (Electron token and origin, the SSH server's connection cookie, the hosted sign-in):
                    // `auth.authenticate` below answers `skip` in the single-user desktop mode, so alone it admits any local caller.
                    void this.upgradeGate.admit(request, socket).then(allowed => {
                        if (allowed && !socket.destroyed) {
                            wss.handleUpgrade(request, socket as import('net').Socket, head, client => {
                                wss.emit('connection', client, request);
                            });
                        }
                    });
                }
            } catch {
                socket.destroy();
            }
        });

        wss.on('connection', (client: WsClient, request: import('http').IncomingMessage) => {
            const ctx = this.auth.authenticate(request as unknown as Request);
            if (ctx.kind === 'unauthorized') {
                client.close(4401, 'Not signed in');
                return;
            }
            const requestUrl = new URL(request.url ?? '', `http://${request.headers.host}`);
            const v2 = requestUrl.searchParams.get('v') === QAAP_AGENT_CONVERSATION_LIVE_PROTOCOL_V2;
            const session = v2 ? new QaapConversationLiveSession({
                log: this.store.eventLog,
                isOwned: entry => this.entryIsOwned(ctx, entry),
                flush: () => this.store.sseBatcher.flush(),
                buildGroups: () => this.filterGroups(ctx, this.store.listAllGroupedByCwd()),
                send: frame => {
                    if (client.readyState === WsClient.OPEN) {
                        client.send(frame);
                    }
                },
            }) : undefined;
            let helloTimer: ReturnType<typeof setTimeout> | undefined;
            let subscription: { dispose(): void };
            if (session) {
                // v2: nothing is sent until `hello` names the resume cursor; a silent client gets a resync.
                helloTimer = setTimeout(() => {
                    helloTimer = undefined;
                    session.hello(undefined, undefined, []);
                }, WS_V2_HELLO_TIMEOUT_MS);
                subscription = this.store.onDidChangeStamped(entry => session.onEntry(entry));
            } else {
                const snapshot = {
                    type: 'snapshot',
                    groups: this.filterGroups(ctx, this.store.listAllGroupedByCwd()),
                };
                client.send(JSON.stringify(snapshot));

                subscription = this.store.onDidChange(event => {
                    if (client.readyState !== WsClient.OPEN) {
                        return;
                    }
                    if (!this.eventIsOwned(ctx, event)) {
                        return;
                    }
                    client.send(JSON.stringify(event));
                });
            }

            client.on('message', data => {
                try {
                    const parsed = parseQaapAgentConversationWsClientMessage(JSON.parse(String(data)));
                    if (!parsed) {
                        return;
                    }
                    if (session && (parsed.op === 'hello' || parsed.op === 'focus' || parsed.op === 'unfocus' || parsed.op === 'ping')) {
                        if (parsed.op === 'hello' && helloTimer !== undefined) {
                            clearTimeout(helloTimer);
                            helloTimer = undefined;
                        }
                        session.handle(parsed);
                        return;
                    }
                    if (parsed.op === 'cancel') {
                        const conv = this.store.get(parsed.conversationId);
                        console.warn(`[qaap-stop] enter conv=${parsed.conversationId} via=ws`);
                        if (conv && this.auth.ownsWorkspacePath(ctx, conv.cwd)) {
                            this.store.cancel(parsed.conversationId);
                        }
                        return;
                    }
                    if (parsed.op === 'ping' && client.readyState === WsClient.OPEN) {
                        client.send(JSON.stringify({ type: 'pong' }));
                    }
                } catch {
                    /* drop malformed client frames */
                }
            });

            const ping = setInterval(() => {
                if (client.readyState === WsClient.OPEN) {
                    client.ping();
                    // App-level heartbeat: browser JS never sees WS protocol pings, so also send a
                    // visible frame the client can use to keep its transport-liveness clock fresh
                    // while the model is slow to produce its first token.
                    if (session) {
                        session.heartbeat();
                    } else {
                        client.send(JSON.stringify({ type: 'heartbeat' }));
                    }
                } else {
                    clearInterval(ping);
                }
            }, WS_PING_MS);

            const cleanup = (): void => {
                clearInterval(ping);
                if (helloTimer !== undefined) {
                    clearTimeout(helloTimer);
                    helloTimer = undefined;
                }
                subscription.dispose();
            };
            client.on('close', cleanup);
            client.on('error', cleanup);
        });
    }

    /** Flushes the SSE batcher and returns the live-feed cursor matching the store state right now. */
    protected snapshotCursor(): { epoch: string; seq: number } {
        this.store.sseBatcher.flush();
        return { epoch: this.store.eventLog.epoch, seq: this.store.eventLog.seq };
    }

    /** Owner filter for a logged event, applied at send time. */
    protected entryIsOwned(ctx: QaapGithubAuthContext, entry: QaapConversationLogEntry): boolean {
        return this.eventIsOwned(ctx, entry.event);
    }

    /** Stops the running turn, unless the task is held by a computer: only that computer can stop it. */
    protected handleCancel(req: Request, res: Response): void {
        const owned = this.getConversationIfOwned(req, res, req.params.id as string);
        if (!owned) {
            return;
        }
        if ((owned.handoff?.movedToDevice || owned.handoff?.pendingDevice) && !isQaapConversationWritableHere(owned)) {
            // The task runs on a computer (or is on its way there): a stop here would answer "stopped" while it goes on.
            res.status(409).json({
                error: owned.handoff.pendingDevice
                    ? nls.localize('theia/qaap/handoff/stopWhileMoving', 'This task is moving to your computer. Stop it again in a moment.')
                    : nls.localize('theia/qaap/handoff/stopOnComputer', 'This task runs on your computer now. Reload the page and stop it again.'),
            });
            return;
        }
        console.warn(`[qaap-stop] enter conv=${req.params.id} via=http`);
        // `userMessageId` narrows the cancel to ONE run of a multitasking session; without
        // it Stop stays session-wide (every live run), which is what the composer Stop does.
        const body = (req.body ?? {}) as { userMessageId?: unknown };
        const userMessageId = typeof body.userMessageId === 'string' ? body.userMessageId.trim() : '';
        const conv = userMessageId
            ? this.store.cancelRun(req.params.id as string, userMessageId)
            : this.store.cancel(req.params.id as string);
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found.' });
            return;
        }
        res.json(conv);
    }

    protected async handleCreate(req: Request, res: Response): Promise<void> {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        const body = (req.body ?? {}) as Partial<QaapCreateAgentConversationRequest>;
        if (typeof body.cwd !== 'string' || !body.cwd) {
            res.status(400).json({ error: '"cwd" is required.' });
            return;
        }
        // For the turn timing log: this work comes before the task exists.
        const prepMarks: Partial<Record<QaapTurnLatencyMark, number>> = { create_request_received: Date.now() };
        // Normalize the client-supplied cwd to the caller's canonical per-user repository path.
        // Legacy/flat, bare-name, and container-root cwds are resolved (or rejected) here so the
        // agent always runs under `/workspace/repos/users/{login}/{owner}/{repo}` in production.
        const requestedCwd = this.resolveSideChatFallbackCwd(ctx, body) ?? body.cwd;
        const resolvedCwd = this.cloneRecovery
            ? await this.cloneRecovery.resolveOwnedRepositoryCwd(ctx, requestedCwd)
            : this.auth.resolveOwnedRepositoryCwd(ctx, requestedCwd);
        if (resolvedCwd.kind === 'needs-project') {
            // A container cwd would hand the agent every repo at once (wrong scope, massive LLM
            // context). The client must send a repository path.
            res.status(400).json({ error: 'Select a project first — this path is the workspace container, not a repository.' });
            return;
        }
        if (resolvedCwd.kind === 'clone-failed') {
            res.status(422).json({ error: resolvedCwd.error, code: QAAP_REPOSITORY_CLONE_UNAVAILABLE_CODE });
            return;
        }
        if (resolvedCwd.kind !== 'ok') {
            this.auth.denyForbidden(res, req, 'agent_conversation', { cwd: body.cwd });
            return;
        }
        const ownerLogin = this.auth.resolveUserLogin(ctx);
        if (this.rejectUnavailableHarness(res, body.agent, body.message, false)) {
            return;
        }
        // Ids only; the refs stored on the first message come from the attachment store, owner-checked.
        const messageAttachments = this.resolveRequestAttachments(res, ownerLogin, body.attachments);
        if (!messageAttachments) {
            return;
        }
        // Idempotency: if this exact client submit (same clientRequestId) already produced a
        // conversation, return it instead of creating a duplicate + a second worktree/task.
        const clientRequestId = typeof (req.body as { clientRequestId?: unknown }).clientRequestId === 'string'
            ? (req.body as { clientRequestId: string }).clientRequestId.trim()
            : undefined;
        const dedupKey = clientRequestId ? `${ownerLogin ?? '_'}:${clientRequestId}` : undefined;
        if (dedupKey) {
            const remembered = this.clientRequestDedup.get(dedupKey);
            const priorId = remembered && this.now() - remembered.at <= QaapAgentConversationEndpoint.CLIENT_REQUEST_DEDUP_TTL_MS
                ? remembered.conversationId
                : undefined;
            const prior = priorId ? this.store.get(priorId) : undefined;
            if (prior) {
                res.status(201).json(prior);
                return;
            }
            // Reserve the key SYNCHRONOUSLY, before the first await (worktree.create / store.create).
            // Otherwise two concurrent requests with the same key both see the map empty and each
            // creates a worktree + conversation (fan-out). A concurrent duplicate is told the create is
            // already in progress rather than spawning a second one.
            if (this.clientRequestInFlight.has(dedupKey)) {
                res.status(409).json({ error: 'A conversation for this request is already being created.' });
                return;
            }
            this.clientRequestInFlight.add(dedupKey);
        }
        let claimedRepo: string | undefined;
        let settleText: ((conv: { id: string } | undefined) => void) | undefined;
        try {
            const baseRef = typeof body.baseRef === 'string' ? body.baseRef.trim() || undefined : undefined;
            // The agent and model are part of it: the same request to two agents at once is a comparison, not a double click.
            const chosenAgent = `${body.agent ?? ''}/${(body.agentModel ?? body.qaiqModel)?.modelId ?? ''}`;
            const textKey = typeof body.message === 'string' && body.message.trim()
                ? `${ownerLogin ?? '_'}\u0000${resolvedCwd.cwd}\u0000${baseRef ?? ''}\u0000${body.message.trim()}\u0000${chosenAgent}\u0000${messageAttachments.map(ref => ref.id).join(',')}`
                : undefined;
            if (textKey) {
                const recent = this.recentTextCreates.get(textKey);
                if (recent && this.now() - recent.at <= QaapAgentConversationEndpoint.TEXT_DEDUP_WINDOW_MS) {
                    const first = await recent.settled;
                    const reused = first ? this.store.get(first.id) : undefined;
                    if (reused) {
                        res.status(201).json(reused);
                        return;
                    }
                }
                settleText = this.reserveTextCreate(textKey);
            }
            // Isolated threads run in their own git worktree, grouped under the originating
            // repository via parallelBaseCwd (see QaapAgentConversationIsolation).
            let cwd = resolvedCwd.cwd;
            let baseCwd: string | undefined;
            let worktreeBranch: string | undefined;
            const repoKey = this.repoKey(cwd);
            let isolation = baseRef ? 'worktree' : this.resolveIsolation(body);
            const isolationMode = resolveTaskIsolationMode();
            if (isolation === 'auto' && isolationMode === 'worktree') {
                isolation = 'worktree';
            }
            const isolatedRetry = isolation === 'worktree' && body.autoBranch === 'isolated';
            const automatic = isolation === 'auto' && (body.autoBranch === 'editing' || body.autoBranch === 'clean');
            let branchOffline = false;
            let startedFrom: string | undefined;
            let isolatedBase: string | undefined;
            if (!baseRef && (automatic || isolatedRetry) && cwdIsGitRepository(cwd)) {
                const isolate = isolatedRetry || this.repoHasActiveThread(repoKey, ownerLogin);
                if (!isolate) {
                    // Reserve before the first Git await so simultaneous submits cannot both switch.
                    claimedRepo = repoKey;
                    this.repoClaims.set(repoKey, 1);
                }
                const result = await this.branchSync.prepareChatBranch(cwd, ownerLogin,
                    ctx.kind === 'authenticated' ? ctx.session?.accessToken : undefined, isolate,
                    () => this.repoHasActiveThread(repoKey, ownerLogin, !!claimedRepo), {
                        editing: body.autoBranch === 'editing',
                        newProject: () => headHasNoFiles(cwd, (gitCwd, args) => this.store.readGit(gitCwd, args)),
                    });
                if (isolatedRetry && !result?.base) {
                    throw new Error(nls.localize('qaap/chatBranch/unavailable', 'Could not resolve the default branch for an isolated workspace.'));
                }
                if (!result) {
                    res.status(409).json({ code: 'dirty_workspace', branchChoice: true, files: [], total: 0 });
                    return;
                }
                if (result.dirty && body.acceptDirty !== true) {
                    res.status(409).json({ code: 'dirty_workspace', ...result.dirty });
                    return;
                }
                isolatedBase = result.base;
                branchOffline = result.offline;
                startedFrom = result.startedFrom;
                if (result.useLegacyIsolation) {
                    // Let the original auto flow check local files and isolate active tasks from HEAD.
                    if (claimedRepo) {
                        this.repoClaims.delete(claimedRepo);
                        claimedRepo = undefined;
                    }
                } else {
                    isolation = isolatedBase ? 'worktree' : 'none';
                }
            }
            // A task that would share the working tree must not silently mix into uncommitted changes
            // the user made outside it: ask first (409 `dirty_workspace`), unless the client accepts the
            // dirt. `QAAP_TASK_ISOLATION=dirty` isolates an 'auto' task instead of asking.
            if (!claimedRepo && isolation !== 'worktree' && !(isolation === 'auto' && this.repoHasActiveThread(repoKey, ownerLogin))) {
                const dirty = await readDirtyWorkspace(cwd, (gitCwd, args) => this.store.readGit(gitCwd, args));
                if (dirty.kind === 'unknown') {
                    // git could not answer: proceed as before rather than blocking the user on a failed check.
                    console.warn(`[qaap] dirty-workspace check failed for ${cwd}, creating the task without it: ${dirty.reason}`);
                } else if (dirty.kind === 'dirty') {
                    if (isolation === 'auto' && isolationMode === 'dirty') {
                        isolation = 'worktree';
                    } else if (body.acceptDirty !== true) {
                        res.status(409).json({ code: 'dirty_workspace', files: dirty.files, total: dirty.total });
                        return;
                    }
                }
            }
            if (isolation === 'worktree' || (isolation === 'auto' && this.repoHasActiveThread(repoKey, ownerLogin))) {
                try {
                    prepMarks.create_worktree_start = Date.now();
                    const worktree = await this.worktrees.create(cwd, ownerLogin, isolation === 'worktree' ? {
                        ref: isolatedBase ?? baseRef,
                        token: ctx.kind === 'authenticated' ? ctx.session?.accessToken : undefined,
                    } : undefined);
                    prepMarks.create_worktree_end = Date.now();
                    baseCwd = cwd;
                    cwd = worktree.worktreePath;
                    worktreeBranch = worktree.branch;
                } catch (error) {
                    // 'auto' never fails the create: a non-git project simply shares its working tree.
                    if (isolation === 'worktree') {
                        throw error;
                    }
                    console.warn(`[qaap] auto worktree isolation unavailable for ${cwd}, sharing the working tree:`, error);
                }
            }
            if (!claimedRepo && !worktreeBranch) {
                // Claim the shared tree until store.create has registered this thread's first turn, so a
                // concurrent 'auto' create on the same repository sees it as active and isolates.
                claimedRepo = repoKey;
                this.repoClaims.set(repoKey, (this.repoClaims.get(repoKey) ?? 0) + 1);
            }
            const approvalPolicyId = typeof body.approvalPolicyId === 'string' ? body.approvalPolicyId.trim() : undefined;
            const toolApprovalRules = parseRequestToolApprovalRules(body.toolApprovalRules, approvalPolicyId);
            await this.warmBilling(ownerLogin);
            if (!(body.agent ?? '').trim()) {
                // Settle the preferred agents' auth probes so the default below is not the keyless
                // fallback merely because the probes have not answered yet (fresh backend start).
                await this.store.taskRunner.defaultAgentFresh(ownerLogin);
            }
            const planTask = !!this.taskPlans && this.taskPlans.shouldPlan(
                { message: body.message, interactionModeId: isQaapPlanCommand(body.message) ? 'plan' : body.interactionModeId, fanOut: typeof body.fanOut === 'boolean' ? body.fanOut : undefined },
                this.resolveCreateAgentId(cwd, body, ownerLogin),
                cwd,
            );
            // A side chat's background goes on its first message, never on the conversation: the conversation
            // preamble is prepended to every turn, and the side chat's later turns must not carry it again.
            const pluginIds = readQaapPluginIds(body.pluginIds);
            const sideChat = this.resolveSideChatFields(ctx, body);
            const sideChatPreamble = sideChat.origin ? parseSideChatContextPreamble(body.contextPreamble) : undefined;
            const conv = this.store.create({
                cwd,
                ...(baseCwd ? { parallelBaseCwd: baseCwd } : {}),
                ...(worktreeBranch ? { worktreeBranch } : {}),
                agent: body.agent,
                title: body.title,
                message: body.message,
                ...(pluginIds ? { pluginIds } : {}),
                ...(messageAttachments.length ? { messageAttachments } : {}),
                // A person is sending this from the composer: the first turn may ask them questions.
                interactiveQuestions: true,
                agentModel: body.agentModel ?? body.qaiqModel,
                qaiqModel: body.agentModel ?? body.qaiqModel,
                autoApprove: body.autoApprove,
                contextPreamble: sideChat.origin ? undefined : body.contextPreamble,
                ...(sideChatPreamble ? { messageContextPreamble: sideChatPreamble } : {}),
                interactionModeId: body.interactionModeId,
                effort: QaapAgentEffort.parse(body.effort),
                approvalPolicyId,
                ...(toolApprovalRules ? { toolApprovalRules } : {}),
                latencyMarks: { ...sanitizeLatencyMarks(body.latencyMarks), ...prepMarks },
                // A side chat is a quick conversation beside another one; other bodies never carry the marker.
                ...sideChat,
                // A multi-step task starts with its read-only planning turn (roadmap H3.1).
                ...(planTask ? { interactionModeId: 'plan', taskPlan: this.taskPlans!.createDraftPlan() } : {}),
            }, ownerLogin);
            // Servers the composer attached before the conversation existed (ids; the registry refuses foreign ones).
            QaapUserMcpCreateAttachments.apply(this.userMcpGateway, ownerLogin, conv.id, (body as { userMcpServerIds?: unknown }).userMcpServerIds);
            if (dedupKey) {
                this.rememberClientRequest(dedupKey, conv.id);
            }
            settleText?.(conv);
            res.status(201).json(branchOffline || startedFrom ? { ...conv, branchOffline, startedFrom } : conv);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[qaap-agent-conversation] create failed owner=${ownerLogin ?? '_'} cwd=${resolvedCwd.cwd}: ${message}`);
            res.status(400).json({ error: message });
        } finally {
            // No-op when the create succeeded; releases any waiter of a failed create so it can retry.
            settleText?.(undefined);
            if (dedupKey) {
                this.clientRequestInFlight.delete(dedupKey);
            }
            if (claimedRepo) {
                const claims = (this.repoClaims.get(claimedRepo) ?? 1) - 1;
                if (claims > 0) {
                    this.repoClaims.set(claimedRepo, claims);
                } else {
                    this.repoClaims.delete(claimedRepo);
                }
            }
        }
    }

    /**
     * Answers 409 `harness_unavailable` when the person explicitly picked a harness this backend cannot
     * run (not installed or not connected). Falling back silently to another CLI would run the turn on a
     * harness they did not choose and mislabel the transcript. An `@mention` in the message still wins
     * (except for a delegated child, which ignores mentions), so it is not rejected here.
     *
     * @returns true when the response was sent and the caller must stop.
     */
    protected rejectUnavailableHarness(res: Response, agent: unknown, content: unknown, delegated: boolean): boolean {
        const requested = typeof agent === 'string' ? agent.trim() : '';
        if (!requested || this.store.isKnownAgentId(requested)) {
            return false;
        }
        const text = typeof content === 'string' ? content : '';
        if (!delegated && text && this.store.extractAgentMentionFromUserMessage(text)) {
            return false;
        }
        let label = requested;
        try {
            label = resolveAgentBrand(requested)?.label ?? requested;
        } catch {
            // The raw id is a fine label.
        }
        res.status(409).json({
            error: nls.localize(
                'qaap/agentConversation/harnessUnavailable',
                '{0} is not installed or not connected on this machine. Connect it or pick another agent.',
                label,
            ),
            code: 'harness_unavailable',
        });
        return true;
    }

    /** The agent the first turn of a create request will run (mirrors the store's resolution). */
    protected resolveCreateAgentId(cwd: string, body: Partial<QaapCreateAgentConversationRequest>, ownerLogin?: string): string | undefined {
        try {
            const seed = (body.agent ?? '').trim() || this.store.taskRunner.defaultAgent(ownerLogin);
            return this.store.resolveTurnAgent({ id: '', cwd, agentId: seed, title: '', status: 'idle', createdAt: 0, updatedAt: 0, messages: [] }, (body.message ?? '').trim(), body.agent);
        } catch {
            return undefined;
        }
    }

    /** Effective isolation of a create request; the legacy `worktree` boolean maps to 'worktree' / 'none'. */
    protected resolveIsolation(body: Partial<QaapCreateAgentConversationRequest>): QaapAgentConversationIsolation {
        if (body.isolation === 'worktree' || body.isolation === 'none' || body.isolation === 'auto') {
            return body.isolation;
        }
        return body.worktree === true ? 'worktree' : body.worktree === false ? 'none' : 'auto';
    }

    /** Comparable repository path (Windows paths are case-insensitive). */
    protected repoKey(cwd: string): string {
        const resolved = path.resolve(cwd);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    }

    /**
     * True when another thread runs in `baseCwd`'s own working tree, so merging into it now would change files
     * under that agent. A thread in its own worktree (including the one being merged) does not count.
     */
    isWorkingTreeBusy(baseCwd: string, ownerLogin: string | undefined): boolean {
        return this.repoHasActiveThread(this.repoKey(baseCwd), ownerLogin);
    }

    /**
     * True when a create sharing this repository's working tree is in flight, or another thread of this
     * owner in that same working tree has a queued or running turn. Threads in their own worktree do not
     * occupy it.
     */
    protected repoHasActiveThread(repoKey: string, ownerLogin: string | undefined, ownsClaim = false): boolean {
        if ((this.repoClaims.get(repoKey) ?? 0) > (ownsClaim ? 1 : 0)) {
            return true;
        }
        const conversationsMap: Map<string, QaapAgentConversation> = this.store.conversations;
        if (conversationsMap instanceof QaapTrackedConversationMap) {
            for (const summary of conversationsMap.listSummaries()) {
                const convOwner = conversationsMap.getOwnerLogin(summary.id);
                if (convOwner && convOwner !== ownerLogin) {
                    continue;
                }
                if (this.repoKey(summary.cwd) === repoKey && this.store.getActiveTaskIdsForConversation(summary.id).length > 0) {
                    return true;
                }
            }
            return false;
        }
        for (const conv of conversationsMap.values()) {
            if (conv.ownerLogin && conv.ownerLogin !== ownerLogin) {
                continue;
            }
            if (this.repoKey(conv.cwd) === repoKey && this.store.getActiveTaskIdsForConversation(conv.id).length > 0) {
                return true;
            }
        }
        return false;
    }

    /** Record a client request → conversation mapping, evicting the oldest entry past the cap. */
    protected rememberClientRequest(dedupKey: string, conversationId: string): void {
        this.clientRequestDedup.delete(dedupKey);
        this.clientRequestDedup.set(dedupKey, { conversationId, at: this.now() });
        while (this.clientRequestDedup.size > QaapAgentConversationEndpoint.CLIENT_REQUEST_DEDUP_MAX) {
            const oldest = this.clientRequestDedup.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.clientRequestDedup.delete(oldest);
        }
    }

    /** Wall clock for the dedup windows; overridable in tests. */
    protected now(): number {
        return Date.now();
    }

    /**
     * Claims the text window for a create about to run: a later same-text create within the window awaits this
     * one. Returns the resolver that settles the claim with the created conversation, or `undefined` on failure.
     */
    protected reserveTextCreate(textKey: string): (conv: { id: string } | undefined) => void {
        let resolve: (conv: { id: string } | undefined) => void = () => undefined;
        const settled = new Promise<{ id: string } | undefined>(done => {
            resolve = done;
        });
        this.recentTextCreates.delete(textKey);
        this.recentTextCreates.set(textKey, { at: this.now(), settled });
        while (this.recentTextCreates.size > QaapAgentConversationEndpoint.TEXT_DEDUP_MAX) {
            const oldest = this.recentTextCreates.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            this.recentTextCreates.delete(oldest);
        }
        return resolve;
    }

    /**
     * Before a turn runs in an existing conversation, clone its project again when the clone is gone
     * from disk. False once a readable 422 was sent because that clone could not be restored.
     */
    protected async restoreMissingClone(ctx: QaapGithubAuthContext, cwd: string, res: Response): Promise<boolean> {
        const resolved = this.cloneRecovery ? await this.cloneRecovery.resolveOwnedRepositoryCwd(ctx, cwd) : undefined;
        if (resolved?.kind === 'clone-failed') {
            res.status(422).json({ error: resolved.error, code: QAAP_REPOSITORY_CLONE_UNAVAILABLE_CODE });
            return false;
        }
        return true;
    }

    /**
     * Ensures both the repository clone and, for isolated worktree conversations, the managed
     * worktree directory exist on disk before a turn or retry executes.
     */
    protected async ensureConversationWorkspaceReady(
        ctx: QaapGithubAuthContext,
        conv: {
            readonly cwd: string;
            readonly parallelBaseCwd?: string;
            readonly worktreeBranch?: string;
            readonly ownerLogin?: string;
        },
        res: Response,
    ): Promise<boolean> {
        const baseCwd = conv.parallelBaseCwd?.trim() || conv.cwd;
        if (!await this.restoreMissingClone(ctx, baseCwd, res)) {
            return false;
        }
        if (conv.worktreeBranch && conv.parallelBaseCwd && conv.cwd !== conv.parallelBaseCwd && this.worktrees?.restoreWorktree) {
            await this.worktrees.restoreWorktree({
                worktreePath: conv.cwd,
                branch: conv.worktreeBranch,
                baseCwd: conv.parallelBaseCwd,
                ownerLogin: conv.ownerLogin,
            });
        }
        return true;
    }

    protected async handlePostMessage(req: Request, res: Response): Promise<void> {
        const body = (req.body ?? {}) as Partial<QaapPostAgentMessageRequest>;
        const content = typeof body.content === 'string' ? body.content.trim() : '';
        const pluginIds = readQaapPluginIds(body.pluginIds);
        const attachments = this.resolveRequestAttachments(res, this.auth.resolveUserLogin(this.auth.authenticate(req)), body.attachments);
        if (!attachments) {
            return;
        }
        // A message may be only attachments (an image with no text).
        if (!content && !attachments.length) {
            res.status(400).json({ error: '"content" must be a non-empty string.' });
            return;
        }
        const agent = typeof body.agent === 'string' ? body.agent.trim() : undefined;
        const agentModel = body.agentModel ?? body.qaiqModel;
        const rawClientMessageId = typeof body.clientMessageId === 'string' ? body.clientMessageId.trim() : '';
        const clientMessageId = /^[A-Za-z0-9._:-]{1,160}$/.test(rawClientMessageId)
            ? rawClientMessageId
            : undefined;
        const queueOnly = body.queueOnly === true;
        try {
            const autoApprove = typeof body.autoApprove === 'boolean' ? body.autoApprove : undefined;
            const interactionModeId = typeof body.interactionModeId === 'string' ? body.interactionModeId.trim() : undefined;
            const approvalPolicyId = typeof body.approvalPolicyId === 'string' ? body.approvalPolicyId.trim() : undefined;
            const toolApprovalRules = parseRequestToolApprovalRules(body.toolApprovalRules, approvalPolicyId);
            const deliveryMode: QaapMessageDeliveryMode =
                body.deliveryMode === 'queue' || body.deliveryMode === 'parallel' || body.deliveryMode === 'interrupt'
                    ? body.deliveryMode
                    : QAAP_DEFAULT_DELIVERY_MODE;
            const parent = this.store.get(req.params.id as string);
            const ctx = this.auth.authenticate(req);
            if (parent && !await this.ensureConversationWorkspaceReady(ctx, parent, res)) {
                return;
            }
            if (this.rejectUnavailableHarness(res, agent, content, !!parent?.delegation)) {
                return;
            }
            // Cache warm-up only: the turn's access check does not read billing, and the turn path
            // creates the same account in the background anyway, so the message need not wait for it.
            void this.warmBilling(this.auth.resolveUserLogin(ctx) ?? parent?.ownerLogin).catch(() => undefined);
            const conv = this.store.postUserMessage(
                req.params.id as string,
                content,
                agent || undefined,
                agentModel,
                autoApprove,
                interactionModeId,
                approvalPolicyId,
                toolApprovalRules,
                sanitizeLatencyMarks(body.latencyMarks),
                // A person sent this from the composer, so the turn may ask them questions mid-turn.
                {
                    interactiveQuestions: true,
                    ...(pluginIds ? { pluginIds } : {}),
                    ...(attachments.length ? { attachments } : {}),
                    ...(clientMessageId ? { clientMessageId } : {}),
                    ...(queueOnly ? { queueOnly: true } : {}),
                },
                deliveryMode,
                QaapAgentEffort.parse(body.effort),
            );
            this.sendPostedConversation(req, res, conv);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (error instanceof QaapMaxConcurrentRunsError) {
                // Not a failed send: the session is already running the maximum number of agents,
                // so the client queues the message instead of reporting an error to the user.
                res.status(429).json({ error: message, code: error.code });
                return;
            }
            res.status(message === 'Conversation not found.' ? 404 : 400).json({ error: message });
        }
    }

    /**
     * Reply of a message POST. A client that passes `limit` gets the same page `GET /:id` would give it plus the
     * summary of the whole conversation; one that does not (older apps) gets the whole document, as before.
     * Both are compressed when the client accepts it.
     */
    protected sendPostedConversation(req: Request, res: Response, conv: QaapAgentConversation): void {
        res.status(202);
        const limitRaw = firstString(req.query?.limit);
        if (limitRaw === undefined) {
            sendJsonMaybeCompressed(req, res, conv);
            return;
        }
        const compact = firstString(req.query.compact) === '1';
        const document = (compact ? this.store.get(conv.id, { compact }) : undefined) ?? conv;
        const limit = parsePositivePageLimit(limitRaw, CONVERSATION_PAGE_DEFAULT_LIMIT, 1000);
        sendJsonMaybeCompressed(req, res, {
            ...pageConversation(this.withSecretRequestPending(document), limit, compact && firstString(req.query.trim) === '1'),
            summary: toConversationSummary(conv),
        });
    }

    protected handleCancelQueuedMessage(req: Request, res: Response): void {
        const queuedMessageId = req.params.queuedMessageId as string;
        if (!queuedMessageId) {
            res.status(400).json({ error: '"queuedMessageId" is required.' });
            return;
        }
        const conv = this.store.cancelQueuedMessage(req.params.id as string, queuedMessageId);
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found.' });
            return;
        }
        res.status(200);
        sendJsonMaybeCompressed(req, res, conv);
    }

    protected async handleDispatchQueuedMessage(req: Request, res: Response): Promise<void> {
        const body = (req.body ?? {}) as Partial<{ deliveryMode?: string }>;
        const queuedMessageId = req.params.queuedMessageId as string;
        if (!queuedMessageId) {
            res.status(400).json({ error: '"queuedMessageId" is required.' });
            return;
        }
        const deliveryMode = body.deliveryMode === 'queue' || body.deliveryMode === 'parallel' || body.deliveryMode === 'interrupt'
            ? body.deliveryMode
            : QAAP_DEFAULT_DELIVERY_MODE;
        try {
            const conv = this.store.dispatchQueuedMessage(req.params.id as string, queuedMessageId, deliveryMode);
            if (!conv) {
                res.status(404).json({ error: 'Conversation not found.' });
                return;
            }
            res.status(202);
            sendJsonMaybeCompressed(req, res, conv);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            res.status(message === 'Conversation not found.' ? 404 : 400).json({ error: message });
        }
    }

    protected handlePostAgUiEvent(req: Request, res: Response): void {
        const body = (req.body ?? {}) as Partial<QaapPostAgUiTranscriptEventRequest>;
        const event = body.event;
        if (!event || typeof event !== 'object' || typeof (event as { type?: unknown }).type !== 'string') {
            res.status(400).json({ error: '"event" must be an AG-UI event object with a string "type".' });
            return;
        }
        const conv = this.store.applyAgUiTranscriptEvent(req.params.id as string, event as QaapAgUiEvent);
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found.' });
            return;
        }
        res.status(202).json({ ok: true, conversationId: conv.id, status: conv.status });
    }

    protected handlePostPreviewBootstrapFailure(req: Request, res: Response): void {
        const body = (req.body ?? {}) as Partial<QaapPostPreviewBootstrapFailureRequest>;
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (!reason) {
            res.status(400).json({ error: '"reason" must be a non-empty string.' });
            return;
        }
        const conv = this.store.reportPreviewBootstrapFailure(req.params.id as string, reason);
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found or preview failure cannot be recorded yet.' });
            return;
        }
        res.json(conv);
    }

    /** Clamped validation shared by the single-shot header and the per-step flow payload. */
    protected sanitizeVisualResult(parsed: Partial<QaapPreviewVisualValidationResult> | undefined): QaapPreviewVisualValidationResult | undefined {
        if (!parsed
            || (parsed.status !== 'passed' && parsed.status !== 'warning' && parsed.status !== 'failed')
            || typeof parsed.summary !== 'string'
            || !Array.isArray(parsed.issues)
            || !parsed.issues.every(issue => typeof issue === 'string')) {
            return undefined;
        }
        // A client cannot label the evidence `passed` while explicitly declaring it non-ready.
        // Normalize the contradictory payload to a hard failure so transport reachability (HTTP
        // 200) can never bypass the render gate or the automatic repair loop.
        const status = parsed.status === 'passed' && parsed.readiness === 'failed'
            ? 'failed'
            : parsed.status;
        return {
            status,
            readiness: status === 'passed'
                ? 'render_ready'
                : 'failed',
            summary: parsed.summary.slice(0, 500),
            issues: parsed.issues.slice(0, 10).map(issue => issue.slice(0, 300)),
        };
    }

    /** Streams and validates an image/png request body; writes the error response on failure. */
    protected async readPngBody(req: Request, res: Response): Promise<Buffer | undefined> {
        if (req.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'image/png') {
            res.status(415).json({ error: 'Visual evidence must be an image/png body.' });
            return undefined;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        try {
            for await (const raw of req) {
                const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                total += chunk.length;
                if (total > VISUAL_EVIDENCE_MAX_BYTES) {
                    res.status(413).json({ error: 'Visual evidence exceeds the 5 MB limit.' });
                    return undefined;
                }
                chunks.push(chunk);
            }
        } catch {
            res.status(400).json({ error: 'Could not read visual evidence.' });
            return undefined;
        }
        const png = Buffer.concat(chunks);
        if (png.length < 8 || !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
            res.status(400).json({ error: 'Visual evidence is not a valid PNG.' });
            return undefined;
        }
        return png;
    }

    protected async handlePostVisualEvidenceImage(req: Request, res: Response): Promise<void> {
        const png = await this.readPngBody(req, res);
        if (!png) {
            return;
        }
        try {
            const evidenceId = await this.store.saveVisualEvidenceImage(req.params.id as string, png);
            if (!evidenceId) {
                res.status(409).json({ error: 'Evidence could not be stored (conversation missing or storage cap reached).' });
                return;
            }
            res.status(201).json({ evidenceId });
        } catch (error) {
            res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    /** JSON finalize of a walked flow: attach the already-uploaded step images in one block. */
    protected async handlePostVisualVerificationFlow(req: Request, res: Response): Promise<void> {
        const body = (req.body ?? {}) as { targetMessageId?: unknown; steps?: unknown; previewUrl?: unknown };
        const targetMessageId = typeof body.targetMessageId === 'string' ? body.targetMessageId.trim() : '';
        const previewUrl = normalizeQaapVisualPreviewUrl(typeof body.previewUrl === 'string' ? body.previewUrl : undefined);
        const rawSteps = Array.isArray(body.steps) ? body.steps as Partial<{
            label: unknown; evidenceId: unknown; result: unknown;
        }>[] : [];
        const steps: { label: string; evidenceId: string; result: QaapPreviewVisualValidationResult }[] = [];
        for (const raw of rawSteps.slice(0, 6)) {
            const result = this.sanitizeVisualResult(raw.result as Partial<QaapPreviewVisualValidationResult> | undefined);
            if (typeof raw.label !== 'string' || !raw.label.trim() || typeof raw.evidenceId !== 'string' || !result) {
                res.status(400).json({ error: 'Each step needs label, evidenceId, and a valid result.' });
                return;
            }
            steps.push({ label: raw.label.trim().slice(0, 80), evidenceId: raw.evidenceId.trim(), result });
        }
        if (!targetMessageId || steps.length === 0) {
            res.status(400).json({ error: 'targetMessageId and at least one step are required.' });
            return;
        }
        try {
            const conv = await this.store.recordVisualVerificationFlow(req.params.id as string, steps, targetMessageId, previewUrl);
            if (!conv) {
                res.status(404).json({ error: 'Conversation, agent response, or evidence not found.' });
                return;
            }
            res.status(201).json(conv);
        } catch (error) {
            res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    protected async handlePostVisualVerification(req: Request, res: Response): Promise<void> {
        if (req.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json') {
            await this.handlePostVisualVerificationFlow(req, res);
            return;
        }
        const encoded = req.get('x-qaap-visual-result');
        let result: QaapPreviewVisualValidationResult | undefined;
        try {
            result = this.sanitizeVisualResult(
                JSON.parse(decodeURIComponent(encoded ?? '')) as Partial<QaapPreviewVisualValidationResult>,
            );
        } catch {
            /* validated below */
        }
        if (!result) {
            res.status(400).json({ error: 'Missing or invalid x-qaap-visual-result metadata.' });
            return;
        }
        const png = await this.readPngBody(req, res);
        if (!png) {
            return;
        }
        try {
            const target = req.get('x-qaap-visual-target')?.trim() || undefined;
            const previewUrl = normalizeQaapVisualPreviewUrl(req.get('x-qaap-visual-preview'));
            const conv = await this.store.recordVisualVerification(req.params.id as string, result, png, target, previewUrl);
            if (!conv) {
                res.status(404).json({ error: 'Conversation or agent response not found.' });
                return;
            }
            res.status(201).json(conv);
        } catch (error) {
            res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    protected async handlePostVisualVerificationFailure(req: Request, res: Response): Promise<void> {
        const body = (req.body ?? {}) as { reason?: unknown; targetMessageId?: unknown; retryForCodeChanges?: unknown };
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        const targetMessageId = typeof body.targetMessageId === 'string' ? body.targetMessageId.trim() : '';
        if (!reason || !targetMessageId) {
            res.status(400).json({ error: 'reason and targetMessageId are required.' });
            return;
        }
        const conv = await this.store.recordVisualVerificationFailure(
            req.params.id as string,
            reason,
            targetMessageId,
            body.retryForCodeChanges !== false,
        );
        if (!conv) {
            res.status(404).json({ error: 'Conversation or agent response not found.' });
            return;
        }
        res.json(conv);
    }

    protected handlePostGitAction(req: Request, res: Response): void {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const metadata = this.sanitizeGitActionMetadata(body);
        if (!metadata) {
            res.status(400).json({ error: 'action and label are required.' });
            return;
        }
        const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : undefined;
        const replaceMessageId = typeof body.replaceMessageId === 'string' ? body.replaceMessageId.trim() : undefined;
        const baselineCommit = typeof body.baselineCommit === 'string' && /^[0-9a-f]{40,64}$/.test(body.baselineCommit.trim())
            ? body.baselineCommit.trim()
            : undefined;
        const conv = this.store.recordGitAction(req.params.id as string, metadata, { messageId, replaceMessageId, baselineCommit });
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found.' });
            return;
        }
        res.status(201).json(conv);
    }

    protected sanitizeGitActionMetadata(body: unknown): ComposerGitActionDisplayMetadata | undefined {
        const value = (body ?? {}) as Partial<ComposerGitActionDisplayMetadata>;
        const action = typeof value.action === 'string' ? value.action.trim() : '';
        const label = typeof value.label === 'string' ? value.label.trim().slice(0, 120) : '';
        if (!action || !label) {
            return undefined;
        }
        const allowed = new Set([
            'create-branch-commit',
            'create-branch-commit-push',
            'commit-push',
            'commit',
            'commit-create-pr',
        ]);
        if (!allowed.has(action)) {
            return undefined;
        }
        const commitHash = typeof value.commitHash === 'string' && /^[0-9a-f]{4,40}$/i.test(value.commitHash.trim())
            ? value.commitHash.trim().slice(0, 16)
            : undefined;
        const commitMessage = typeof value.commitMessage === 'string'
            ? value.commitMessage.split(/\r?\n/, 1)[0]?.trim().slice(0, 140) || undefined
            : undefined;
        return {
            action: action as import('@theia/qaap-shared-core/lib/common/qaap-git-review').QaapGitCommitWorkflowAction,
            label,
            status: value.status === 'failed'
                ? 'failed'
                : value.status === 'running'
                    ? 'running'
                    : 'completed',
            ...(typeof value.branch === 'string' && value.branch.trim() ? { branch: value.branch.trim().slice(0, 120) } : {}),
            ...(typeof value.files === 'number' && value.files >= 0 ? { files: value.files } : {}),
            ...(typeof value.insertions === 'number' && value.insertions >= 0 ? { insertions: value.insertions } : {}),
            ...(typeof value.deletions === 'number' && value.deletions >= 0 ? { deletions: value.deletions } : {}),
            ...(value.status === 'failed' && typeof value.error === 'string' && value.error.trim()
                ? { error: value.error.trim().slice(0, COMPOSER_GIT_ACTION_ERROR_MAX_CHARS) }
                : {}),
            ...(commitHash ? { commitHash } : {}),
            ...(commitMessage ? { commitMessage } : {}),
        };
    }

    protected handleUpdate(req: Request, res: Response): void {
        const body = (req.body ?? {}) as Partial<QaapUpdateAgentConversationRequest>;
        const patch: { -readonly [K in keyof QaapUpdateAgentConversationRequest]: QaapUpdateAgentConversationRequest[K] } = {};
        if (typeof body.title === 'string') {
            const title = body.title.trim();
            if (!title) {
                res.status(400).json({ error: '"title" must be a non-empty string.' });
                return;
            }
            patch.title = title;
        }
        if (typeof body.priority === 'boolean') {
            patch.priority = body.priority;
        }
        if (typeof body.paused === 'boolean') {
            patch.paused = body.paused;
        }
        if (typeof body.archived === 'boolean') {
            patch.archived = body.archived;
        }
        if (typeof body.autoApprove === 'boolean') {
            patch.autoApprove = body.autoApprove;
        }
        if (typeof body.taskPullRequestEnabled === 'boolean') {
            patch.taskPullRequestEnabled = body.taskPullRequestEnabled;
        }
        if (typeof body.taskPullRequestAutofix === 'boolean') {
            patch.taskPullRequestAutofix = body.taskPullRequestAutofix;
        }
        if (typeof body.agent === 'string' && body.agent.trim()) {
            patch.agent = body.agent.trim();
        }
        const agentModel = body.agentModel ?? body.qaiqModel;
        if (agentModel && typeof agentModel === 'object' && typeof agentModel.modelId === 'string') {
            patch.agentModel = agentModel;
        }
        if (typeof body.interactionModeId === 'string') {
            patch.interactionModeId = body.interactionModeId;
        }
        if (typeof body.approvalPolicyId === 'string') {
            patch.approvalPolicyId = body.approvalPolicyId;
        }
        if (body.toolApprovalRules && typeof body.toolApprovalRules === 'object') {
            const approvalPolicyId = typeof body.approvalPolicyId === 'string'
                ? body.approvalPolicyId.trim()
                : undefined;
            patch.toolApprovalRules = parseRequestToolApprovalRules(body.toolApprovalRules, approvalPolicyId);
        }
        if (body.linkedPullRequest !== undefined) {
            patch.linkedPullRequest = body.linkedPullRequest;
        }
        if (Object.keys(patch).length === 0) {
            res.status(400).json({ error: 'No mutable fields supplied.' });
            return;
        }
        const conv = this.store.update(req.params.id as string, patch);
        if (patch.archived === true) {
            this.closeConversationDevices(req.params.id as string);
        }
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found.' });
            return;
        }
        const compact = firstString(req.query?.compact) === '1';
        const limit = firstString(req.query?.limit) !== undefined
            ? parsePositivePageLimit(req.query.limit, CONVERSATION_PAGE_DEFAULT_LIMIT, 1000)
            : undefined;
        if (!compact && limit === undefined) {
            res.json(conv);
            return;
        }
        // Same page as `GET /:id` for a client that only needs what it shows.
        const document = compact ? this.store.get(conv.id, { compact }) ?? conv : conv;
        sendJsonMaybeCompressed(req, res, pageConversation(document, limit, compact && firstString(req.query.trim) === '1'));
    }

    /** Edit / Run / Run as one task / Cancel on a task plan (`doc/qaap-task-plan-fanout.md`). */
    protected handleTaskPlan(req: Request, res: Response, action: (plans: QaapTaskPlanFanOutService) => QaapAgentConversation): void {
        if (!this.getConversationIfOwned(req, res, req.params.id as string)) {
            return;
        }
        if (!this.taskPlans) {
            res.status(503).json({ error: 'Task plans are not available on this server.' });
            return;
        }
        try {
            res.json(action(this.taskPlans));
        } catch (error) {
            const status = error instanceof QaapTaskPlanError ? error.status : 400;
            res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    /** Allow (one-time consent for the owner and repository) or "Not now" for a task pull request. */
    protected async handleTaskPullRequestConsent(req: Request, res: Response): Promise<void> {
        const body = (req.body ?? {}) as Partial<QaapTaskPullRequestConsentRequest>;
        const taskOnly = body.allowTask !== undefined || body.taskRepository !== undefined;
        const allow = taskOnly ? body.allowTask : body.allow;
        if (typeof allow !== 'boolean' || (taskOnly && (body.allow !== undefined || typeof body.taskRepository !== 'string' || !body.taskRepository.trim()))) {
            res.status(400).json({ error: 'Expected allow or allowTask with taskRepository.' });
            return;
        }
        if (!this.taskPullRequests) {
            res.status(503).json({ error: 'Task pull requests are not available on this server.' });
            return;
        }
        try {
            const conv = await this.taskPullRequests.respondToConsent(req.params.id as string, allow, body.taskRepository);
            if (!conv) {
                res.status(404).json({ error: 'Conversation not found.' });
                return;
            }
            res.json(conv);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    /** "Push to #12": the user's own commits of the task's worktree, to the pull request the task opened by itself. */
    protected async handlePushOwnCommits(req: Request, res: Response): Promise<void> {
        if (!this.taskPullRequests) {
            res.status(503).json({ error: nls.localize('qaap/taskPullRequest/unavailable', 'Task pull requests are not available on this server.') });
            return;
        }
        try {
            const { owner, repo, branch, number, url } = await this.taskPullRequests.pushOwnCommits(req.params.id as string);
            res.json({ owner, repo, branch, number, url: url ?? `https://github.com/${owner}/${repo}/pull/${number}` });
        } catch (error) {
            res.status(409).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    /** Starts watching a GitHub pull request on the conversation. */
    protected async handleStartPullRequestWatch(req: Request, res: Response): Promise<void> {
        if (!this.pullRequestWatches) {
            res.status(503).json({ error: 'Pull request watching is not available on this server.' });
            return;
        }
        const raw = (req.body ?? {}) as Record<string, unknown>;
        const body: QaapStartPullRequestWatchBody = {
            ...(typeof raw.number === 'number' ? { number: raw.number } : {}),
            ...(typeof raw.owner === 'string' ? { owner: raw.owner } : {}),
            ...(typeof raw.repo === 'string' ? { repo: raw.repo } : {}),
            ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
        };
        try {
            const conv = await this.pullRequestWatches.startWatch(req.params.id as string, { ...body, startedBy: 'user' });
            res.json(conv);
        } catch (error) {
            const status = error instanceof QaapPullRequestWatchError ? error.status : 400;
            res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    /** "Retry autofix": restarts the task pull request's autofix loop (doc/qaap-pr-autofix.md). */
    protected async handleRetryPullRequestAutofix(req: Request, res: Response): Promise<void> {
        if (!this.pullRequestWatches) {
            res.status(503).json({ error: 'Pull request watching is not available on this server.' });
            return;
        }
        try {
            res.json(await this.pullRequestWatches.retryAutofix(req.params.id as string));
        } catch (error) {
            const status = error instanceof QaapPullRequestWatchError ? error.status : 400;
            res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    /** "Merge when ready" of the task's pull request, on or off. */
    protected handleMergeWhenReady(req: Request, res: Response): void {
        if (!this.pullRequestWatches) {
            res.status(503).json({ error: 'Pull request watching is not available on this server.' });
            return;
        }
        const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
        if (typeof enabled !== 'boolean') {
            res.status(400).json({ error: 'Expected enabled: true or false.' });
            return;
        }
        try {
            res.json(this.pullRequestWatches.setMergeWhenReady(req.params.id as string, enabled));
        } catch (error) {
            res.status(error instanceof QaapPullRequestWatchError ? error.status : 400).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    /** Stops watching the pull request on the conversation. */
    protected handleStopPullRequestWatch(req: Request, res: Response): void {
        if (!this.pullRequestWatches) {
            res.status(503).json({ error: 'Pull request watching is not available on this server.' });
            return;
        }
        const conv = this.pullRequestWatches.stopWatch(req.params.id as string, 'user');
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found.' });
            return;
        }
        res.json(conv);
    }

    /** Stops a `qaaq-bg` background job of the conversation (the owner's Stop button). */
    protected handleStopBackgroundJob(req: Request, res: Response): void {
        if (!this.backgroundJobs) {
            res.status(503).json({ error: 'Background jobs are not available on this server.' });
            return;
        }
        try {
            this.backgroundJobs.stop(req.params.id as string, req.params.jobId as string);
        } catch (error) {
            const status = error instanceof QaapAgentBackgroundJobError ? error.status : 400;
            res.status(status).json({ error: error instanceof Error ? error.message : String(error) });
            return;
        }
        const conv = this.store.get(req.params.id as string);
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found.' });
            return;
        }
        res.json(conv);
    }

    /** SSE feed of conversation events used by every connected client for live updates. */
    protected handleStream(req: Request, res: Response): void {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return;
        }
        res.status(200).set({
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
        res.write(': qaap-agent-conversations stream\n\n');

        const log = this.store.eventLog;
        const writeEntry = (entry: QaapConversationLogEntry): void => {
            if (!this.entryIsOwned(ctx, entry)) {
                return;
            }
            // `id:` makes EventSource (and our explicit reconnect) resumable; the data stays the v1 payload.
            res.write(`id: ${log.epoch}:${entry.seq}\nevent: ${entry.event.type}\ndata: ${entry.json}\n\n`);
        };
        // Clients that send no cursor behave exactly as before (live events only).
        const lastEventIdRaw = firstString(req.headers['last-event-id']) ?? firstString(req.query.lastEventId);
        if (lastEventIdRaw) {
            this.store.sseBatcher.flush();
            const cursor = parseQaapConversationEventId(lastEventIdRaw);
            const replay = cursor ? log.resume(cursor.epoch, cursor.seq) : undefined;
            if (replay) {
                replay.forEach(writeEntry);
            } else {
                const resync = { type: 'resync', epoch: log.epoch, seq: log.seq, groups: this.filterGroups(ctx, this.store.listAllGroupedByCwd()) };
                res.write(`id: ${log.epoch}:${log.seq}\nevent: resync\ndata: ${JSON.stringify(resync)}\n\n`);
            }
        }

        const subscription = this.store.onDidChangeStamped(writeEntry);
        // Named `heartbeat` event (not just a `:` comment) so EventSource surfaces it to JS: the
        // client refreshes its transport-liveness clock and won't mislabel a slow-but-live turn as
        // a dropped connection.
        const heartbeat = setInterval(() => res.write(`id: ${log.epoch}:${log.seq}\nevent: heartbeat\ndata: {}\n\n`), SSE_HEARTBEAT_MS);

        const cleanup = (): void => {
            clearInterval(heartbeat);
            subscription.dispose();
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
    }

    protected async warmBilling(login: string | undefined): Promise<void> {
        if (!login || !this.billingStore) {
            return;
        }
        try {
            await this.billingStore.getOrCreateAccount(login);
        } catch {
            // Peek stays on Starter until the store recovers.
        }
    }

    /** Per-owner tool usage, recomputed at most once a minute: it walks every message of the owner's tasks. */
    protected readonly toolUsageCache = new Map<string, { readonly at: number; readonly rows: readonly QaapAgentToolUsageRow[] }>();

    protected toolUsageFor(ctx: QaapGithubAuthContext): readonly QaapAgentToolUsageRow[] {
        const key = this.auth.resolveUserLogin(ctx)?.toLowerCase() ?? '';
        const cached = this.toolUsageCache.get(key);
        if (cached && Date.now() - cached.at < 60_000) {
            return cached.rows;
        }
        const owned = this.store.list(undefined)
            .filter(summary => this.auth.ownsWorkspacePath(ctx, summary.cwd))
            .map(summary => this.store.get(summary.id))
            .filter((conversation): conversation is QaapAgentConversation => !!conversation);
        const rows = aggregateQaapAgentToolUsage(owned);
        this.toolUsageCache.set(key, { at: Date.now(), rows });
        return rows;
    }

    /**
     * Bytes of an attachment one of the conversation's messages references (a sent message or a queued one). A
     * conversation that does not reference the id gets the same 404 as a missing attachment.
     */
    protected handleGetAttachment(req: Request, res: Response): void {
        const conv = this.getConversationIfOwned(req, res, req.params.id as string);
        if (!conv) {
            return;
        }
        const attachmentId = req.params.attachmentId;
        if (!isQaapAgentAttachmentId(attachmentId) || !this.conversationReferencesAttachment(conv, attachmentId)) {
            res.status(404).json({ error: 'Attachment not found.' });
            return;
        }
        // Owner-scoped: a referenced id still answers 404 unless the conversation's owner holds the record.
        const owner = QaapAgentAttachmentStore.ownerKey(conv.ownerLogin);
        const record = owner ? this.attachments.getOwned(attachmentId, owner) : undefined;
        const bytes = record ? this.attachments.readVerified(record) : undefined;
        if (!record || !bytes) {
            res.status(404).json({ error: 'Attachment not found.' });
            return;
        }
        sendQaapAgentAttachment(res, record, bytes);
    }

    /**
     * The stored refs of a request body's `attachments` ids, owner-checked. `undefined` after answering 400 (malformed),
     * 403 (no owner) or the store's refusal (404 missing or foreign, 413 too large). No field → `[]`.
     */
    protected resolveRequestAttachments(res: Response, ownerLogin: string | undefined, raw: unknown): QaapAgentAttachmentRef[] | undefined {
        const ids = parseQaapAgentAttachmentIds(raw);
        if (!ids) {
            res.status(400).json({ error: '"attachments" must be a list of at most 8 attachment ids.' });
            return undefined;
        }
        if (!ids.length) {
            return [];
        }
        const owner = QaapAgentAttachmentStore.ownerKey(ownerLogin);
        if (!owner) {
            res.status(403).json({ error: 'Attachments are not available for this account.' });
            return undefined;
        }
        const resolved = this.attachments.resolveForMessage(ids, owner);
        if (!resolved.ok) {
            res.status(resolved.status).json({ error: resolved.error });
            return undefined;
        }
        return resolved.refs;
    }

    /** Whether a message or a queued message of the conversation carries the attachment id. */
    protected conversationReferencesAttachment(conv: QaapAgentConversation, attachmentId: string): boolean {
        const referenced = (entries: ReadonlyArray<{ readonly attachments?: readonly QaapAgentAttachmentRef[] }> | undefined): boolean =>
            !!entries?.some(entry => entry.attachments?.some(attachment => attachment.id === attachmentId));
        return referenced(conv.messages) || referenced(conv.pendingUserMessages);
    }

    protected requireAuth(req: Request, res: Response): QaapGithubAuthContext | undefined {
        const ctx = this.auth.authenticate(req);
        if (ctx.kind === 'unauthorized') {
            res.status(401).json({ error: 'Not signed in' });
            return undefined;
        }
        return ctx;
    }

    /**
     * Keep / merge / discard a thread's own worktree: a Parallel fork (`forkedFromId`) or a thread isolated
     * at creation (`parallelBaseCwd`), both with a `worktreeBranch`.
     */
    protected async handleApplyWorktree(req: Request, res: Response): Promise<void> {
        const conv = this.getConversationIfOwned(req, res, req.params.id as string);
        if (!conv) {
            return;
        }
        const ctx = this.auth.authenticate(req);
        const body = (req.body ?? {}) as Partial<QaapApplyConversationWorktreeRequest>;
        const action = body.action;
        if (!this.isWorktreeApplyAction(action)) {
            res.status(400).json({ error: '"action" must be keep-branch, merge, or none.' });
            return;
        }
        if (!conv.worktreeBranch || (!conv.forkedFromId && !conv.parallelBaseCwd)) {
            res.status(400).json({ error: 'This conversation does not run in its own worktree.' });
            return;
        }
        if (this.conversationHasLiveRun(conv.id, conv)) {
            res.status(409).json({ error: 'Wait until the agent finishes before applying this worktree.' });
            return;
        }
        // A fork works in the folder of its original: closing it here would take the folder and the branch from under the other one.
        if (this.store.listAllGroupedByCwd().some(group => path.resolve(group.cwd) === path.resolve(conv.cwd)
            && group.conversations.some(other => other.id !== conv.id && !other.archived))) {
            res.status(409).json({
                error: nls.localize('qaap/worktree/sharedFolder', 'Another conversation works in the same folder. Archive it first, then try again.'),
            });
            return;
        }
        const parent = conv.forkedFromId ? this.store.get(conv.forkedFromId) : undefined;
        const baseCwd = conv.parallelBaseCwd ?? parent?.parallelBaseCwd ?? parent?.cwd;
        if (!baseCwd) {
            res.status(400).json({ error: 'The parent repository for this worktree is unknown.' });
            return;
        }
        if (ctx.kind !== 'unauthorized' && !this.auth.ownsWorkspacePath(ctx, baseCwd)) {
            this.auth.denyForbidden(res, req, 'agent_conversation', { conversationId: conv.id, cwd: baseCwd });
            return;
        }
        const ownerLogin = conv.ownerLogin ?? this.auth.resolveUserLogin(ctx);
        if (action === 'merge' && this.isWorkingTreeBusy(baseCwd, ownerLogin)) {
            res.status(409).json(QaapAgentConversationEndpoint.MERGE_BUSY);
            return;
        }
        try {
            const result = await this.worktrees.apply({
                worktreePath: conv.cwd,
                branch: conv.worktreeBranch,
                baseCwd,
                action,
                ownerLogin,
            }) satisfies QaapApplyConversationWorktreeResponse;
            if (result.ok) {
                this.closeConversationDevices(conv.id);
                // The worktree directory is gone (merged, kept as a branch or discarded): keep the history, archived, under the source repository
                // (its card in the sidebar) and drop every worktree-only field so nothing points at the removed directory.
                this.store.updateHandoffConversation(conv.id, current => ({
                    ...current,
                    archived: true,
                    updatedAt: Date.now(),
                    cwd: baseCwd,
                    parallelBaseCwd: undefined,
                    worktreeBranch: undefined,
                    worktreeOrdinal: undefined,
                }));
            }
            res.json(result);
        } catch (error) {
            res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    /**
     * An archived or deleted conversation closes its simulator / emulator sessions (shutting down what Qaaq booted). Fire and
     * forget: a failure is logged, never thrown, and never blocks the archive or the delete.
     */
    protected closeConversationDevices(conversationId: string): void {
        const devices = this.devices;
        if (!devices) {
            return;
        }
        void (async (): Promise<void> => {
            try {
                await devices.closeConversation(conversationId);
            } catch {
                console.warn('[qaap-agent-conversation] closing the devices of a conversation failed.');
            }
        })();
    }

    /** Fire-and-forget: drop the deleted conversation's own worktree + branch unless another conversation still uses it. */
    protected cleanupDeletedConversationWorktree(conv: QaapAgentConversation, keepIfDirty = false): void {
        if (!conv.worktreeBranch || !conv.parallelBaseCwd) {
            return;
        }
        if (this.store.listAllGroupedByCwd().some(group => path.resolve(group.cwd) === path.resolve(conv.cwd))) {
            return;
        }
        void this.worktrees.removeForDeletedConversation({
            worktreePath: conv.cwd,
            branch: conv.worktreeBranch,
            baseCwd: conv.parallelBaseCwd,
            ...(keepIfDirty ? { keepIfDirty: true } : {}),
        });
    }

    protected isWorktreeApplyAction(value: unknown): value is QaapWorktreeApplyAction {
        return value === 'keep-branch' || value === 'merge' || value === 'none';
    }

    /**
     * The conversation document with its transient `secretRequestPending` flag, from the same store provider the summaries
     * use (its own request, or a delegated helper's). Absent when nothing waits; never persisted.
     */
    protected withSecretRequestPending(conv: QaapAgentConversation): QaapAgentConversation & { readonly secretRequestPending?: true } {
        return this.store.hasSecretRequestPending(conv.id) ? { ...conv, secretRequestPending: true } : conv;
    }

    protected getConversationIfOwned(
        req: Request,
        res: Response,
        conversationId: string,
        options?: { readonly compact?: boolean },
    ): QaapAgentConversation | undefined {
        const ctx = this.requireAuth(req, res);
        if (!ctx) {
            return undefined;
        }
        const conv = this.store.get(conversationId, options);
        if (!conv) {
            res.status(404).json({ error: 'Conversation not found.' });
            return undefined;
        }
        if (!this.auth.ownsWorkspacePath(ctx, conv.cwd)) {
            this.auth.denyForbidden(res, req, 'agent_conversation', { conversationId });
            return undefined;
        }
        return conv;
    }

    /**
     * Side chat fields of a create request, with the parent checked like the GET routes check a conversation:
     * the same store lookup and the same workspace ownership test. A parent that is missing or not the caller's
     * is dropped, so the side chat is created without a parent (no reply, no leak of the parent's existence).
     */
    protected resolveSideChatFields(ctx: QaapGithubAuthContext, body: Partial<QaapCreateAgentConversationRequest>): QaapSideChatCreateFields {
        const fields = parseSideChatCreateFields(body);
        if (!fields.sideChatParentId) {
            return fields;
        }
        const parent = this.store.get(fields.sideChatParentId);
        if (!parent || !this.auth.ownsWorkspacePath(ctx, parent.cwd)) {
            return { origin: fields.origin };
        }
        return fields;
    }

    /**
     * A side chat opens in its parent's folder. When that folder is gone (a task worktree that was cleaned
     * up, or a temporary run directory), the side chat falls back to the parent's base repository
     * (`parallelBaseCwd`) instead of failing with "The project folder no longer exists". Only for a parent
     * the caller owns; the fallback still goes through the usual owned-repository check.
     */
    protected resolveSideChatFallbackCwd(ctx: QaapGithubAuthContext, body: Partial<QaapCreateAgentConversationRequest>): string | undefined {
        const fields = parseSideChatCreateFields(body);
        const requested = typeof body.cwd === 'string' ? body.cwd.trim() : '';
        if (!fields.origin || !fields.sideChatParentId || (requested && this.store.isDirectory(path.resolve(requested)))) {
            return undefined;
        }
        const parent = this.store.get(fields.sideChatParentId);
        if (!parent || !this.auth.ownsWorkspacePath(ctx, parent.cwd)) {
            return undefined;
        }
        const fallback = parent.parallelBaseCwd?.trim();
        return fallback && this.store.isDirectory(fallback) ? fallback : undefined;
    }

    protected handleGoalLoop(
        res: Response,
        conversationId: string,
        action: (runner: QaapAgentGoalLoopRunner) => QaapAgentConversation['goalLoop'],
        successStatus = 200,
    ): void {
        if (!this.goalLoops) {
            res.status(503).json({ error: 'The goal loop is not available on this server.' });
            return;
        }
        try {
            const goalLoop = action(this.goalLoops);
            res.status(successStatus).json({ conversationId, goalLoop } satisfies QaapAgentGoalLoopResponse);
        } catch (error) {
            if (error instanceof QaapAgentGoalLoopError) {
                res.status(error.status).json({ error: error.message });
                return;
            }
            res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
        }
    }

    protected filterGroups(ctx: QaapGithubAuthContext, groups: QaapAgentConversationCwdGroup[]): QaapAgentConversationCwdGroup[] {
        return groups
            .filter(group => this.auth.ownsWorkspacePath(ctx, group.cwd))
            .map(group => ({
                ...group,
                conversations: group.conversations.filter(summary => this.auth.ownsWorkspacePath(ctx, summary.cwd)),
            }))
            .filter(group => group.conversations.length > 0);
    }

    protected eventIsOwned(ctx: QaapGithubAuthContext, event: QaapAgentConversationEvent): boolean {
        if (event.type === 'created' || event.type === 'updated') {
            return this.auth.ownsWorkspacePath(ctx, event.conversation.cwd);
        }
        if (event.type === 'deleted' || event.type === 'message' || event.type === 'message_delta') {
            return this.auth.ownsWorkspacePath(ctx, event.cwd);
        }
        return this.auth.ownsWorkspacePath(ctx, event.cwd);
    }
}

function firstString(value: unknown): string | undefined {
    const first = Array.isArray(value) ? value[0] : value;
    return typeof first === 'string' && first.length > 0 ? first : undefined;
}

function parseRequestToolApprovalRules(
    body: unknown,
    approvalPolicyId: string | undefined,
): QaapAgentToolApprovalRules | undefined {
    if (!body || typeof body !== 'object') {
        return undefined;
    }
    const rules = body as { shell?: unknown; network?: unknown };
    const policy = isAgentApprovalPolicyId(approvalPolicyId) ? approvalPolicyId : undefined;
    return resolveEffectiveToolApprovalRules(policy, {
        shell: rules.shell === true ? true : rules.shell === false ? false : undefined,
        network: rules.network === true ? true : rules.network === false ? false : undefined,
    });
}

function sanitizeLatencyMarks(input: unknown): Partial<Record<QaapTurnLatencyMark, number>> | undefined {
    if (!input || typeof input !== 'object') {
        return undefined;
    }
    const result: Partial<Record<QaapTurnLatencyMark, number>> = {};
    for (const [mark, at] of Object.entries(input)) {
        if (typeof at === 'number' && Number.isFinite(at)) {
            result[mark as QaapTurnLatencyMark] = at;
        }
    }
    return Object.keys(result).length > 0 ? result : undefined;
}

function isAgentApprovalPolicyId(value: string | undefined): value is QaapAgentApprovalPolicyId {
    return value === 'request-approval' || value === 'approve-for-me' || value === 'full-access';
}

function parsePositivePageLimit(raw: unknown, fallback: number, max: number): number {
    const str = firstString(raw);
    if (!str) {
        return fallback;
    }
    const parsed = Number.parseInt(str, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return fallback;
    }
    return Math.min(max, parsed);
}

function buildConversationEtag(
    conv: QaapAgentConversation & { readonly secretRequestPending?: boolean },
    limit: number | undefined,
    compact: boolean,
    trim: boolean,
): string {
    const last = conv.messages[conv.messages.length - 1];
    const parts = [
        conv.id,
        conv.updatedAt,
        conv.status,
        conv.messages.length,
        last?.id ?? '',
        last?.content?.length ?? 0,
        last?.traceEvents?.length ?? 0,
        last?.segments?.length ?? 0,
        last?.runActive ? 1 : 0,
        last?.runFinishedAt ?? 0,
        conv.pendingUserMessages?.length ?? 0,
        conv.pendingUserMessagesPaused ? 1 : 0,
        conv.discardCheckpointId ?? '',
        // Arrives after the turn settled with nothing else changing: without it a 304 keeps the document without it.
        conv.promptSuggestion?.taskId ?? '',
        // As is the link to the branch, read after the message was stored. A branch name may hold any character, a header not.
        Buffer.from(conv.linkedPullRequest?.branch ?? '').toString('base64url'),
        conv.limitResume ? `${conv.limitResume.at}:${conv.limitResume.firedAt ?? ''}` : '',
        // Transient (memory only, never in updatedAt): a parked secret request must not come back as a 304 without its flag.
        conv.secretRequestPending === true ? 'secret-pending' : '',
        conv.turnPhase?.status ?? '',
        conv.turnPhase?.attempt ?? '',
        conv.contextCompaction?.status ?? '',
        conv.contextCompaction?.completedAt ?? '',
        conv.taskPlan?.updatedAt ?? '',
        conv.goalLoop?.phase ?? '',
        conv.goalLoop?.iteration ?? '',
        conv.checkpoints?.length ?? 0,
        limit ?? 'all',
        compact ? 'c1' : 'c0',
        trim ? 't1' : '',
    ].join(':');
    return `W/"${parts}"`;
}

/** The document with only its last `limit` messages (all of them without a limit) and how many there are before. */
function pageConversation(conv: QaapAgentConversation, limit: number | undefined, trim: boolean): QaapAgentConversation {
    const oldestLoadedIndex = limit === undefined ? 0 : Math.max(0, conv.messages.length - limit);
    const tail = oldestLoadedIndex > 0 ? conv.messages.slice(oldestLoadedIndex) : conv.messages;
    return {
        ...conv,
        messages: trim ? trimMessagesText(conv, tail, { includesLast: true }) : tail,
        ...(limit === undefined ? {} : {
            totalMessageCount: conv.messages.length,
            oldestLoadedIndex,
            hasOlderMessages: oldestLoadedIndex > 0,
        }),
    };
}

/** Cuts the long texts of a page of `conv` for a client that asked for it; the stored messages are not touched. */
function trimMessagesText(
    conv: QaapAgentConversation,
    page: readonly QaapAgentMessage[],
    options: { readonly includesLast: boolean },
): QaapAgentMessage[] {
    // Same cast as the store's trace helpers: the client DTO and the stored row share the fields read here.
    return trimConversationMessagesText(conv.id, page as unknown as readonly QaapAgentMessageDTO[], {
        streaming: options.includesLast && conv.status === 'streaming',
    }) as unknown as QaapAgentMessage[];
}
