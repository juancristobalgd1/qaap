// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHmac, timingSafeEqual } from 'crypto';

/** Linear recommends refusing a delivery older (or newer) than a minute: a captured one cannot be replayed later. */
export const QAAP_LINEAR_WEBHOOK_MAX_AGE_MS = 60_000;

/**
 * `Linear-Signature`: hex HMAC-SHA256 of the raw body with the webhook's signing secret, compared in constant time.
 * The timestamp is the body's `webhookTimestamp` (milliseconds), within {@link QAAP_LINEAR_WEBHOOK_MAX_AGE_MS}.
 */
export function verifyQaapLinearWebhook(secret: string | undefined, signature: string | undefined, rawBody: Buffer, now: number = Date.now()): boolean {
    if (!secret || !signature || !/^[0-9a-f]{64}$/i.test(signature.trim())) {
        return false;
    }
    const expected = createHmac('sha256', secret).update(rawBody).digest();
    const received = Buffer.from(signature.trim(), 'hex');
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
        return false;
    }
    let timestamp: unknown;
    try {
        timestamp = (JSON.parse(rawBody.toString('utf8')) as { webhookTimestamp?: unknown }).webhookTimestamp;
    } catch {
        return false;
    }
    return typeof timestamp === 'number' && Number.isFinite(timestamp) && Math.abs(now - timestamp) <= QAAP_LINEAR_WEBHOOK_MAX_AGE_MS;
}

/** A delegation or mention (`created`), or more input in that session (`prompted`). Untrusted until the API confirms it. */
export interface QaapLinearAgentSessionEvent {
    readonly kind: 'agent-session';
    readonly action: 'created' | 'prompted';
    readonly deliveryId: string;
    readonly organizationId: string;
    readonly appUserId: string;
    readonly oauthClientId: string;
    readonly sessionId: string;
    readonly creatorId?: string;
    readonly issueId?: string;
    /** `prompted` only: who wrote the new message, and what. */
    readonly activity?: { readonly id: string; readonly userId: string; readonly body: string; readonly signal?: string };
}

export type QaapLinearWebhookEvent =
    | QaapLinearAgentSessionEvent
    | { readonly kind: 'revoked'; readonly organizationId: string; readonly oauthClientId: string }
    | { readonly kind: 'ignored'; readonly reason: string };

interface RawLinearPayload {
    type?: unknown;
    action?: unknown;
    organizationId?: unknown;
    appUserId?: unknown;
    oauthClientId?: unknown;
    agentSession?: { id?: unknown; creatorId?: unknown; issueId?: unknown; issue?: { id?: unknown } | null } | null;
    agentActivity?: { id?: unknown; userId?: unknown; content?: { type?: unknown; body?: unknown } | null; signal?: unknown } | null;
}

const text = (value: unknown, max: number = 256): string | undefined => typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;

/** A verified delivery → what it asks for. Only agent session events and the app's revocation matter. */
export function parseQaapLinearWebhook(deliveryId: string, payload: unknown): QaapLinearWebhookEvent {
    const body = (payload ?? {}) as RawLinearPayload;
    const organizationId = text(body.organizationId);
    const oauthClientId = text(body.oauthClientId) ?? '';
    if (!organizationId) {
        return { kind: 'ignored', reason: 'no organization' };
    }
    if (body.type === 'OAuthApp' && body.action === 'revoked') {
        return { kind: 'revoked', organizationId, oauthClientId };
    }
    if (body.type !== 'AgentSessionEvent') {
        return { kind: 'ignored', reason: `type ${typeof body.type === 'string' ? body.type.slice(0, 40) : 'unknown'}` };
    }
    if (body.action !== 'created' && body.action !== 'prompted') {
        return { kind: 'ignored', reason: `action ${typeof body.action === 'string' ? body.action.slice(0, 40) : 'unknown'}` };
    }
    const sessionId = text(body.agentSession?.id);
    const appUserId = text(body.appUserId);
    if (!deliveryId || !sessionId || !appUserId) {
        return { kind: 'ignored', reason: 'incomplete payload' };
    }
    const base = {
        kind: 'agent-session' as const,
        deliveryId,
        organizationId,
        appUserId,
        oauthClientId,
        sessionId,
        ...(text(body.agentSession?.creatorId) ? { creatorId: text(body.agentSession?.creatorId) } : {}),
        ...(text(body.agentSession?.issueId ?? body.agentSession?.issue?.id) ? { issueId: text(body.agentSession?.issueId ?? body.agentSession?.issue?.id) } : {}),
    };
    if (body.action === 'created') {
        return { ...base, action: 'created' };
    }
    const activity = body.agentActivity;
    const activityId = text(activity?.id);
    const userId = text(activity?.userId);
    if (!activityId || !userId) {
        return { kind: 'ignored', reason: 'prompt without author' };
    }
    const signal = text(activity?.signal, 40);
    const promptBody = typeof activity?.content?.body === 'string' ? activity.content.body.slice(0, 16_384) : '';
    return { ...base, action: 'prompted', activity: { id: activityId, userId, body: promptBody, ...(signal ? { signal } : {}) } };
}

/** `repo:owner/name` written by the requester picks the repository (never read from the issue description). */
export function parseQaapLinearRepositoryHint(requesterText: string): { owner: string; repo: string } | undefined {
    const match = /(?:^|\s)repo:([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})(?=\s|$|[.,;:!?)])/.exec(requesterText);
    return match ? { owner: match[1], repo: match[2].replace(/[.]+$/, '') } : undefined;
}

/** The requester's words without the agent mention (`@Qaaq`) and the `repo:` hint. */
export function cleanQaapLinearRequest(requesterText: string): string {
    return requesterText
        .replace(/(?:^|\s)repo:[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+/g, ' ')
        .replace(/@qaa[pq]\b/gi, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim();
}
