// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Context budget of what Qaap adds to every agent turn: the MCP tool schemas of each toolset (exact `tools/list`
 * JSON of the shim) and the prompt guidance blocks. Ceilings are in characters (≈ 4 per token) with ~10 % headroom
 * over the size measured when on-demand tools landed (doc/qaap-agent-on-demand-tools.md), so growth is a reviewed
 * decision, not an accident. Raise a ceiling only together with the reason in that doc.
 */

import { expect } from 'chai';
import { appendAgentDefaultWorkflowToPrompt, type QaapAgentDefaultWorkflowOptions } from '../common/qaap-agent-default-workflow';
import { buildQaapAgentMcpGuidance } from './qaap-agent-delegation-launch';
import { importQaapDelegateShim } from './test/qaap-delegate-mcp-client';

/* eslint-disable @typescript-eslint/no-explicit-any */
async function listedChars(env: Record<string, string>): Promise<number> {
    const shim: Record<string, any> = await importQaapDelegateShim();
    const server = shim.createQaapDelegateServer({ env, write: () => undefined, log: () => undefined });
    const reply = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    return JSON.stringify(reply.result.tools).length;
}

describe('agent tool context budget', () => {

    const ceilings: Record<string, number> = {
        'delegate': 6600,
        'preview-dive': 14500,
        'preview': 10900,
        'preview-server': 5400,
        // Five viewer tools plus the five that create and edit workbooks.
        'office': 5300,
        'terminal': 3400,
        'automations': 2400,
    };

    for (const [toolset, ceiling] of Object.entries(ceilings)) {
        it(`keeps the ${toolset} tool schemas under ${ceiling} characters`, async () => {
            expect(await listedChars({ QAAP_AGENT_MCP_TOOLSETS: toolset })).to.be.at.most(ceiling);
        });
    }

    it('keeps the on-demand catalog (qaaq_tools + qaaq_call, every toolset cold) under 1500 characters', async () => {
        expect(await listedChars({ QAAP_AGENT_MCP_TOOLSETS: 'delegate,preview-dive,office,terminal,automations', QAAP_AGENT_MCP_HOT_TOOLSETS: '' })).to.be.at.most(1500);
    });

    it('lists far less for a plain coding turn with on-demand tools than without', async () => {
        const all = 'delegate,preview-dive,office,terminal,automations';
        const off = await listedChars({ QAAP_AGENT_MCP_TOOLSETS: all });
        const on = await listedChars({ QAAP_AGENT_MCP_TOOLSETS: all, QAAP_AGENT_MCP_HOT_TOOLSETS: '' });
        expect(on).to.be.below(off / 10);
    });

    it('keeps the system-prompt guidance of every toolset under 5100 characters', () => {
        expect(buildQaapAgentMcpGuidance(['delegate', 'preview-dive', 'office', 'terminal', 'automations']).length).to.be.at.most(5100);
    });

    it('keeps the default workflow blocks of a full turn under 20500 characters, and the on-demand variant smaller', () => {
        const options: QaapAgentDefaultWorkflowOptions = {
            gitAvailable: true, userQuery: 'rename parseConfig and fix the failing test', previewTools: 'mcp', previewFlowTools: true,
            terminalTools: 'mcp', gitCli: true, bgCli: true,
        };
        const full = appendAgentDefaultWorkflowToPrompt('x', 'opencode', options).length;
        const onDemand = appendAgentDefaultWorkflowToPrompt('x', 'opencode', {
            ...options, previewToolsOnDemand: 'catalog', terminalToolsOnDemand: 'catalog', webProject: false,
        }).length;
        expect(full).to.be.at.most(20500);
        expect(onDemand).to.be.below(full - 4000);
    });
});
