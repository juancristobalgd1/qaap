// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES, QAAP_REMOTE_LIVE_TEXT_OUT_BYTES, QAAP_REMOTE_LIVE_TOOL_OUT_BYTES } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { QaapAgentMessage } from '../common/qaap-agent-conversation';
import {
    qaapRemoteLiveDocumentOf,
    qaapRemoteLiveRevision,
    redactQaapRemoteLiveText,
    toQaapRemoteLiveMessage,
} from './qaap-remote-live-message';

const GITHUB_TOKEN = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';

function message(overrides: Partial<Record<string, unknown>> = {}): QaapAgentMessage {
    return { id: 'm1', role: 'agent', content: 'hello', createdAt: 1, ...overrides } as unknown as QaapAgentMessage;
}

describe('qaap-remote-live-message', () => {

    describe('field list', () => {
        it('sends only the fields of the live list: the context preamble, task id and attachments never leave the computer', () => {
            const document = toQaapRemoteLiveMessage(message({
                contextPreamble: 'secret background', taskId: 'task-1', attachments: [{ id: 'a' }], clientMessageId: 'remote-1', turnAgentId: 'claude',
                executionLocation: 'local',
            }));
            expect(Object.keys(document).sort()).to.deep.equal(['clientMessageId', 'content', 'createdAt', 'executionLocation', 'id', 'role', 'turnAgentId'].sort());
            expect(JSON.stringify(document)).to.not.include('secret background');
        });
    });

    describe('redaction', () => {
        it('redacts a GitHub token and a complete private key', () => {
            const text = `token ${GITHUB_TOKEN}\n-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----\nafter`;
            const redacted = redactQaapRemoteLiveText(text);
            expect(redacted).to.not.include(GITHUB_TOKEN);
            expect(redacted).to.not.include('MIIEabc');
            expect(redacted).to.include('after');
        });

        it('redacts a private key whose END line is missing, to the end of the text', () => {
            const redacted = redactQaapRemoteLiveText('before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nlast');
            expect(redacted).to.include('before');
            expect(redacted).to.not.include('b3BlbnNzaC1rZXk');
            expect(redacted).to.not.include('last');
        });

        it('redacts the values of NAME=value lines whose name looks secret, and keeps ordinary settings', () => {
            const text = [
                'PORT=3000',
                'NODE_ENV=production',
                'STRIPE_PUBLISHABLE=pk_live_1',
                'OPENAI_BASE=https://example.test',
                'export DB_PASSWORD=hunter2',
                'API_KEY="abc def"',
                'DATABASE_TOKEN=xyz',
            ].join('\n');
            const redacted = redactQaapRemoteLiveText(text);
            expect(redacted).to.include('PORT=3000');
            expect(redacted).to.include('NODE_ENV=production');
            expect(redacted).to.include('STRIPE_PUBLISHABLE=[REDACTED]');
            expect(redacted).to.include('export DB_PASSWORD=[REDACTED]');
            expect(redacted).to.include('API_KEY=[REDACTED]');
            expect(redacted).to.include('DATABASE_TOKEN=[REDACTED]');
            expect(redacted).to.not.include('hunter2');
            expect(redacted).to.not.include('abc def');
        });

        it('redacts an environment file as tools print it: line numbers, search results, diffs and JSON arguments', () => {
            const printed = '     1\tAPI_KEY=hunter2\n     2\u2192DB_PASSWORD=hunter2\n.env:3:STRIPE_KEY=hunter2\n.env:AWS_ID=hunter2\n+GH_TOKEN=hunter2\n     4\tPORT=3000';
            const redacted = redactQaapRemoteLiveText(printed);
            expect(redacted).to.not.include('hunter2');
            expect(redacted).to.include('PORT=3000');
            const args = JSON.stringify({ file_path: '/w/.env', content: 'STRIPE_ID=hunter2\nPORT=3000\nDB_PASSWORD="hunter2 x"\nexport GH_TOKEN=hunter2' });
            const cleaned = redactQaapRemoteLiveText(args);
            expect(cleaned).to.not.include('hunter2');
            expect(JSON.parse(cleaned).content).to.include('PORT=3000');
        });

        it('stays fast on long lines of white space', () => {
            const started = Date.now();
            redactQaapRemoteLiveText(' '.repeat(128 * 1024));
            redactQaapRemoteLiveText('"'.repeat(1024) + ' '.repeat(64 * 1024));
            expect(Date.now() - started).to.be.lessThan(1_000);
        });

        it('leaves ordinary code alone: lower-case assignments and comparisons are not environment lines', () => {
            const code = 'const token = getToken();\ntoken=loadToken();\nif (KEY === 1) { run(); }\nlet keyCount = 3;\nKEYBOARD_LAYOUT=us';
            expect(redactQaapRemoteLiveText(code)).to.equal(code);
        });

        it('applies the redaction to every string of a tool event, but not to identifiers', () => {
            const document = toQaapRemoteLiveMessage(message({
                traceEvents: [{ type: 'tool_call', id: 'tool-1', name: 'shell', args: `{"cmd":"echo ${GITHUB_TOKEN}"}`, status: 'completed', result: 'ok' }],
            }));
            const [event] = document.traceEvents as Array<Record<string, unknown>>;
            expect(event.id).to.equal('tool-1');
            expect(String(event.args)).to.not.include(GITHUB_TOKEN);
            expect(event.result).to.equal('ok');
        });
    });

    describe('trimming', () => {
        it('trims a long message text: the first 128 KB are read and the result is at most 64 KB plus the cut mark', () => {
            const document = toQaapRemoteLiveMessage(message({ content: 'a'.repeat(300 * 1024) }));
            const content = document.content;
            expect(Buffer.byteLength(content, 'utf8')).to.be.lessThan(QAAP_REMOTE_LIVE_TEXT_OUT_BYTES + 200);
            expect(content).to.match(/cut; the full text is on your computer\]$/);
        });

        it('trims a long tool result to 8 KB', () => {
            const document = toQaapRemoteLiveMessage(message({
                traceEvents: [{ type: 'tool_call', id: 't', name: 'x', args: '{}', status: 'completed', result: 'r'.repeat(40 * 1024) }],
            }));
            const [event] = document.traceEvents as Array<{ result: string }>;
            expect(Buffer.byteLength(event.result, 'utf8')).to.be.lessThan(QAAP_REMOTE_LIVE_TOOL_OUT_BYTES + 200);
            expect(event.result).to.include('cut; the full text is on your computer');
        });

        it('does not cut a short text and adds no mark', () => {
            expect(toQaapRemoteLiveMessage(message({ content: 'short' })).content).to.equal('short');
        });

        it('keeps a message under 256 KB by emptying the results of its oldest tools first', () => {
            const tools = Array.from({ length: 40 }, (_, index) => ({
                type: 'tool_call', id: `t${index}`, name: 'read', args: 'a'.repeat(100), status: 'completed', result: `${index}:` + 'r'.repeat(8 * 1024),
            }));
            const document = toQaapRemoteLiveMessage(message({ traceEvents: tools }));
            expect(Buffer.byteLength(JSON.stringify(document), 'utf8')).to.be.at.most(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES);
            const events = document.traceEvents as Array<{ id: string; result: string }>;
            expect(events[0].result).to.equal('');
            expect(events[events.length - 1].result).to.include('39:');
        });

        it('drops the oldest trace events before segments and leaves the input unchanged', () => {
            const traceEvents = Array.from({ length: 1_200 }, (_, index) => ({ type: 'observation', id: `e${index}`, note: 'x'.repeat(300) }));
            const source = message({
                traceEvents,
                segments: [{ type: 'text', id: 'last-segment', content: 'keep' }],
            });
            const original = JSON.stringify(source);
            const document = toQaapRemoteLiveMessage(source);
            const events = document.traceEvents as Array<{ id: string }>;
            const firstKeptIndex = Number(events[0].id.slice(1));
            expect(firstKeptIndex).to.be.greaterThan(0);
            expect(events[events.length - 1].id).to.equal('e1199');
            expect((document.segments as Array<{ id: string }>)[0].id).to.equal('last-segment');
            expect(Buffer.byteLength(JSON.stringify(document), 'utf8')).to.be.at.most(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES);
            const oneMoreEvent = { ...document, traceEvents: [traceEvents[firstKeptIndex - 1], ...events] };
            expect(Buffer.byteLength(JSON.stringify(oneMoreEvent), 'utf8')).to.be.greaterThan(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES);
            expect(JSON.stringify(source)).to.equal(original);
        });

        it('preserves the exact byte limit before and after pruning, and returns oversized fixed fields when no events can make it fit', () => {
            const emptyEvent = message({ traceEvents: [{ type: 'observation', note: '' }] });
            const emptyBytes = Buffer.byteLength(JSON.stringify(toQaapRemoteLiveMessage(emptyEvent)), 'utf8');
            const exact = toQaapRemoteLiveMessage(message({ traceEvents: [{ type: 'observation', note: 'x'.repeat(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES - emptyBytes) }] }));
            expect(Buffer.byteLength(JSON.stringify(exact), 'utf8')).to.equal(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES);

            const retainedEvent = { type: 'checkpoint', id: 'kept', label: 'release 🔧 "candidate"\\n' + 'x'.repeat(10), commit: 'abc123', capturedAt: 1 };
            const retainedBytes = Buffer.byteLength(JSON.stringify(toQaapRemoteLiveMessage(message({ traceEvents: [retainedEvent] }))), 'utf8');
            retainedEvent.label += 'x'.repeat(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES - retainedBytes);
            const afterPrune = toQaapRemoteLiveMessage(message({
                traceEvents: [
                    { type: 'checkpoint', id: 'old', label: 'old event', commit: 'old123', capturedAt: 0 },
                    retainedEvent,
                ],
            }));
            expect((afterPrune.traceEvents as Array<{ id: string }>).map(event => event.id)).to.deep.equal(['kept']);
            expect(Buffer.byteLength(JSON.stringify(afterPrune), 'utf8')).to.equal(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES);

            const noFit = toQaapRemoteLiveMessage(message({
                turnAgentModel: 'm'.repeat(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES + 1),
                traceEvents: [{ type: 'observation', id: 'drop-me', note: 'x'.repeat(500) }],
                segments: [{ type: 'text', id: 'also-drop-me', content: 'y'.repeat(500) }],
            }));
            expect(noFit.traceEvents).to.deep.equal([]);
            expect(noFit.segments).to.deep.equal([]);
            expect(Buffer.byteLength(JSON.stringify(noFit), 'utf8')).to.be.greaterThan(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES);
        });

        it('moves from the last trace event to the exact Unicode and escaped segment suffix, including array commas', () => {
            const segments = Array.from({ length: 5 }, (_, index) => ({ type: 'text', content: `segment-${index} 🚀 "quoted"\\n\t${'z'.repeat(64 * 1024)}` }));
            const expected = segments.map(segment => (toQaapRemoteLiveMessage(message({ segments: [segment] })).segments as unknown[])[0]);
            const document = toQaapRemoteLiveMessage(message({
                traceEvents: [{ type: 'checkpoint', id: 'last-trace', label: '🧭 "checkpoint"\\n', commit: 'abc123', capturedAt: 1 }],
                segments,
            }));
            const kept = document.segments as unknown[];
            const dropped = expected.length - kept.length;
            expect(document.traceEvents).to.deep.equal([]);
            expect(dropped).to.be.greaterThan(0);
            expect(kept).to.deep.equal(expected.slice(dropped));
            expect(Buffer.byteLength(JSON.stringify(document), 'utf8')).to.be.at.most(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES);
            const oneMoreSegment = { ...document, segments: [expected[dropped - 1], ...kept] };
            expect(Buffer.byteLength(JSON.stringify(oneMoreSegment), 'utf8')).to.be.greaterThan(QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES);
        });
    });

    describe('revision', () => {
        it('is 8 hex digits, the same for the same message, and changes when the text changes', () => {
            const first = qaapRemoteLiveDocumentOf(message({ content: 'one' }));
            const again = qaapRemoteLiveDocumentOf(message({ content: 'one' }));
            const changed = qaapRemoteLiveDocumentOf(message({ content: 'two' }));
            expect(first.revision).to.match(/^[0-9a-f]{8}$/);
            expect(again.revision).to.equal(first.revision);
            expect(changed.revision).to.not.equal(first.revision);
            expect(qaapRemoteLiveRevision(first.document)).to.equal(first.revision);
        });

        it('caches the document of one message object, so an unchanged message is converted once', () => {
            const object = message({ content: 'cached' });
            expect(qaapRemoteLiveDocumentOf(object)).to.equal(qaapRemoteLiveDocumentOf(object));
        });
    });
});
