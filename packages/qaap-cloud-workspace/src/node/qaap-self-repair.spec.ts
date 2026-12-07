// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { createVerify, generateKeyPairSync } from 'crypto';
import { QaapSelfRepairOutbox, QAAP_SELF_REPAIR_OUTBOX_CAPACITY } from './qaap-self-repair-outbox';
import {
    classifyQaapVisualCaptureFailure,
    parseQaapSelfRepairReport,
    qaapSelfRepairFingerprint,
    qaapSelfRepairIssueBody,
    qaapSelfRepairIssueTitle,
    qaapSelfRepairMarker,
    type QaapSelfRepairCategory,
    type QaapSelfRepairReport,
} from './qaap-self-repair-report';
import { QaapSelfRepairReporter, QAAP_SELF_REPAIR_WRITE_WINDOW_MS, type QaapSelfRepairFetch } from './qaap-self-repair-reporter';

const ENV_KEYS = [
    'QAAP_SELF_REPAIR_REPO',
    'QAAP_SELF_REPAIR_GITHUB_TOKEN',
    'QAAP_SELF_REPAIR_GITHUB_APP_ID',
    'QAAP_SELF_REPAIR_GITHUB_APP_PRIVATE_KEY',
    'QAAP_SELF_REPAIR_GITHUB_APP_PRIVATE_KEY_FILE',
    'QAAP_BUILD_SHA',
] as const;

interface RecordedCall {
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body?: Record<string, unknown>;
}

function report(category: QaapSelfRepairCategory, at = 1_000): QaapSelfRepairReport {
    return { kind: 'visual-capture', category, occurredAt: at, harness: 'claude', build: 'abc1234' };
}

