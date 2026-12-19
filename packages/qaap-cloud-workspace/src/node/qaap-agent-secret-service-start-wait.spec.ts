// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import {
    QAAP_SECRET_REF_TTL_MS,
    type QaapSecretRequestSpec,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { QaapAgentSecretService, type QaapSecretRequestCaller, type QaapSecretStartResult } from './qaap-agent-secret-service';

const REF = /^qsr_[0-9a-f]{32}$/;
const CALLER: QaapSecretRequestCaller = { taskId: 't1', ownerLogin: 'alice', conversationId: 'c1' };
/** A helper of the parent task t1 (conversation c1), with its own task t2 and conversation c2. */
const HELPER: QaapSecretRequestCaller = { taskId: 't2', ownerLogin: 'alice', conversationId: 'c2', parentConversationId: 'c1', attendedViaTaskId: 't1' };
const UNKNOWN_ID = '0'.repeat(32);

function spec(label: string, timeoutSec = 300): QaapSecretRequestSpec {
    return { label, reason: 'The install needs root', timeoutSec, single: true, fields: [{ name: 'value', label, secret: true }] };
}

function startOne(service: QaapAgentSecretService, caller: QaapSecretRequestCaller = CALLER, label = 'Sudo password', timeoutSec = 300): string {
    return requireStarted(service.start(caller, spec(label, timeoutSec))).requestId;
}

function requireStarted(result: QaapSecretStartResult): { requestId: string; expiresAt: number } {
    if (!result.ok) {
        throw new Error(`start refused: ${result.code}`);
    }
    return { requestId: result.requestId, expiresAt: result.expiresAt };
}

