// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    clearQaapPreviewDisplayPortRegistry,
    lookupQaapPreviewDisplayPort,
    lookupQaapPreviewOriginForPort,
    rememberQaapPreviewDisplayPort,
} from '@theia/qaap-adapters/lib/browser/qaap-preview-display-port-registry';
import { devPreviewProbeBackoffDelays, probeQaapDevPreviewPort, probeQaapIdentityPreview, resolveQaapIdentityProbeState, waitForQaapDevPreviewPort } from './qaap-dev-preview-client';
import type { QaapDevPreviewProbeResponse } from '../common/qaap-dev-preview';

describe('qaap-dev-preview-client cancellation', () => {
    const globals = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
    const originalWindow = globals.window;
    const originalFetch = globals.fetch;
    let requests: number;

    beforeEach(() => {
        requests = 0;
        globals.window = { location: { origin: 'http://ide.test' } };
        // Never answers on its own: settles only when its signal aborts.
        globals.fetch = ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
            requests++;
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })) as typeof fetch;
    });

    afterEach(() => {
        globals.window = originalWindow;
        globals.fetch = originalFetch;
    });

    it('aborts the in-flight port and identity probes when the caller signal fires', async () => {
        const controller = new AbortController();
        const startedAt = Date.now();
        const port = probeQaapDevPreviewPort(5173, controller.signal);
        const identity = probeQaapIdentityPreview('abc', controller.signal);
        setTimeout(() => controller.abort(), 10);
        expect((await port).ready).to.equal(false);
        expect((await identity).ready).to.equal(false);
        expect(Date.now() - startedAt).to.be.lessThan(1000);
    });

    it('stops polling once aborted and keeps the no-signal signature working', async () => {
        const controller = new AbortController();
        const startedAt = Date.now();
        const waiting = waitForQaapDevPreviewPort(5173, { maxAttempts: 50, intervalMs: 1000, signal: controller.signal });
        setTimeout(() => controller.abort(), 10);
        expect(await waiting).to.equal(undefined);
        expect(requests).to.equal(1);
        expect(Date.now() - startedAt).to.be.lessThan(500);
        globals.fetch = (() => Promise.resolve(new Response(JSON.stringify({ ready: true, previewUrl: 'http://ide.test/qaap-dev/5173/' })))) as typeof fetch;
        expect((await probeQaapDevPreviewPort(5173)).ready).to.equal(true);
    });

    it('backs off ×1.5 up to 4 s while keeping the fixed schedule\'s sleep budget', () => {
        const noJitter = (): number => 0.5;
        const delays = devPreviewProbeBackoffDelays(30, 500, noJitter);
        expect(delays.slice(0, 4)).to.deep.equal([500, 750, 1125, 1687.5]);
        expect(Math.max(...delays)).to.equal(4000);
        expect(delays.reduce((sum, delay) => sum + delay, 0)).to.equal(29 * 500);
        expect(devPreviewProbeBackoffDelays(8, 5000, noJitter).every(delay => delay === 5000)).to.equal(true);
        expect(devPreviewProbeBackoffDelays(1, 500)).to.deep.equal([]);
    });

    it('probes once per backoff step within the budget', async () => {
        globals.fetch = (() => {
            requests++;
            return Promise.resolve(new Response(JSON.stringify({ ready: false, previewUrl: '' })));
        }) as typeof fetch;
        const startedAt = Date.now();
        expect(await waitForQaapDevPreviewPort(5173, { maxAttempts: 5, intervalMs: 20, random: () => 0.5 })).to.equal(undefined);
        // Budget 4 × 20 ms = 80 ms of sleep as [20, 30, 30] → 4 probes instead of 5.
        expect(requests).to.equal(4);
        expect(Date.now() - startedAt).to.be.at.least(75);
        requests = 0;
        expect(await waitForQaapDevPreviewPort(5173, { maxAttempts: 0 })).to.equal(undefined);
        expect(requests).to.equal(0);
    });

    it('jitters each backoff step by ±20% without changing the total budget', () => {
        expect(devPreviewProbeBackoffDelays(30, 500, () => 0)[0]).to.equal(400);
        expect(devPreviewProbeBackoffDelays(30, 500, () => 0.999)[0]).to.be.closeTo(600, 0.5);
        for (const random of [() => 0, () => 0.999, Math.random]) {
            const delays = devPreviewProbeBackoffDelays(30, 500, random);
            expect(delays.reduce((sum, delay) => sum + delay, 0)).to.be.closeTo(29 * 500, 1e-6);
            expect(Math.max(...delays)).to.be.at.most(4000 * 1.2);
        }
    });
});

