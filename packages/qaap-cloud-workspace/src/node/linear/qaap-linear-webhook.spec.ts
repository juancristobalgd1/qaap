// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { createHmac } from 'crypto';
import {
    cleanQaapLinearRequest,
    parseQaapLinearRepositoryHint,
    parseQaapLinearWebhook,
    QAAP_LINEAR_WEBHOOK_MAX_AGE_MS,
    verifyQaapLinearWebhook,
} from './qaap-linear-webhook';

describe('qaap-linear-webhook', () => {
    const secret = 'lin-webhook-secret';
    const now = 1_700_000_000_000;
    const sign = (body: Buffer, key: string = secret): string => createHmac('sha256', key).update(body).digest('hex');
    const delivery = (fields: Record<string, unknown> = {}): Buffer => Buffer.from(JSON.stringify({
        type: 'AgentSessionEvent', action: 'created', organizationId: 'org-1', appUserId: 'app-1', oauthClientId: 'client-1',
        webhookTimestamp: now, agentSession: { id: 'session-1', creatorId: 'user-1', issueId: 'issue-1' }, ...fields,
    }));

    describe('verifyQaapLinearWebhook', () => {
        it('accepts the HMAC of the raw bytes within a minute', () => {
            const body = delivery();
            expect(verifyQaapLinearWebhook(secret, sign(body), body, now)).to.equal(true);
            expect(verifyQaapLinearWebhook(secret, sign(body).toUpperCase(), body, now + QAAP_LINEAR_WEBHOOK_MAX_AGE_MS)).to.equal(true);
        });

        it('refuses another secret, altered bytes, a replay after a minute and malformed input', () => {
            const body = delivery();
            expect(verifyQaapLinearWebhook(secret, sign(body, 'other'), body, now)).to.equal(false);
            expect(verifyQaapLinearWebhook(secret, sign(body), Buffer.concat([body, Buffer.from(' ')]), now)).to.equal(false);
            expect(verifyQaapLinearWebhook(secret, sign(body), body, now + QAAP_LINEAR_WEBHOOK_MAX_AGE_MS + 1)).to.equal(false);
            expect(verifyQaapLinearWebhook(secret, sign(body), body, now - QAAP_LINEAR_WEBHOOK_MAX_AGE_MS - 1)).to.equal(false);
            expect(verifyQaapLinearWebhook(undefined, sign(body), body, now)).to.equal(false);
            expect(verifyQaapLinearWebhook(secret, undefined, body, now)).to.equal(false);
            expect(verifyQaapLinearWebhook(secret, 'zz', body, now)).to.equal(false);
            const noTimestamp = Buffer.from(JSON.stringify({ type: 'AgentSessionEvent' }));
            expect(verifyQaapLinearWebhook(secret, sign(noTimestamp), noTimestamp, now)).to.equal(false);
        });
    });

    describe('parseQaapLinearWebhook', () => {
        const parse = (fields: Record<string, unknown> = {}, id: string = 'delivery-1') => parseQaapLinearWebhook(id, JSON.parse(delivery(fields).toString()));

        it('reads a delegation or mention', () => {
            expect(parse()).to.deep.equal({
                kind: 'agent-session', action: 'created', deliveryId: 'delivery-1', organizationId: 'org-1', appUserId: 'app-1',
                oauthClientId: 'client-1', sessionId: 'session-1', creatorId: 'user-1', issueId: 'issue-1',
            });
        });

        it('reads a prompt with its author, and refuses one without', () => {
            const prompted = parse({ action: 'prompted', agentActivity: { id: 'act-1', userId: 'user-2', content: { type: 'prompt', body: 'also fix B' } } });
            expect(prompted).to.include({ kind: 'agent-session', action: 'prompted' });
            expect((prompted as { activity: unknown }).activity).to.deep.equal({ id: 'act-1', userId: 'user-2', body: 'also fix B' });
            expect(parse({ action: 'prompted', agentActivity: { id: 'act-1', content: { body: 'x' } } })).to.deep.equal({ kind: 'ignored', reason: 'prompt without author' });
        });

        it('reads the app revocation and ignores everything else', () => {
            expect(parse({ type: 'OAuthApp', action: 'revoked' })).to.deep.equal({ kind: 'revoked', organizationId: 'org-1', oauthClientId: 'client-1' });
            expect(parse({ type: 'Issue', action: 'create' }).kind).to.equal('ignored');
            expect(parse({ action: 'updated' }).kind).to.equal('ignored');
            expect(parse({ organizationId: undefined }).kind).to.equal('ignored');
            expect(parse({}, '').kind).to.equal('ignored');
            expect(parseQaapLinearWebhook('d', undefined).kind).to.equal('ignored');
        });
    });

    describe('repository hint and request text', () => {
        it('takes repo:owner/name as a whole word, nothing else', () => {
            expect(parseQaapLinearRepositoryHint('@Qaaq fix it repo:acme/web-app please')).to.deep.equal({ owner: 'acme', repo: 'web-app' });
            expect(parseQaapLinearRepositoryHint('repo:acme/demo.')).to.deep.equal({ owner: 'acme', repo: 'demo' });
            expect(parseQaapLinearRepositoryHint('see myrepo:acme/demo')).to.equal(undefined);
            expect(parseQaapLinearRepositoryHint('repo:acme')).to.equal(undefined);
            expect(parseQaapLinearRepositoryHint('repo:-bad/x')).to.equal(undefined);
        });

        it('drops the mention and the hint from the request', () => {
            expect(cleanQaapLinearRequest('@Qaaq   please fix the header repo:acme/web')).to.equal('please fix the header');
            expect(cleanQaapLinearRequest('@qaap')).to.equal('');
        });
    });
});
