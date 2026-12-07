// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { createVerify, generateKeyPairSync } from 'crypto';
import { QaapSelfRepairOutbox, QAAP_SELF_REPAIR_OUTBOX_CAPACITY } from './qaap-self-repair-outbox';
import {
    parseQaapSelfRepairReport,
    qaapSelfRepairFingerprint,
    qaapSelfRepairIssueBody,
    qaapSelfRepairMarker,
    sanitizeQaapSelfRepairText,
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

function report(summary: string, at = 1_000): QaapSelfRepairReport {
    return { kind: 'visual-capture', summary, occurredAt: at, harness: 'claude', build: 'abc1234' };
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
        it('anonymises paths, URLs, e-mails, tokens and preview ids', () => {
            const text = sanitizeQaapSelfRepairText(
                'Failed at /Users/alice/.qaap/workspaces/users/alice/o/r/src/app.ts via https://qaaq.dev/qaap-preview/u-alice-w-x-y-1234567/ '
                + 'for alice@example.com with ghp_abcdefghijklmnopqrstuvwxyz123456 on u-juancris-w-workspac-p\n  next line',
            );
            expect(text).to.equal('Failed at <path> via <url> for <email> with <redacted> on <preview> next line');
        });

        it('fingerprints the same failure alike whatever its numbers or quoted values', () => {
            const a = qaapSelfRepairFingerprint(report('The dev server did not become ready on port 5173 after 30 s'));
            const b = qaapSelfRepairFingerprint(report('The dev server did not become ready on port 4321 after 45 s'));
            const c = qaapSelfRepairFingerprint(report('No runnable preview target was found.'));
            expect(a).to.equal(b);
            expect(a).to.not.equal(c);
            expect(a).to.match(/^[a-f0-9]{16}$/);
        });

        it('puts the fingerprint marker in the issue body and no user data', () => {
            const body = qaapSelfRepairIssueBody(report('Automatic capture failed'), 'abcdef0123456789');
            expect(body.startsWith(qaapSelfRepairMarker('abcdef0123456789'))).to.equal(true);
            expect(body).to.contain('Automatic capture failed');
            expect(body).to.contain('claude');
        });

        it('accepts only the documented shape from a tenant, sanitised again', () => {
            expect(parseQaapSelfRepairReport({ kind: 'visual-capture', summary: 'at /home/bob/x', occurredAt: 5, harness: 'codex', build: 'x'.repeat(80) }))
                .to.deep.equal({ kind: 'visual-capture', summary: 'at <path>', occurredAt: 5, harness: 'codex', build: undefined });
            expect(parseQaapSelfRepairReport({ kind: 'other', summary: 'x', occurredAt: 5 })).to.equal(undefined);
            expect(parseQaapSelfRepairReport({ kind: 'visual-capture', summary: 'x' })).to.equal(undefined);
            expect(parseQaapSelfRepairReport('nope')).to.equal(undefined);
        });
    });

    describe('outbox', () => {
        it('queues sanitised reports with the build, caps them and empties on drain', () => {
            process.env.QAAP_BUILD_SHA = 'deadbee';
            const outbox = new QaapSelfRepairOutbox();
            for (let index = 0; index < QAAP_SELF_REPAIR_OUTBOX_CAPACITY + 5; index++) {
                outbox.enqueue({ kind: 'visual-capture', summary: `failure ${index} in /tmp/x`, harness: 'pi' }, 10);
            }
            const drained = outbox.drain(20);
            expect(drained).to.have.length(QAAP_SELF_REPAIR_OUTBOX_CAPACITY);
            expect(drained[0]).to.deep.equal({ kind: 'visual-capture', summary: 'failure 5 in <path>', occurredAt: 10, harness: 'pi', build: 'deadbee' });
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

            await reporter.file([report('No runnable preview target was found.', 1_000)], 1_000);
            await reporter.file([report('No runnable preview target was found.', 2_000), report('No runnable preview target was found.', 3_000)], 3_000);
            await reporter.file([report('No runnable preview target was found.', 9_000)], 1_000 + QAAP_SELF_REPAIR_WRITE_WINDOW_MS + 1);

            expect(calls.map(call => `${call.method} ${call.url.replace('https://api.github.com', '')}`)).to.deep.equal([
                'GET /repos/juancristobalgd1/qaap/issues?state=open&labels=qaap-repair&per_page=100',
                'POST /repos/juancristobalgd1/qaap/issues',
                'POST /repos/juancristobalgd1/qaap/issues/42/comments',
            ]);
            expect(calls[1].headers.Authorization).to.equal('Bearer secret-token');
            expect(calls[1].body?.labels).to.deep.equal(['qaap-repair']);
            expect(String(calls[1].body?.title)).to.contain('Qaap repair: Visual verification could not capture the preview');
            expect(String(calls[2].body?.body)).to.contain('3 more times');
        });

        it('reuses an open issue found by its marker after a restart', async () => {
            process.env.QAAP_SELF_REPAIR_REPO = 'juancristobalgd1/qaap';
            process.env.QAAP_SELF_REPAIR_GITHUB_TOKEN = 'secret-token';
            const failure = report('Automatic capture failed: canvas empty');
            const marker = qaapSelfRepairMarker(qaapSelfRepairFingerprint(failure));
            const { reporter, calls } = reporterWith(call => call.method === 'GET'
                ? { status: 200, body: [{ number: 7, body: `${marker}\\nold` }, { number: 8, body: marker, pull_request: {} }] }
                : { status: 201, body: {} });
            await reporter.file([failure]);
            expect(calls.map(call => call.method + ' ' + call.url.split('/repos/juancristobalgd1/qaap')[1])).to.deep.equal([
                'GET /issues?state=open&labels=qaap-repair&per_page=100',
                'POST /issues/7/comments',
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
            await reporter.file([report('first failure')]);
            await reporter.file([report('another, different failure')]);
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
                await reporter.file([report('x')]);
            } finally {
                console.warn = warn;
            }
        });
    });
});
