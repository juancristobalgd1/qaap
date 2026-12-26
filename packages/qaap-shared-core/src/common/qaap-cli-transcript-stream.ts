// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapCodexStreamAccumulator } from './qaap-codex-stream';
import { structuredLogResidueText } from './qaap-structured-log-residue';
import { QaapPiStreamAccumulator, type QaapProviderRetryStatus } from './qaap-pi-json-stream';
import { parseOpencodeFormattedLog, parseOpencodeLog, QaapOpencodeStreamAccumulator } from './qaap-opencode-stream';
import { parseCopilotFormattedLog } from './qaap-copilot-stream';
import { QaapPlainTextStreamAccumulator } from './qaap-plain-text-stream';
import {
    isAntigravityAgent,
    isClaudeCodeAgent,
    isCodexAgent,
    isCopilotAgent,
    isGrokAgent,
    isOpencodeAgent,
    isPiAgent,
    isQaiqAgent,
} from './qaap-agent-task-client';
import {
    extractAgentAuthLoginChallenge,
    localizeAgentAuthFailureMessage,
} from './qaap-agent-auth-login';
import {
    detectAgentFailureKind,
    isAgentBillingFailureKind,
    isPiSignInRejectedFailure,
    localizeAgentFailureMessage,
    resolveAgentTurnFailureMessage,
} from './qaap-agent-failure-message';
import type { QaapAgentMessageSegment } from './qaap-qaiq-stream';
import type { QaapAgentContextUsage } from './qaap-agent-context-usage';
import { QaapQaiqStreamAccumulator } from './qaap-qaiq-stream';
import { isQaapAcpBridgeLog, QaapAcpSniffingStreamAccumulator } from './qaap-acp-bridge-stream';
import { unwrapQaapDispatchedToolRecord } from './qaap-agent-mcp-catalog-protocol';
import {
    mergeStreamTraceEvents,
    segmentsToTraceEvents,
    type QaapTranscriptTraceEventDTO,
} from './qaap-transcript-trace-model';

export {
    isAntigravityAgent,
    isClaudeCodeAgent,
    isCodexAgent,
    isPiAgent,
    usesStructuredAgentTranscript,
} from './qaap-agent-task-client';

export interface QaapAgentStreamAccumulator {
    push(chunk: string): readonly QaapAgentMessageSegment[];
    /** {@link push} without building the segments it returns, when the accumulator can defer that. */
    ingest?(chunk: string): void;
    getSegments(): readonly QaapAgentMessageSegment[];
    getDisplayText(): string;
    getTraceEvents(): readonly QaapTranscriptTraceEventDTO[];
    getTurnUsage?(): QaapAgentContextUsage | undefined;
    /** Provider retry the CLI reports it is waiting out (Pi only), or undefined. */
    getProviderRetry?(): QaapProviderRetryStatus | undefined;
}

export function mergeAccumulatorTraceEvents(
    existing: readonly QaapTranscriptTraceEventDTO[] | undefined,
    accumulator: Pick<QaapAgentStreamAccumulator, 'getTraceEvents'>,
): QaapTranscriptTraceEventDTO[] {
    return mergeStreamTraceEvents(existing, accumulator.getTraceEvents());
}

export function createAgentStreamAccumulator(agentId: string | undefined): QaapAgentStreamAccumulator | undefined {
    if (isQaiqAgent(agentId) || isClaudeCodeAgent(agentId) || isAntigravityAgent(agentId)) {
        return new QaapQaiqStreamAccumulator();
    }
    if (isOpencodeAgent(agentId)) {
        // OpenCode may run natively or through the ACP bridge (QAAP_HARNESS_ACP_OPENCODE): the first line decides.
        return new QaapAcpSniffingStreamAccumulator(() => new QaapOpencodeStreamAccumulator());
    }
    // Copilot and Grok run through the ACP bridge by default (stream-json), or natively (plain text): the first line decides.
    if (isCopilotAgent(agentId)) {
        return new QaapAcpSniffingStreamAccumulator(() => new QaapPlainTextStreamAccumulator(parseCopilotFormattedLog));
    }
    if (isGrokAgent(agentId)) {
        return new QaapAcpSniffingStreamAccumulator(() => new QaapPlainTextStreamAccumulator());
    }
    if (isCodexAgent(agentId)) {
        return new QaapCodexStreamAccumulator();
    }
    if (isPiAgent(agentId)) {
        return new QaapPiStreamAccumulator();
    }
    return undefined;
}

/**
 * Display only: tool segments of an on-demand `qaaq_call` shown as the Qaap tool they ran
 * ({@link unwrapQaapDispatchedToolRecord}). Returns `segments` itself when nothing changed.
 */