describe('QaapAgentSecretService start and wait', () => {
    let service: QaapAgentSecretService;

    beforeEach(() => {
        service = new QaapAgentSecretService();
    });

    afterEach(() => {
        service.setPendingListener(undefined);
        service.releaseTask('t1');
        service.releaseTask('t2');
    });

    it('parks a request without a held call: start answers its id, and the card is listed as a CLI request', () => {
        const started = requireStarted(service.start(CALLER, spec('Sudo password')));
        expect(started.requestId).to.match(/^[0-9a-f]{32}$/);
        expect(started.expiresAt).to.be.greaterThan(Date.now());
        const [card] = service.listPending('t1');
        expect(card.id).to.equal(started.requestId);
        expect(card.origin).to.equal('cli');
    });

    it('answers pending while the user has not answered, then the refs once, then used-or-expired', async () => {
        const id = startOne(service);
        expect(await service.wait('t1', 'alice', id, 10)).to.deep.equal({ ok: false, code: 'pending' });
        service.submit('alice', 't1', id, { values: { value: 'hunter2' } });
        const first = await service.wait('t1', 'alice', id, 10);
        expect(first.ok).to.equal(true);
        expect((first as { refs: Record<string, string> }).refs.value).to.match(REF);
        expect((first as { single: boolean }).single).to.equal(true);
        expect(await service.wait('t1', 'alice', id, 10)).to.deep.equal({ ok: false, code: 'used-or-expired' });
    });

    it('wakes a waiting call as soon as the user answers, without waiting out its time', async () => {
        const id = startOne(service);
        const waiting = service.wait('t1', 'alice', id, 5000);
        service.submit('alice', 't1', id, { values: { value: 'hunter2' } });
        expect((await waiting).ok).to.equal(true);
    });

    it('delivers a cancelled and an expired outcome once', async () => {
        const cancelled = startOne(service);
        const waiting = service.wait('t1', 'alice', cancelled, 5000);
        service.cancel('alice', 't1', cancelled);
        expect(await waiting).to.deep.equal({ ok: false, code: 'cancelled' });
        expect(await service.wait('t1', 'alice', cancelled, 10)).to.deep.equal({ ok: false, code: 'used-or-expired' });

        const expired = startOne(service, CALLER, 'Other', 0.05);
        expect(await service.wait('t1', 'alice', expired, 2000)).to.deep.equal({ ok: false, code: 'expired' });
        expect(await service.wait('t1', 'alice', expired, 10)).to.deep.equal({ ok: false, code: 'used-or-expired' });
    });

    it('delivers an outcome to the first waiter only: a second waiter gets used-or-expired', async () => {
        const id = startOne(service);
        const first = service.wait('t1', 'alice', id, 5000);
        const second = service.wait('t1', 'alice', id, 5000);
        service.submit('alice', 't1', id, { values: { value: 'hunter2' } });
        expect((await first).ok).to.equal(true);
        expect(await second).to.deep.equal({ ok: false, code: 'used-or-expired' });
    });

    it('answers used-or-expired for an unknown id, another task or another owner; the owner login is matched like the request path', async () => {
        const id = startOne(service);
        expect(await service.wait('t1', 'alice', UNKNOWN_ID, 10)).to.deep.equal({ ok: false, code: 'used-or-expired' });
        expect(await service.wait('t2', 'alice', id, 10)).to.deep.equal({ ok: false, code: 'used-or-expired' });
        expect(await service.wait('t1', 'mallory', id, 10)).to.deep.equal({ ok: false, code: 'used-or-expired' });
        expect(await service.wait('t1', 'Alice', id, 10)).to.deep.equal({ ok: false, code: 'pending' });
    });

    it('keeps a request parked when its waiting call stops: the wait signal only ends that call', async () => {
        const id = startOne(service);
        const controller = new AbortController();
        controller.abort();
        expect(await service.wait('t1', 'alice', id, 5000, controller.signal)).to.deep.equal({ ok: false, code: 'pending' });
        expect(service.listPending('t1').map(card => card.id)).to.deep.equal([id]);
        service.submit('alice', 't1', id, { values: { value: 'hunter2' } });
        expect((await service.wait('t1', 'alice', id, 10)).ok).to.equal(true);
    });

    it('drops an undelivered outcome when its task is released, so a later wait finds nothing', async () => {
        const id = startOne(service);
        service.submit('alice', 't1', id, { values: { value: 'hunter2' } });
        service.releaseTask('t1');
        expect(await service.wait('t1', 'alice', id, 10)).to.deep.equal({ ok: false, code: 'used-or-expired' });
    });

    it('drops an undelivered outcome after the ref TTL, wiping its refs', () => {
        const clock = sinon.useFakeTimers({ now: 1_000 });
        try {
            const id = startOne(service);
            service.submit('alice', 't1', id, { values: { value: 'hunter2' } });
            clock.tick(QAAP_SECRET_REF_TTL_MS + 1);
            return service.wait('t1', 'alice', id, 10).then(result => {
                expect(result).to.deep.equal({ ok: false, code: 'used-or-expired' });
            });
        } finally {
            clock.restore();
        }
    });

    it('refuses more than the per-task maximum, counting a helper attended through the parent task', () => {
        startOne(service, CALLER, 'p0');
        startOne(service, CALLER, 'p1');
        startOne(service, HELPER, 'h0');
        expect(service.start(CALLER, spec('p9'))).to.deep.equal({ ok: false, code: 'too-many' });
        expect(service.start(HELPER, spec('h9'))).to.deep.equal({ ok: false, code: 'too-many' });
    });

    it('answers the same request id for a repeated start with the same label while the first is pending', () => {
        const first = startOne(service, CALLER, 'Sudo');
        const second = startOne(service, CALLER, 'Sudo');
        expect(second).to.equal(first);
        expect(service.listPending('t1')).to.have.length(1);
    });

    it('a repeated start is a retry only for the same CLI request: other fields or a MCP-parked card stack their own card', async () => {
        const first = startOne(service, CALLER, 'Sudo');
        const otherFields = service.start(CALLER, { ...spec('Sudo'), fields: [{ name: 'token', label: 'Sudo', secret: true }] });
        expect(requireStarted(otherFields).requestId).to.not.equal(first);
        expect(service.listPending('t1')).to.have.length(2);

        const controller = new AbortController();
        const parked = service.request(CALLER, spec('Sudo'), controller.signal);
        expect(service.listPending('t1')).to.have.length(3);
        controller.abort();
        expect(await parked).to.deep.equal({ ok: false, code: 'aborted' });
        // The same CLI request again (same label and fields) is still answered with the first request's id.
        expect(startOne(service, CALLER, 'Sudo')).to.equal(first);
    });

    it('lists the pending requests of helpers, with their parent conversation, and marks their cards as helpers', () => {
        startOne(service, CALLER, 'top');
        startOne(service, HELPER, 'helper secret');
        const entries = service.listPendingHelperEntries();
        expect(entries).to.have.length(1);
        expect(entries[0]).to.deep.include({ taskId: 't2', conversationId: 'c2', parentConversationId: 'c1' });
        expect(entries[0].summary.label).to.equal('helper secret');
        expect(entries[0].summary.fromHelper).to.equal(true);
        expect(service.listPending('t1')[0].fromHelper).to.equal(undefined);
    });

    it('marks a helper\'s card as a helper\'s even when it carries no requester label', () => {
        startOne(service, HELPER, 'untitled');
        const [card] = service.listPending('t2');
        expect(card.requester).to.equal(undefined);
        expect(card.fromHelper).to.equal(true);
    });

    it('ends a helper\'s pending requests with its attending parent task, and forgets their outcomes', async () => {
        const id = startOne(service, HELPER, 'helper secret');
        service.releaseTask('t1');
        expect(service.listPending('t2')).to.have.length(0);
        expect(await service.wait('t2', 'alice', id, 10)).to.deep.equal({ ok: false, code: 'used-or-expired' });
    });

    it('keeps a helper\'s label short and single-line, and drops an empty one', () => {
        const longTitle = `Helper\u0007  \n title ${'x'.repeat(100)}`;
        startOne(service, { ...HELPER, requester: { title: longTitle, agent: 'claude', branch: 'qaap/feat' } }, 'h1');
        const [card] = service.listPending('t2');
        expect(card.requester?.title?.length).to.be.at.most(60);
        expect(card.requester?.title?.startsWith('Helper title xxx')).to.equal(true);
        expect(card.requester?.agent).to.equal('claude');
        expect(card.requester?.branch).to.equal('qaap/feat');
        service.releaseTask('t2');
        startOne(service, { ...HELPER, requester: { title: '\u0001  \n' } }, 'h2');
        expect(service.listPending('t2')[0].requester).to.equal(undefined);
    });

    it('marks an HTTP request as an MCP request and a start as a CLI request', async () => {
        const outcome = service.request(CALLER, spec('via mcp'), new AbortController().signal);
        const [card] = service.listPending('t1');
        expect(card.origin).to.equal('mcp');
        service.cancel('alice', 't1', card.id);
        await outcome;
    });

    it('tells the listener the requester and its parent when a request is parked and when it ends', () => {
        const calls: string[][] = [];
        service.setPendingListener(ids => calls.push([...ids]));
        const id = startOne(service, HELPER, 'h');
        expect(calls).to.deep.equal([['c2', 'c1']]);
        expect(service.hasPendingForConversation('c2')).to.equal(true);
        expect(service.hasPendingForConversation('c1')).to.equal(true);
        expect(service.hasPendingForConversation('c9')).to.equal(false);
        service.cancel('alice', 't2', id);
        expect(calls).to.deep.equal([['c2', 'c1'], ['c2', 'c1']]);
        expect(service.hasPendingForConversation('c1')).to.equal(false);
    });

    it('tells the listener only the requester for a task of its own', () => {
        const calls: string[][] = [];
        service.setPendingListener(ids => calls.push([...ids]));
        startOne(service);
        expect(calls).to.deep.equal([['c1']]);
    });

    it('never lets a throwing listener change the request', () => {
        service.setPendingListener(() => {
            throw new Error('listener failed');
        });
        expect(() => startOne(service)).to.not.throw();
        expect(service.listPending('t1')).to.have.length(1);
    });
});
