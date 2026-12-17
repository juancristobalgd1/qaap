// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isQaapAgentPreviewToolCall,
    isQaapAgentPreviewToolsEnabled,
    isQaapPreviewServiceEnabled,
    parseQaapPreviewFlowRequest,
    parseQaapPreviewInteractRequest,
    parseQaapPreviewLogsRequest,
    parseQaapPreviewNavigateRequest,
    parseQaapPreviewSnapshotRequest,
    parseQaapPreviewStartRequest,
    parseQaapPreviewStatusRequest,
    parseQaapPreviewStopRequest,
    qaapAgentPreviewMcpOperation,
    QAAP_PREVIEW_CONTROLS_MAX_BYTES,
    QAAP_PREVIEW_CONTROLS_MAX_ITEMS,
    summarizeQaapPreviewControls,
} from './qaap-agent-preview-protocol';

const SERVER = 'qaaq_0123456789abcdef';

describe('qaap-agent-preview-protocol', () => {
    describe('switches', () => {
        it('keeps both off by default; the agent tools imply the service', () => {
            expect(isQaapAgentPreviewToolsEnabled({})).to.equal(false);
            expect(isQaapPreviewServiceEnabled({})).to.equal(false);
            expect(isQaapPreviewServiceEnabled({ QAAP_PREVIEW_SERVICE: 'on' })).to.equal(true);
            expect(isQaapAgentPreviewToolsEnabled({ QAAP_AGENT_PREVIEW_TOOLS: '1' })).to.equal(true);
            expect(isQaapPreviewServiceEnabled({ QAAP_AGENT_PREVIEW_TOOLS: 'true' })).to.equal(true);
            expect(isQaapAgentPreviewToolsEnabled({ QAAP_AGENT_PREVIEW_TOOLS: '0' })).to.equal(false);
        });
    });

    describe('tool names', () => {
        it('matches the preview tools of exactly the task\'s server, in every harness spelling', () => {
            expect(qaapAgentPreviewMcpOperation(`mcp__${SERVER}__preview_start`, SERVER)).to.equal('start');
            expect(qaapAgentPreviewMcpOperation(`${SERVER}_preview_snapshot`, SERVER)).to.equal('snapshot');
            expect(isQaapAgentPreviewToolCall(`mcp__${SERVER}__preview_logs`, SERVER)).to.equal(true);
        });

        it('rejects other servers, delegation tools and lookalikes', () => {
            expect(isQaapAgentPreviewToolCall('mcp__qaaq_ffffffffffffffff__preview_start', SERVER)).to.equal(false);
            expect(isQaapAgentPreviewToolCall(`mcp__${SERVER}__qaaq_delegate`, SERVER)).to.equal(false);
            expect(isQaapAgentPreviewToolCall('mcp__qaaq__preview_start', 'qaaq')).to.equal(false);
            expect(isQaapAgentPreviewToolCall(`mcp__${SERVER}__preview_start`, undefined)).to.equal(false);
            expect(isQaapAgentPreviewToolCall(`mcp__${SERVER}__preview_startx`, SERVER)).to.equal(false);
        });
    });

    describe('parseQaapPreviewStartRequest', () => {
        it('accepts an empty body and a full valid one', () => {
            expect(parseQaapPreviewStartRequest(undefined)).to.deep.equal({ ok: true, value: {} });
            const parsed = parseQaapPreviewStartRequest({
                cwd: 'apps/web', argv: ['node', 'server.js', '--port', '{{PORT}}'], port: 5173,
                readyPath: '/health', timeoutSec: 120, env: { VITE_API_URL: 'http://x' }, restart: true,
            });
            expect(parsed.ok).to.equal(true);
        });

        it('rejects shell strings, script+argv, bad ports and unknown fields', () => {
            expect(parseQaapPreviewStartRequest({ argv: ['npm run dev'] }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ argv: [] }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ argv: ['node', 'a\nb'] }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ script: 'dev', argv: ['node'] }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ script: 'dev && rm -rf /' }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ port: 80 }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ timeoutSec: 1000 }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ readyPath: 'health' }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ readyPath: '//evil.example' }).ok).to.equal(false);
            expect(parseQaapPreviewStartRequest({ command: 'npm run dev' }).ok).to.equal(false);
        });

        it('refuses env that is Qaap\'s, changes what runs, or looks like a secret', () => {
            for (const key of ['QAAP_TASK_TOKEN', 'PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'PORT', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'DB_PASSWORD']) {
                expect(parseQaapPreviewStartRequest({ env: { [key]: 'x' } }).ok, key).to.equal(false);
            }
            expect(parseQaapPreviewStartRequest({ env: { NODE_ENV: 'development', API_URL: 'http://x' } }).ok).to.equal(true);
        });
    });

    describe('other requests', () => {
        it('bounds status waits, log reads and snapshots', () => {
            expect(parseQaapPreviewStatusRequest({ waitSec: 30 })).to.deep.equal({ ok: true, value: { waitSec: 30 } });
            expect(parseQaapPreviewStatusRequest({ waitSec: 999 }).ok).to.equal(false);
            expect(parseQaapPreviewLogsRequest({ lines: 50, stream: 'stderr', grep: 'error' }).ok).to.equal(true);
            expect(parseQaapPreviewLogsRequest({ lines: 5000 }).ok).to.equal(false);
            expect(parseQaapPreviewLogsRequest({ stream: 'both' }).ok).to.equal(false);
            expect(parseQaapPreviewStopRequest({}).ok).to.equal(true);
            expect(parseQaapPreviewStopRequest({ force: true }).ok).to.equal(false);
            expect(parseQaapPreviewSnapshotRequest({ path: '/todos', screenshot: true, viewport: 'mobile', waitMs: 1000 }).ok).to.equal(true);
            expect(parseQaapPreviewSnapshotRequest({ path: 'https://evil.example/' }).ok).to.equal(false);
            expect(parseQaapPreviewSnapshotRequest({ viewport: 'tablet' }).ok).to.equal(false);
        });
    });

    describe('exact viewport size', () => {
        it('accepts width and height together on every browser tool that takes a viewport', () => {
            expect(parseQaapPreviewSnapshotRequest({ width: 516, height: 601 }))
                .to.deep.equal({ ok: true, value: { width: 516, height: 601 } });
            expect(parseQaapPreviewNavigateRequest({ path: '/', viewport: 'mobile', width: 400, height: 700 }))
                .to.deep.equal({ ok: true, value: { path: '/', viewport: 'mobile', width: 400, height: 700 } });
            expect(parseQaapPreviewInteractRequest({ action: 'scroll', deltaY: 100, width: 516, height: 601 }))
                .to.deep.equal({ ok: true, value: { action: 'scroll', deltaY: 100, width: 516, height: 601 } });
            const flow = parseQaapPreviewFlowRequest({ steps: [{ op: 'goto', path: '/' }], width: 3840, height: 2160 });
            expect(flow.ok && flow.value.width).to.equal(3840);
            expect(flow.ok && flow.value.height).to.equal(2160);
        });

        it('keeps the request unchanged without width and height', () => {
            expect(parseQaapPreviewSnapshotRequest({ viewport: 'mobile' })).to.deep.equal({ ok: true, value: { viewport: 'mobile' } });
        });

        it('rejects sizes out of range, non-integers and a lone width or height', () => {
            expect(parseQaapPreviewSnapshotRequest({ width: 239, height: 600 }).ok).to.equal(false);
            expect(parseQaapPreviewSnapshotRequest({ width: 3841, height: 600 }).ok).to.equal(false);
            expect(parseQaapPreviewSnapshotRequest({ width: 800, height: 2161 }).ok).to.equal(false);
            expect(parseQaapPreviewSnapshotRequest({ width: 516.5, height: 601 }).ok).to.equal(false);
            expect(parseQaapPreviewSnapshotRequest({ width: '516', height: 601 }).ok).to.equal(false);
            const lone = parseQaapPreviewNavigateRequest({ width: 516 });
            expect(lone.ok).to.equal(false);
            expect(!lone.ok && lone.error).to.contain('together');
        });
    });
});

