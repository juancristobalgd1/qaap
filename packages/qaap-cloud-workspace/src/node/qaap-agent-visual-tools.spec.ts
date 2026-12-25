// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * `html_render` (toolset `visual`): the shim's listing and local validation, the drift guard against the protocol, the
 * tool gate auto-allow, the plan's hot list, the Antigravity allowlist, the guidance block and the token scope.
 */

import { expect } from 'chai';
import * as visualProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-visual-protocol';
import { buildQaapAgentMcpGuidance, qaapAgyAllowedToolNames, QAAP_AGENT_VISUAL_GUIDANCE } from './qaap-agent-delegation-launch';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from './qaap-tool-gate-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { resolveQaapAgentHotToolsets } from '../common/qaap-agent-tool-plan';
import { importQaapDelegateShim } from './test/qaap-delegate-mcp-client';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SERVER = 'qaaq_0123456789abcdef';

async function shimServer(toolsets: string): Promise<{ request: (method: string, params?: unknown) => Promise<any> }> {
    const shim: any = await importQaapDelegateShim();
    const srv = shim.createQaapDelegateServer({
        env: { QAAP_AGENT_MCP_TOOLSETS: toolsets },
        fetchImpl: async () => { throw new Error('the visual tool makes no backend call'); },
        write: () => undefined,
        log: () => undefined,
    });
    let id = 0;
    return { request: async (method, params) => srv.handleMessage({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }) };
}