export function unwrapQaapDispatchedToolSegments<T extends readonly QaapAgentMessageSegment[]>(segments: T): T | QaapAgentMessageSegment[] {
    let changed = false;
    const out = segments.map(segment => {
        if (segment.type !== 'tool' || !segment.finished) {
            return segment;
        }
        const next = unwrapQaapDispatchedToolRecord(segment);
        changed = changed || next !== segment;
        return next;
    });
    return changed ? out : segments;
}

/** {@link unwrapQaapDispatchedToolSegments} for trace events (`tool_call` once it is no longer running). */
export function unwrapQaapDispatchedTraceEvents<T extends readonly QaapTranscriptTraceEventDTO[]>(events: T): T | QaapTranscriptTraceEventDTO[] {
    let changed = false;
    const out = events.map(event => {
        if (event.type !== 'tool_call' || event.status === 'running' || event.status === 'pending') {
            return event;
        }
        const next = unwrapQaapDispatchedToolRecord(event);
        changed = changed || next !== event;
        return next;
    });
    return changed ? out : events;
}

/**
 * Decorates a stream accumulator so on-demand `qaaq_call` tool calls read as the Qaap tool they ran (display only;
 * the gate judges the call itself). Everything else is passed through unchanged.
 */
export class QaapDispatchUnwrappingStreamAccumulator implements QaapAgentStreamAccumulator {

    readonly getTurnUsage?: () => QaapAgentContextUsage | undefined;
    readonly getProviderRetry?: () => QaapProviderRetryStatus | undefined;

    constructor(protected readonly inner: QaapAgentStreamAccumulator) {
        if (inner.getTurnUsage) {
            this.getTurnUsage = () => inner.getTurnUsage!();
        }
        if (inner.getProviderRetry) {
            this.getProviderRetry = () => inner.getProviderRetry!();
        }
    }

    push(chunk: string): readonly QaapAgentMessageSegment[] {
        return unwrapQaapDispatchedToolSegments(this.inner.push(chunk));
    }

    ingest(chunk: string): void {
        if (this.inner.ingest) {
            this.inner.ingest(chunk);
        } else {
            this.inner.push(chunk);
        }
    }

    getSegments(): readonly QaapAgentMessageSegment[] {
        return unwrapQaapDispatchedToolSegments(this.inner.getSegments());
    }

    getDisplayText(): string {
        return this.inner.getDisplayText();
    }

    getTraceEvents(): readonly QaapTranscriptTraceEventDTO[] {
        return unwrapQaapDispatchedTraceEvents(this.inner.getTraceEvents());
    }
}

/** Parse a full agent log for transcript replay (SSE settle, history rows). */
export function parseAgentLogForTranscript(
    agentId: string | undefined,
    log: string,
): { content: string; segments: QaapAgentMessageSegment[]; traceEvents: QaapTranscriptTraceEventDTO[] } {
    const parsed = parseAgentLogForTranscriptUnwrapped(agentId, log);
    const segments = unwrapQaapDispatchedToolSegments(parsed.segments);
    const traceEvents = unwrapQaapDispatchedTraceEvents(parsed.traceEvents);
    return segments === parsed.segments && traceEvents === parsed.traceEvents
        ? parsed
        : { ...parsed, segments: [...segments], traceEvents: [...traceEvents] };
}