describe('qaap-self-repair', () => {
    const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
    beforeEach(() => {
        for (const key of ENV_KEYS) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
    });
    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    describe('report', () => {
        it('classifies Qaap-side capture failures into fixed categories from the messages Qaap writes', () => {
            const cases: Array<[string, QaapSelfRepairCategory]> = [
                ['Automatic capture failed: canvas empty in src/secret-project/Page.tsx', 'capture-failed'],
                ['Vista previa no disponible', 'capture-failed'],
                ['Qaap could not capture the preview this time (the page did not finish loading for the headless browser).', 'capture-incomplete'],
                ['No runnable preview target was found. Add a supported entry point or .qaap/preview.json before requesting visual evidence.', 'no-preview-target'],
                ['The dev server did not become ready for the capture: Error: ACME_API_KEY missing at acme-billing/src/index.ts:3', 'dev-server-not-ready'],
                ['The dev preview did not become ready, so no screenshot could be captured.', 'preview-not-ready'],
                ['The recorded video could not be stored (size cap or storage limit reached).', 'video-not-stored'],
                ['Something entirely different', 'other'],
            ];
            expect(cases.map(([reason]) => classifyQaapVisualCaptureFailure(reason))).to.deep.equal(cases.map(([, category]) => category));
        });

        it('fingerprints by kind and category', () => {
            expect(qaapSelfRepairFingerprint(report('no-preview-target'))).to.equal(qaapSelfRepairFingerprint(report('no-preview-target', 99)));
            expect(qaapSelfRepairFingerprint(report('no-preview-target'))).to.not.equal(qaapSelfRepairFingerprint(report('capture-failed')));
            expect(qaapSelfRepairFingerprint(report('other'))).to.match(/^[a-f0-9]{16}$/);
        });

        it('writes the issue from the category and the allowlisted metadata only', () => {
            const body = qaapSelfRepairIssueBody(report('dev-server-not-ready'), 'abcdef0123456789');
            expect(body.startsWith(qaapSelfRepairMarker('abcdef0123456789'))).to.equal(true);
            expect(body).to.contain('`dev-server-not-ready`');
            expect(body).to.contain('claude');
            expect(qaapSelfRepairIssueTitle(report('no-preview-target'))).to.equal('Qaap repair: No runnable preview target was found for the project');
        });

        it('accepts only the documented shape from a tenant: a known category and short metadata, no free text', () => {
            expect(parseQaapSelfRepairReport({
                kind: 'visual-capture', category: 'capture-failed', occurredAt: 5, harness: 'codex', build: 'x'.repeat(80), summary: 'leaked stderr',
            })).to.deep.equal({ kind: 'visual-capture', category: 'capture-failed', occurredAt: 5, harness: 'codex', build: undefined });
            expect(parseQaapSelfRepairReport({ kind: 'visual-capture', category: 'made-up', occurredAt: 5 })).to.equal(undefined);
            expect(parseQaapSelfRepairReport({ kind: 'other', category: 'other', occurredAt: 5 })).to.equal(undefined);
            expect(parseQaapSelfRepairReport({ kind: 'visual-capture', category: 'other' })).to.equal(undefined);
            expect(parseQaapSelfRepairReport('nope')).to.equal(undefined);
        });
    });

    describe('outbox', () => {
        it('queues category reports with the build, caps them and empties on drain', () => {
            process.env.QAAP_BUILD_SHA = 'deadbee';
            const outbox = new QaapSelfRepairOutbox();
            for (let index = 0; index < QAAP_SELF_REPAIR_OUTBOX_CAPACITY + 5; index++) {
                outbox.enqueue({ kind: 'visual-capture', category: index === 5 ? 'no-preview-target' : 'other', harness: 'pi' }, 10);
            }
            const drained = outbox.drain(20);
            expect(drained).to.have.length(QAAP_SELF_REPAIR_OUTBOX_CAPACITY);
            expect(drained[0]).to.deep.equal({ kind: 'visual-capture', category: 'no-preview-target', occurredAt: 10, harness: 'pi', build: 'deadbee' });
            expect(outbox.size()).to.equal(0);
        });
    });

    describe('reporter', () => {
        function reporterWith(answers: (call: RecordedCall) => { status: number; body: unknown }): { reporter: QaapSelfRepairReporter; calls: RecordedCall[] } {
            const calls: RecordedCall[] = [];
            const reporter = new QaapSelfRepairReporter();
            const fetchImpl: QaapSelfRepairFetch = async (url, init) => {
                const call: RecordedCall = { method: init.method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
                calls.push(call);
                const answer = answers(call);
                return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body };
            };
            Object.assign(reporter, { fetchImpl });
            return { reporter, calls };
        }

        it('is off until a repository and credentials are configured', () => {
            const reporter = new QaapSelfRepairReporter();
            expect(reporter.isConfigured()).to.equal(false);
            process.env.QAAP_SELF_REPAIR_REPO = 'juancristobalgd1/qaap';
            expect(reporter.isConfigured()).to.equal(false);
            process.env.QAAP_SELF_REPAIR_GITHUB_TOKEN = 'token';
            expect(reporter.isConfigured()).to.equal(true);
        });

        it('opens one labelled issue per failure, throttles repeats and notes them later as a comment', async () => {
            process.env.QAAP_SELF_REPAIR_REPO = 'juancristobalgd1/qaap';
            process.env.QAAP_SELF_REPAIR_GITHUB_TOKEN = 'secret-token';
            const { reporter, calls } = reporterWith(call => call.method === 'GET'
                ? { status: 200, body: [] }
                : call.url.endsWith('/issues') ? { status: 201, body: { number: 42 } } : { status: 201, body: {} });

            await reporter.file([report('no-preview-target', 1_000)], 1_000);
            await reporter.file([report('no-preview-target', 2_000), report('no-preview-target', 3_000)], 3_000);
            await reporter.file([report('no-preview-target', 9_000)], 1_000 + QAAP_SELF_REPAIR_WRITE_WINDOW_MS + 1);

            expect(calls.map(call => `${call.method} ${call.url.replace('https://api.github.com', '')}`)).to.deep.equal([
                'GET /repos/juancristobalgd1/qaap/issues?state=open&labels=qaap-repair&per_page=100&page=1',
                'POST /repos/juancristobalgd1/qaap/issues',
                'POST /repos/juancristobalgd1/qaap/issues/42/comments',
            ]);
            expect(calls[1].headers.Authorization).to.equal('Bearer secret-token');
            expect(calls[1].body?.labels).to.deep.equal(['qaap-repair']);
            expect(String(calls[1].body?.title)).to.equal('Qaap repair: No runnable preview target was found for the project');
            expect(String(calls[2].body?.body)).to.contain('3 more times');
        });

        it('reuses an open issue found by its marker after a restart', async () => {
            process.env.QAAP_SELF_REPAIR_REPO = 'juancristobalgd1/qaap';
            process.env.QAAP_SELF_REPAIR_GITHUB_TOKEN = 'secret-token';
            const failure = report('capture-failed');
            const marker = qaapSelfRepairMarker(qaapSelfRepairFingerprint(failure));
            const { reporter, calls } = reporterWith(call => call.method === 'GET'
                ? { status: 200, body: [{ number: 7, body: `${marker}\\nold` }, { number: 8, body: marker, pull_request: {} }] }
                : { status: 201, body: {} });
            await reporter.file([failure]);
            expect(calls.map(call => call.method + ' ' + call.url.split('/repos/juancristobalgd1/qaap')[1])).to.deep.equal([
                'GET /issues?state=open&labels=qaap-repair&per_page=100&page=1',
                'POST /issues/7/comments',
            ]);
        });

        it('reads every page of open repair issues before deciding to open a new one', async () => {
            process.env.QAAP_SELF_REPAIR_REPO = 'juancristobalgd1/qaap';
            process.env.QAAP_SELF_REPAIR_GITHUB_TOKEN = 'secret-token';
            const failure = report('video-not-stored');
            const marker = qaapSelfRepairMarker(qaapSelfRepairFingerprint(failure));
            const filler = Array.from({ length: 100 }, (_, index) => ({ number: 1000 + index, body: 'unrelated' }));
            const { reporter, calls } = reporterWith(call => {
                if (call.method !== 'GET') {
                    return { status: 201, body: {} };
                }
                return call.url.endsWith('page=1') ? { status: 200, body: filler } : { status: 200, body: [{ number: 55, body: marker }] };
            });
            await reporter.file([failure]);
            expect(calls.map(call => call.method + ' ' + call.url.split('/repos/juancristobalgd1/qaap')[1])).to.deep.equal([
                'GET /issues?state=open&labels=qaap-repair&per_page=100&page=1',
                'GET /issues?state=open&labels=qaap-repair&per_page=100&page=2',
                'POST /issues/55/comments',
            ]);
        });

        it('authenticates as the GitHub App: signed JWT, installation lookup, cached installation token', async () => {
            const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
            process.env.QAAP_SELF_REPAIR_REPO = 'juancristobalgd1/qaap';
            process.env.QAAP_SELF_REPAIR_GITHUB_APP_ID = '123456';
            process.env.QAAP_SELF_REPAIR_GITHUB_APP_PRIVATE_KEY = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString().replace(/\n/g, '\\n');
            const { reporter, calls } = reporterWith(call => {
                if (call.url.endsWith('/installation')) {
                    return { status: 200, body: { id: 99 } };
                }
                if (call.url.endsWith('/access_tokens')) {
                    return { status: 201, body: { token: 'installation-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() } };
                }
                return call.method === 'GET' ? { status: 200, body: [] } : { status: 201, body: { number: 1 } };
            });
            await reporter.file([report('capture-failed')]);
            await reporter.file([report('capture-incomplete')]);
            const paths = calls.map(call => `${call.method} ${call.url.replace('https://api.github.com', '')}`);
            expect(paths.filter(entry => entry.includes('access_tokens'))).to.have.length(1);
            expect(paths[0]).to.equal('GET /repos/juancristobalgd1/qaap/installation');
            const jwt = calls[0].headers.Authorization.replace('Bearer ', '');
            const [header, payload, signature] = jwt.split('.');
            expect(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(publicKey, Buffer.from(signature, 'base64url'))).to.equal(true);
            expect(JSON.parse(Buffer.from(payload, 'base64url').toString()).iss).to.equal('123456');
            expect(calls.filter(call => call.url.includes('/issues')).every(call => call.headers.Authorization === 'Bearer installation-token')).to.equal(true);
        });

        it('never throws when GitHub refuses', async () => {
            process.env.QAAP_SELF_REPAIR_REPO = 'juancristobalgd1/qaap';
            process.env.QAAP_SELF_REPAIR_GITHUB_TOKEN = 'secret-token';
            const { reporter } = reporterWith(() => ({ status: 403, body: { message: 'forbidden' } }));
            const warn = console.warn;
            console.warn = () => undefined;
            try {
                await reporter.file([report('other')]);
            } finally {
                console.warn = warn;
            }
        });
    });
});