describe('qaap-dev-preview-client identity probe state', () => {
    const globals = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
    const originalWindow = globals.window;
    const originalFetch = globals.fetch;

    beforeEach(() => {
        globals.window = { location: { origin: 'http://ide.test' } };
    });

    afterEach(() => {
        globals.window = originalWindow;
        globals.fetch = originalFetch;
    });

    const answer = (status: number, body?: unknown): void => {
        globals.fetch = (() => Promise.resolve(new Response(body === undefined ? '' : JSON.stringify(body), { status }))) as typeof fetch;
    };

    it('treats only a 403 or an explicit backend state as definitive', () => {
        expect(resolveQaapIdentityProbeState('network-error')).to.equal('unknown');
        expect(resolveQaapIdentityProbeState({ status: 403 })).to.equal('gone');
        expect(resolveQaapIdentityProbeState({ status: 503 })).to.equal('unknown');
        expect(resolveQaapIdentityProbeState({ status: 502 })).to.equal('unknown');
        expect(resolveQaapIdentityProbeState({ status: 404 })).to.equal('unknown');
        expect(resolveQaapIdentityProbeState({ status: 200, body: { ready: false, state: 'booting' } })).to.equal('booting');
        expect(resolveQaapIdentityProbeState({ status: 200, body: { ready: false, state: 'bogus' } })).to.equal('stopped');
        // Backends predating `state`.
        expect(resolveQaapIdentityProbeState({ status: 200, body: { ready: true } })).to.equal('ready');
        expect(resolveQaapIdentityProbeState({ status: 200, body: { ready: false } })).to.equal('stopped');
    });

    it('maps probe responses to states without losing the legacy fields', async () => {
        answer(403, { ready: false, previewUrl: '', previewId: 'abc', state: 'gone' });
        expect((await probeQaapIdentityPreview('abc')).state).to.equal('gone');

        answer(503);
        const coldStart = await probeQaapIdentityPreview('abc');
        expect(coldStart.state).to.equal('unknown');
        expect(coldStart.ready).to.equal(false);

        answer(200, { ready: false, previewUrl: 'http://ide.test/qaap-preview/abc/', previewId: 'abc', state: 'booting', projectId: 'p' });
        const booting = await probeQaapIdentityPreview('abc');
        expect(booting).to.include({ ready: false, state: 'booting', projectId: 'p' });

        answer(200, { ready: true, previewUrl: 'http://ide.test/qaap-preview/abc/', previewId: 'abc' });
        expect(await probeQaapIdentityPreview('abc')).to.include({ ready: true, state: 'ready', readiness: 'transport_ready' });

        globals.fetch = (() => Promise.reject(new Error('offline'))) as typeof fetch;
        expect((await probeQaapIdentityPreview('abc')).state).to.equal('unknown');
    });

    it('keeps a port probe\'s `listening` answer and flags an unanswered probe as failed', async () => {
        answer(200, { ready: false, listening: true, previewUrl: 'http://ide.test/qaap-dev/3001/' });
        expect(await probeQaapDevPreviewPort(3001)).to.include({ ready: false, listening: true });

        answer(200, { ready: false, previewUrl: 'http://ide.test/qaap-dev/3001/' });
        const down = await probeQaapDevPreviewPort(3001);
        expect(down.listening).to.equal(undefined);
        expect(down.probeFailed).to.equal(undefined);

        globals.fetch = (() => Promise.reject(new Error('offline'))) as typeof fetch;
        expect(await probeQaapDevPreviewPort(3001)).to.include({ ready: false, probeFailed: true });
    });
});