describe('html_render (agent visual tools)', () => {

    describe('shim', () => {
        it('lists html_render only when the visual toolset is granted, with a strict schema', async () => {
            const granted = await shimServer('visual');
            const listed = (await granted.request('tools/list')).result.tools;
            expect(listed.map((tool: { name: string }) => tool.name)).to.deep.equal(['html_render']);
            const schema = listed[0].inputSchema;
            expect(schema.required).to.deep.equal(['html']);
            expect(schema.additionalProperties).to.equal(false);
            expect(Object.keys(schema.properties).sort()).to.deep.equal(['height', 'html', 'title']);

            const notGranted = await shimServer('delegate');
            const others = (await notGranted.request('tools/list')).result.tools;
            expect(others.map((tool: { name: string }) => tool.name)).to.not.include('html_render');
        });

        it('confirms a valid render in one short line, without echoing the HTML', async () => {
            const s = await shimServer('visual');
            const reply = await s.request('tools/call', { name: 'html_render', arguments: { html: '<svg></svg>'.repeat(2000), title: 'Sales' } });
            expect(reply.result.isError).to.equal(undefined);
            expect(reply.result.content[0].text).to.match(/^Rendered "Sales" in the chat \(\d+ KiB\)\.$/);
            expect(reply.result.content[0].text).to.not.include('<svg');
        });

        it('returns a tool error for an empty html, a too-large html and a bad title', async () => {
            const s = await shimServer('visual');
            const empty = await s.request('tools/call', { name: 'html_render', arguments: { html: '' } });
            expect(empty.result.isError).to.equal(true);
            const huge = await s.request('tools/call', { name: 'html_render', arguments: { html: 'a'.repeat(256 * 1024 + 1) } });
            expect(huge.result.isError).to.equal(true);
            expect(huge.result.content[0].text).to.include('256 KiB');
            const longTitle = await s.request('tools/call', { name: 'html_render', arguments: { html: 'x', title: 'a'.repeat(81) } });
            expect(longTitle.result.isError).to.equal(true);
        });

        it('refuses html_render when the visual toolset is not granted', async () => {
            const s = await shimServer('delegate');
            const reply = await s.request('tools/call', { name: 'html_render', arguments: { html: '<p>x</p>' } });
            expect(reply.error?.code).to.equal(-32602);
        });

        it('duplicated visual constants equal the visual protocol', async () => {
            const shim: any = await importQaapDelegateShim();
            expect(shim.VISUAL_TOOL_NAME).to.equal(visualProtocol.QAAP_AGENT_VISUAL_TOOL_NAME);
            expect(shim.VISUAL_MAX_HTML_BYTES).to.equal(visualProtocol.QAAP_AGENT_VISUAL_MAX_HTML_BYTES);
            expect(shim.VISUAL_MAX_TITLE_LENGTH).to.equal(visualProtocol.QAAP_AGENT_VISUAL_MAX_TITLE_LENGTH);
            expect(shim.VISUAL_MIN_HEIGHT).to.equal(visualProtocol.QAAP_AGENT_VISUAL_MIN_HEIGHT);
            expect(shim.VISUAL_MAX_HEIGHT).to.equal(visualProtocol.QAAP_AGENT_VISUAL_MAX_HEIGHT);
            expect(shim.readToolsets({ QAAP_AGENT_MCP_TOOLSETS: 'visual' }).has(visualProtocol.QAAP_AGENT_VISUAL_TOOLSET)).to.equal(true);
        });

        it('validates the same inputs as the protocol', async () => {
            const shim: any = await importQaapDelegateShim();
            expect(shim.validateVisualRender({ html: '<p>x</p>' })).to.deep.equal({ text: 'Rendered "Visual" in the chat (1 KiB).' });
            expect(shim.validateVisualRender({ html: '' }).error).to.be.a('string');
            expect(shim.validateVisualRender({ html: 'x', height: 1201 }).error).to.be.a('string');
            expect(visualProtocol.parseQaapAgentVisualRenderInput({ html: 'x', height: 1201 }).ok).to.equal(false);
        });
    });

    describe('tool gate and plan', () => {
        const gate = new QaapToolGateService();
        const env = (extra: Partial<QaapToolGateEvaluationEnv> = {}): QaapToolGateEvaluationEnv => ({
            taskId: 't', owner: 'alice', workspace: '/w', autoApprove: false, readOnlyWorkspace: false, askTtlSec: 0,
            delegationServer: SERVER, ask: async () => 'reject', ...extra,
        } as unknown as QaapToolGateEvaluationEnv);
        const call = (rawToolName: string): Parameters<QaapToolGateService['evaluate']>[0] =>
            ({ agentId: 'pi', toolKind: 'mcp', rawToolName, input: { html: '<p>x</p>' }, cwd: '/w' }) as Parameters<QaapToolGateService['evaluate']>[0];

        it('allows the task\'s own html_render without a card, in read-only and strict read-only turns too', async () => {
            for (const name of [`mcp__${SERVER}__html_render`, `${SERVER}_html_render`, `${SERVER}/html_render`]) {
                expect((await gate.evaluate(call(name), env())).kind, name).to.equal('allow');
                expect((await gate.evaluate(call(name), env({ readOnlyWorkspace: true, strictReadOnly: true } as Partial<QaapToolGateEvaluationEnv>))).kind, name).to.equal('allow');
            }
        });

        it('denies html_render of another server', async () => {
            expect((await gate.evaluate(call('mcp__qaaq_ffffffffffffffff__html_render'), env())).kind).to.equal('deny');
        });

        it('keeps the visual toolset listed in full on demand (never cold)', () => {
            const plan = { hot: [] as const, access: 'catalog' as const };
            expect(resolveQaapAgentHotToolsets(['delegate', 'visual'], plan)).to.deep.equal(['visual']);
        });

        it('adds html_render to the Antigravity allowlist only for a turn that has the visual toolset', () => {
            expect(qaapAgyAllowedToolNames(['visual'])).to.include('html_render');
            expect(qaapAgyAllowedToolNames(['preview-server'])).to.not.include('html_render');
        });
    });

    describe('guidance and token scope', () => {
        it('adds the visual guidance only when the toolset is granted', () => {
            expect(buildQaapAgentMcpGuidance(['visual'])).to.include('html_render').and.to.include('cdn.jsdelivr.net');
            expect(buildQaapAgentMcpGuidance(['delegate'])).to.not.include('html_render');
            expect(QAAP_AGENT_VISUAL_GUIDANCE).to.include('prefers-color-scheme');
        });

        it('issues the visual scope through the MCP token only', () => {
            const tokens = new QaapToolGateTokenService();
            const issued = tokens.issueAgentMcp('task-v', 'alice', '/w', ['visual'])!;
            expect(tokens.authorize(issued.token, 'visual').ok).to.equal(true);
            expect(tokens.authorize(tokens.issue('task-g', 'alice', '/w'), 'visual').ok).to.equal(false);
        });
    });
});
