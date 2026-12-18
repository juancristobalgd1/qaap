// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_SECRET_MAX_PENDING_PER_TASK,
    QAAP_SECRET_REF_TTL_MS,
    type QaapSecretRequestSpec,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { QaapAgentSecretService, type QaapSecretRequestOutcome } from './qaap-agent-secret-service';

const REF = /^qsr_[0-9a-f]{32}$/;

function spec(timeoutSec: number, names: readonly string[] = ['value']): QaapSecretRequestSpec {
    return {
        label: 'Sudo password',
        reason: 'The install needs root',
        timeoutSec,
        single: names.length === 1 && names[0] === 'value',
        fields: names.map(name => ({ name, label: name, secret: true })),
    };
}

/** Parks a request for `taskId` and returns its promise, its signal and the id of the card it created. */
function park(service: QaapAgentSecretService, options: { taskId?: string; owner?: string; timeoutSec?: number; names?: readonly string[] } = {}): {
    outcome: Promise<QaapSecretRequestOutcome>;
    controller: AbortController;
    id: string;
} {
    const taskId = options.taskId ?? 't1';
    const controller = new AbortController();
    const outcome = service.request({ taskId, ownerLogin: options.owner ?? 'alice', conversationId: 'c1' }, spec(options.timeoutSec ?? 300, options.names), controller.signal);
    const card = service.listPending(taskId).at(-1);
    if (!card) {
        throw new Error('no pending card');
    }
    return { outcome, controller, id: card.id };
}