function parseAgentLogForTranscriptUnwrapped(
    agentId: string | undefined,
    log: string,
): { content: string; segments: QaapAgentMessageSegment[]; traceEvents: QaapTranscriptTraceEventDTO[] } {
    if (!log.trim()) {
        return { content: '', segments: [], traceEvents: [] };
    }
    // A turn that ran through the ACP bridge logged Claude stream-json, whatever its agent id.
    const acpCapable = isOpencodeAgent(agentId) || isCopilotAgent(agentId) || isGrokAgent(agentId);
    if (isQaiqAgent(agentId) || isClaudeCodeAgent(agentId) || (acpCapable && isQaapAcpBridgeLog(log))) {
        const acc = new QaapQaiqStreamAccumulator();
        acc.push(log);
        const segments = [...acc.getSegments()];
        const displayText = acc.getDisplayText().trim();
        if (segments.length > 0) {
            return {
                content: displayText || log.trim(),
                segments,
                traceEvents: [...acc.getTraceEvents()],
            };
        }
        return { content: displayText, segments: [], traceEvents: [] };
    }
    if (isCodexAgent(agentId)) {
        const acc = new QaapCodexStreamAccumulator();
        acc.push(log);
        if (acc.consumedJsonEvents()) {
            const segments = [...acc.getSegments()];
            return {
                content: acc.getDisplayText() || structuredLogResidueText(log),
                segments,
                traceEvents: [...acc.getTraceEvents()],
            };
        }
    }
    if (isPiAgent(agentId)) {
        const acc = new QaapPiStreamAccumulator();
        acc.push(log.endsWith('\n') ? log : `${log}\n`);
        if (acc.consumedJsonEvents()) {
            return {
                // Never the raw log: a turn that failed before any assistant text has an event stream
                // (system prompt included); only the plain lines the CLI printed around it are kept.
                content: acc.getDisplayText() || structuredLogResidueText(log),
                segments: [...acc.getSegments()],
                traceEvents: [...acc.getTraceEvents()],
            };
        }
    }
    if (isOpencodeAgent(agentId)) {
        const acc = new QaapOpencodeStreamAccumulator();
        // A log without a trailing newline still ends on a whole record (a failed turn's `{"type":"error"}`).
        acc.push(log.endsWith('\n') ? log : `${log}\n`);
        if (acc.consumedJsonEvents()) {
            const segments = [...acc.getSegments()];
            return {
                content: acc.getDisplayText() || structuredLogResidueText(log),
                segments,
                traceEvents: [...acc.getTraceEvents()],
            };
        }
        // `--print-logs` lines (`timestamp=… level=ERROR …`) are diagnostics, never the agent's reply text.
        const formatted = parseOpencodeLog(log);
        return {
            ...formatted,
            traceEvents: formatted.segments.length ? segmentsToTraceEvents(formatted.segments) : [],
        };
    }
    if (isAntigravityAgent(agentId)) {
        const acc = new QaapQaiqStreamAccumulator();
        acc.push(log);
        const segments = [...acc.getSegments()];
        if (segments.length > 0) {
            return {
                content: acc.getDisplayText() || log.trim(),
                segments,
                traceEvents: [...acc.getTraceEvents()],
            };
        }
        const formatted = parseOpencodeFormattedLog(log);
        return {
            ...formatted,
            traceEvents: formatted.segments.length ? segmentsToTraceEvents(formatted.segments) : [],
        };
    }
    if (isCopilotAgent(agentId)) {
        const formatted = parseCopilotFormattedLog(log);
        return {
            ...formatted,
            traceEvents: formatted.segments.length ? segmentsToTraceEvents(formatted.segments) : [],
        };
    }
    return { content: log.trim(), segments: [], traceEvents: [] };
}

/** Plain reply text for storage/UI — never surfaces QAIQ NDJSON metadata envelopes. */
export function resolveAgentLogDisplayText(agentId: string | undefined, log: string): string {
    const trimmed = log.trim();
    if (!trimmed) {
        return '';
    }
    const failureKind = detectAgentFailureKind(trimmed);
    if (failureKind === 'auth') {
        // Keep login URLs / device codes from the CLI so the chat can offer a Sign-in CTA
        // (same affordance as the agent TUI hyperlink). Do not replace the body with the
        // generic Settings/API-key sentence.
        const challenge = extractAgentAuthLoginChallenge(trimmed, { agentId });
        const parsed = parseAgentLogForTranscript(agentId, trimmed).content.trim();
        const parts: string[] = [];
        if (parsed) {
            parts.push(parsed);
        } else {
            parts.push(localizeAgentAuthFailureMessage(challenge));
        }
        if (challenge?.url && !parts.some(part => part.includes(challenge.url!))) {
            parts.push(challenge.url);
        }
        if (challenge?.userCode && !parts.some(part => part.includes(challenge.userCode!))) {
            parts.push(`Code: ${challenge.userCode}`);
        }
        return parts.join('\n');
    }
    if (isPiSignInRejectedFailure(agentId, failureKind)) {
        // Pi signs in to its providers itself (`/login`, kept in `~/.pi/agent/auth.json`). Keep the
        // Pi sign-in-again copy as the failed turn body instead of the generic Settings → Harness
        // provider-key sentence (which loses the provider name and suppresses Pi's Sign-in card).
        return resolveAgentTurnFailureMessage(trimmed, { state: 'failed', agentId });
    }
    if (isAgentBillingFailureKind(failureKind)) {
        // The failure card says what happened (no credits / model access, with the provider's link); the body
        // keeps the CLI's own lines so the card's details still show the raw provider error.
        return structuredLogResidueText(trimmed) || localizeAgentFailureMessage(failureKind);
    }
    if (failureKind) {
        return localizeAgentFailureMessage(failureKind);
    }
    return parseAgentLogForTranscript(agentId, trimmed).content.trim();
}