describe('qaap-dev-preview-client listening grace', () => {
    const listening = (): QaapDevPreviewProbeResponse => ({ ready: false, listening: true, previewUrl: '' });
    const ready = (): QaapDevPreviewProbeResponse => ({ ready: true, readiness: 'transport_ready', previewUrl: '' });
    const down = (): QaapDevPreviewProbeResponse => ({ ready: false, previewUrl: '' });

    /** Replays `answers` in order and repeats the last one once they run out. */
    function scripted(answers: Array<() => QaapDevPreviewProbeResponse>): { probe: (port: number) => Promise<QaapDevPreviewProbeResponse>; calls: () => number } {
        let calls = 0;
        return {
            probe: async (): Promise<QaapDevPreviewProbeResponse> => {
                const answer = answers[Math.min(calls, answers.length - 1)];
                calls++;
                return answer();
            },
            calls: () => calls,
        };
    }

    it('keeps polling a listening port past maxAttempts and resolves when it becomes ready', async () => {
        const script = scripted([listening, listening, listening, listening, ready]);
        let listeningNotified = 0;
        const result = await waitForQaapDevPreviewPort(5173, {
            maxAttempts: 2,
            intervalMs: 1,
            listeningGraceMs: 10_000,
            onListening: () => { listeningNotified++; },
            probe: script.probe,
        });
        expect(result?.ready).to.equal(true);
        expect(script.calls()).to.equal(5);
        expect(listeningNotified).to.equal(1);
    });

    it('gives up after maxAttempts when nothing listens', async () => {
        const script = scripted([down]);
        const result = await waitForQaapDevPreviewPort(5173, { maxAttempts: 3, intervalMs: 1, random: () => 0.5, probe: script.probe });
        expect(result).to.equal(undefined);
        expect(script.calls()).to.equal(3);
    });

    it('counts listening probes like any other when no grace is set', async () => {
        const script = scripted([listening]);
        let listeningNotified = 0;
        const result = await waitForQaapDevPreviewPort(5173, {
            maxAttempts: 3,
            intervalMs: 1,
            random: () => 0.5,
            onListening: () => { listeningNotified++; },
            probe: script.probe,
        });
        expect(result).to.equal(undefined);
        expect(script.calls()).to.equal(3);
        expect(listeningNotified).to.equal(1);
    });

    it('stops once the listening grace window has elapsed', async () => {
        const script = scripted([listening]);
        const startedAt = Date.now();
        const result = await waitForQaapDevPreviewPort(5173, { maxAttempts: 2, intervalMs: 5, listeningGraceMs: 30, probe: script.probe });
        expect(result).to.equal(undefined);
        expect(script.calls()).to.be.greaterThan(1);
        expect(Date.now() - startedAt).to.be.lessThan(1000);
    });
});

describe('qaap-dev-preview-client stale display-port eviction', () => {
    const globals = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
    const originalWindow = globals.window;
    const originalFetch = globals.fetch;
    const isolated = 'http://deadbeef111122223333444455556666.localhost:53784';

    beforeEach(() => {
        clearQaapPreviewDisplayPortRegistry();
        globals.window = { location: { origin: 'http://127.0.0.1:53784' } };
    });

    afterEach(() => {
        clearQaapPreviewDisplayPortRegistry();
        globals.window = originalWindow;
        globals.fetch = originalFetch;
    });

    it('forgets a remembered origin when probeQaapIdentityPreview answers 403 or gone', async () => {
        rememberQaapPreviewDisplayPort(`${isolated}/`, 5199);
        expect(lookupQaapPreviewOriginForPort(5199)).to.equal(isolated);

        globals.fetch = (() => Promise.resolve(new Response('', { status: 403 }))) as typeof fetch;
        const result = await probeQaapIdentityPreview('deadbeef111122223333444455556666');
        expect(result.state).to.equal('gone');
        expect(lookupQaapPreviewDisplayPort(`${isolated}/`)).to.equal(undefined);
        expect(lookupQaapPreviewOriginForPort(5199)).to.equal(undefined);

        rememberQaapPreviewDisplayPort(`${isolated}/`, 5199);
        globals.fetch = (() => Promise.resolve(new Response(JSON.stringify({ ready: false, state: 'gone', previewUrl: `${isolated}/`, port: 5199 }), { status: 200 }))) as typeof fetch;
        const bodyGone = await probeQaapIdentityPreview('p-canonical', undefined, `${isolated}/`);
        expect(bodyGone.state).to.equal('gone');
        expect(lookupQaapPreviewOriginForPort(5199)).to.equal(undefined);
    });

    it('keeps a remembered origin on transient 503/network errors', async () => {
        rememberQaapPreviewDisplayPort(`${isolated}/`, 5199);
        globals.fetch = (() => Promise.resolve(new Response('', { status: 503 }))) as typeof fetch;
        expect((await probeQaapIdentityPreview('deadbeef111122223333444455556666')).state).to.equal('unknown');
        expect(lookupQaapPreviewOriginForPort(5199)).to.equal(isolated);
    });

    it('forgets a remembered port when probeQaapDevPreviewPort answers with no active claim', async () => {
        rememberQaapPreviewDisplayPort(`${isolated}/`, 5199);
        globals.fetch = (() => Promise.resolve(new Response(JSON.stringify({ ready: false, previewUrl: 'http://127.0.0.1:53784/qaap-dev/5199/' }), { status: 200 }))) as typeof fetch;
        await probeQaapDevPreviewPort(5199);
        expect(lookupQaapPreviewOriginForPort(5199)).to.equal(undefined);
    });
});