describe('QaapAgentSecretService', () => {
    let service: QaapAgentSecretService;

    beforeEach(() => {
        service = new QaapAgentSecretService();
    });

    afterEach(() => {
        service.releaseTask('t1');
        service.releaseTask('t2');
    });

    it('settles a parked request with one ref per field once the user submits, and lists only metadata meanwhile', async () => {
        const { outcome, id } = park(service, { names: ['email', 'password'] });
        const card = service.listPending('t1');
        expect(card).to.have.length(1);
        expect(card[0].id).to.match(/^[0-9a-f]{32}$/);
        expect(card[0].label).to.equal('Sudo password');
        expect(JSON.stringify(card)).to.not.include('hunter2');

        const submitted = service.submit('alice', 't1', id, { values: { email: 'a@b.c', password: 'hunter2' } });
        expect(submitted).to.deep.equal({ ok: true });
        const result = await outcome;
        expect(result.ok).to.equal(true);
        if (result.ok) {
            expect(Object.keys(result.refs).sort()).to.deep.equal(['email', 'password']);
            expect(result.refs.password).to.match(REF);
            expect(result.refs.email).to.match(REF);
        }
        expect(service.listPending('t1')).to.have.length(0);
    });

    it('ends a request as cancelled when the user declines it, and a second cancel finds nothing', async () => {
        const { outcome, id } = park(service);
        expect(service.cancel('alice', 't1', id)).to.equal(true);
        expect(await outcome).to.deep.equal({ ok: false, code: 'cancelled' });
        expect(service.cancel('alice', 't1', id)).to.equal(false);
    });

    it('expires a request whose timeout passes before the user answers', async () => {
        const { outcome, id } = park(service, { timeoutSec: 0.01 });
        expect(await outcome).to.deep.equal({ ok: false, code: 'expired' });
        expect(service.submit('alice', 't1', id, { values: { value: 'late' } })).to.deep.equal({ ok: false, code: 'expired' });
    });

    it('aborts a request whose signal fires, and refuses one that is already aborted', async () => {
        const parked = park(service);
        parked.controller.abort();
        expect(await parked.outcome).to.deep.equal({ ok: false, code: 'aborted' });
        expect(service.listPending('t1')).to.have.length(0);

        const aborted = new AbortController();
        aborted.abort();
        const outcome = await service.request({ taskId: 't1', ownerLogin: 'alice', conversationId: 'c1' }, spec(300), aborted.signal);
        expect(outcome).to.deep.equal({ ok: false, code: 'aborted' });
        expect(service.listPending('t1')).to.have.length(0);
    });

    it('refuses a request beyond the per-task maximum of pending requests, but not for another task', async () => {
        const waiting: Promise<QaapSecretRequestOutcome>[] = [];
        for (let i = 0; i < QAAP_SECRET_MAX_PENDING_PER_TASK; i++) {
            waiting.push(park(service).outcome);
        }
        const refused = await service.request({ taskId: 't1', ownerLogin: 'alice', conversationId: 'c1' }, spec(300), new AbortController().signal);
        expect(refused).to.deep.equal({ ok: false, code: 'too-many' });
        expect(service.listPending('t1')).to.have.length(QAAP_SECRET_MAX_PENDING_PER_TASK);

        const other = park(service, { taskId: 't2' });
        expect(service.listPending('t2')).to.have.length(1);
        service.releaseTask('t1');
        service.releaseTask('t2');
        expect(await Promise.all(waiting)).to.deep.equal(waiting.map(() => ({ ok: false, code: 'aborted' })));
        expect(await other.outcome).to.deep.equal({ ok: false, code: 'aborted' });
    });

    it('refuses a submit from another owner or another task, and keeps the request pending', () => {
        const { id } = park(service);
        expect(service.submit('mallory', 't1', id, { values: { value: 'x' } })).to.deep.equal({ ok: false, code: 'expired' });
        expect(service.submit('alice', 't2', id, { values: { value: 'x' } })).to.deep.equal({ ok: false, code: 'expired' });
        expect(service.cancel('mallory', 't1', id)).to.equal(false);
        expect(service.listPending('t1')).to.have.length(1);
    });

    it('refuses an invalid body without settling the request, so the user can correct it', async () => {
        const { outcome, id } = park(service, { names: ['email', 'password'] });
        expect(service.submit('alice', 't1', id, { values: { email: 'a@b.c' } })).to.deep.equal({ ok: false, code: 'invalid-request' });
        expect(service.submit('alice', 't1', id, { values: { email: 'a@b.c', password: 'two\nlines' } })).to.deep.equal({ ok: false, code: 'invalid-request' });
        expect(service.listPending('t1')).to.have.length(1);
        service.submit('alice', 't1', id, { values: { email: 'a@b.c', password: 'ok' } });
        expect((await outcome).ok).to.equal(true);
    });

    it('consumes refs once: the values come back and a reused ref fails as used-or-expired', async () => {
        const { outcome, id } = park(service);
        service.submit('alice', 't1', id, { values: { value: 'hunter2' } });
        const result = await outcome;
        if (!result.ok) {
            throw new Error('not provided');
        }
        const ref = result.refs.value;
        expect(service.consume('t1', 'alice', [ref])).to.deep.equal({ ok: true, values: { [ref]: 'hunter2' } });
        expect(service.consume('t1', 'alice', [ref])).to.deep.equal({ ok: false, code: 'used-or-expired' });
    });

    it('consumes all or nothing: one unknown ref fails the call and leaves the others usable', async () => {
        const { outcome, id } = park(service, { names: ['email', 'password'] });
        service.submit('alice', 't1', id, { values: { email: 'a@b.c', password: 'pw' } });
        const result = await outcome;
        if (!result.ok) {
            throw new Error('not provided');
        }
        const bogus = `qsr_${'0'.repeat(32)}`;
        expect(service.consume('t1', 'alice', [result.refs.email, bogus])).to.deep.equal({ ok: false, code: 'used-or-expired' });
        expect(service.consume('t1', 'alice', [result.refs.email, result.refs.password])).to.deep.equal({
            ok: true,
            values: { [result.refs.email]: 'a@b.c', [result.refs.password]: 'pw' },
        });
    });

    it('refuses refs that belong to another owner or task, without consuming them', async () => {
        const { outcome, id } = park(service);
        service.submit('alice', 't1', id, { values: { value: 'hunter2' } });
        const ref = (await outcome as { ok: true; refs: Record<string, string> }).refs.value;
        expect(service.consume('t2', 'alice', [ref])).to.deep.equal({ ok: false, code: 'used-or-expired' });
        expect(service.consume('t1', 'mallory', [ref])).to.deep.equal({ ok: false, code: 'used-or-expired' });
        expect(service.consume('t1', 'alice', [ref])).to.deep.equal({ ok: true, values: { [ref]: 'hunter2' } });
    });

    it('rejects malformed ref lists as invalid-request', () => {
        expect(service.consume('t1', 'alice', undefined)).to.deep.equal({ ok: false, code: 'invalid-request' });
        expect(service.consume('t1', 'alice', [])).to.deep.equal({ ok: false, code: 'invalid-request' });
        expect(service.consume('t1', 'alice', ['not-a-ref'])).to.deep.equal({ ok: false, code: 'invalid-request' });
        expect(service.consume('t1', 'alice', [42])).to.deep.equal({ ok: false, code: 'invalid-request' });
        const ref = `qsr_${'a'.repeat(32)}`;
        expect(service.consume('t1', 'alice', [ref, ref])).to.deep.equal({ ok: false, code: 'invalid-request' });
        expect(service.consume('t1', 'alice', new Array(17).fill(ref))).to.deep.equal({ ok: false, code: 'invalid-request' });
    });

    it('does not hand out a ref past its expiry', async () => {
        class ClockedSecretService extends QaapAgentSecretService {
            time = 1_000;
            protected override now(): number {
                return this.time;
            }
        }
        const clocked = new ClockedSecretService();
        const controller = new AbortController();
        const outcome = clocked.request({ taskId: 't1', ownerLogin: 'alice', conversationId: 'c1' }, spec(300), controller.signal);
        const id = clocked.listPending('t1')[0].id;
        clocked.submit('alice', 't1', id, { values: { value: 'hunter2' } });
        const result = await outcome as { ok: true; refs: Record<string, string> };
        clocked.time += QAAP_SECRET_REF_TTL_MS + 1;
        expect(clocked.consume('t1', 'alice', [result.refs.value])).to.deep.equal({ ok: false, code: 'used-or-expired' });
    });

    it('matches owners case-insensitively: a request as JCrist takes a submit and a consume as jcrist', async () => {
        const parked = park(service, { owner: 'JCrist' });
        expect(service.submit('jcrist', 't1', parked.id, { values: { value: 'case-value' } })).to.deep.equal({ ok: true });
        const result = await parked.outcome as { ok: true; refs: Record<string, string> };
        expect(result.ok).to.equal(true);
        expect(service.consume('t1', 'JCRIST', [result.refs.value])).to.deep.equal({ ok: true, values: { [result.refs.value]: 'case-value' } });
    });

    it('cancels for a differently cased owner, and still refuses another login', async () => {
        const parked = park(service, { owner: 'JCrist' });
        expect(service.cancel('mallory', 't1', parked.id)).to.equal(false);
        expect(service.cancel(' jcrist ', 't1', parked.id)).to.equal(true);
        expect(await parked.outcome).to.deep.equal({ ok: false, code: 'cancelled' });
    });

    it('discards refs that never reached their taker, so they cannot be consumed', async () => {
        const parked = park(service, { names: ['email', 'password'] });
        service.submit('alice', 't1', parked.id, { values: { email: 'a@b.c', password: 'pw' } });
        const result = await parked.outcome as { ok: true; refs: Record<string, string> };
        service.discard(Object.values(result.refs));
        expect(service.consume('t1', 'alice', [result.refs.email])).to.deep.equal({ ok: false, code: 'used-or-expired' });
        expect(service.consume('t1', 'alice', [result.refs.password])).to.deep.equal({ ok: false, code: 'used-or-expired' });
    });

    it('releases a task: its pending requests end as aborted and its unused refs are gone, other tasks untouched', async () => {
        const answered = park(service);
        service.submit('alice', 't1', answered.id, { values: { value: 'released' } });
        const released = await answered.outcome as { ok: true; refs: Record<string, string> };

        const elsewhere = park(service, { taskId: 't2' });
        service.submit('alice', 't2', elsewhere.id, { values: { value: 'kept-elsewhere' } });
        const kept = await elsewhere.outcome as { ok: true; refs: Record<string, string> };

        const pending = park(service);
        service.releaseTask('t1');
        expect(await pending.outcome).to.deep.equal({ ok: false, code: 'aborted' });
        expect(service.consume('t1', 'alice', [released.refs.value])).to.deep.equal({ ok: false, code: 'used-or-expired' });
        expect(service.consume('t2', 'alice', [kept.refs.value])).to.deep.equal({ ok: true, values: { [kept.refs.value]: 'kept-elsewhere' } });
    });
});