describe('summarizeQaapPreviewControls', () => {
    it('formats role and visible name, preferring placeholders for text boxes', () => {
        const { controls, truncated } = summarizeQaapPreviewControls([
            { tag: 'input', type: 'text', placeholder: 'Nueva tarea...', text: 'typed value', selector: 'input[placeholder="Nueva tarea..."]' },
            { tag: 'button', text: 'Añadir', selector: 'button:has-text("Añadir")' },
            { tag: 'input', type: 'checkbox', selector: '#done-1' },
            { tag: 'a', text: 'Ayuda', selector: 'a:has-text("Ayuda")' },
            { tag: 'div', role: 'tab', text: 'Todas', selector: '#tab-all' },
        ]);
        expect(controls).to.deep.equal(['textbox "Nueva tarea..."', 'button "Añadir"', 'checkbox #done-1', 'link "Ayuda"', 'tab "Todas"']);
        expect(truncated).to.equal(false);
    });

    it('never lists a password field\'s value', () => {
        const { controls } = summarizeQaapPreviewControls([
            { tag: 'input', type: 'password', text: 'hunter2', selector: 'input[name="pw"]' },
            { tag: 'input', type: 'Password', placeholder: 'Contraseña', text: 'hunter2', selector: '#pw2' },
        ]);
        expect(controls).to.deep.equal(['password input[name="pw"]', 'password "Contraseña"']);
        expect(controls.join('\n')).to.not.include('hunter2');
    });

    it('caps the list at 40 items and 2 KB', () => {
        const many = Array.from({ length: 60 }, (_, i) => ({ tag: 'button', text: `B${i}`, selector: `#b${i}` }));
        const byCount = summarizeQaapPreviewControls(many);
        expect(byCount.controls).to.have.length(QAAP_PREVIEW_CONTROLS_MAX_ITEMS);
        expect(byCount.truncated).to.equal(true);
        const long = Array.from({ length: 40 }, (_, i) => ({ tag: 'button', text: `${i} ${'x'.repeat(200)}`, selector: `#l${i}` }));
        const byBytes = summarizeQaapPreviewControls(long);
        expect(new TextEncoder().encode(byBytes.controls.join('\n')).length).to.be.at.most(QAAP_PREVIEW_CONTROLS_MAX_BYTES);
        expect(byBytes.truncated).to.equal(true);
        expect(byBytes.controls[0].length).to.be.below(80);
    });

    it('returns an empty list for no elements', () => {
        expect(summarizeQaapPreviewControls(undefined)).to.deep.equal({ controls: [], truncated: false });
    });
});

describe('preview_flow check / uncheck steps', () => {
    it('accepts check and uncheck with a target, selector or text, and requires one', () => {
        const parsed = parseQaapPreviewFlowRequest({ steps: [{ op: 'check', target: 'Comprar leche' }, { op: 'uncheck', selector: '#done' }, { op: 'check', text: 'Terms' }] });
        expect(parsed.ok).to.equal(true);
        const missing = parseQaapPreviewFlowRequest({ steps: [{ op: 'check' }] });
        expect(missing.ok).to.equal(false);
        expect(missing.ok ? '' : missing.error).to.contain('(check) requires target');
    });

    it('marks checkbox state in the compact controls', () => {
        const { controls } = summarizeQaapPreviewControls([
            { tag: 'input', type: 'checkbox', text: 'Comprar leche', checked: true, selector: 'li > input' },
            { tag: 'input', type: 'checkbox', text: 'Probar QaaqDive', checked: false, selector: 'li:nth-of-type(2) > input' },
        ]);
        expect(controls).to.deep.equal(['checkbox "Comprar leche" [checked]', 'checkbox "Probar QaaqDive" [unchecked]']);
    });
});
