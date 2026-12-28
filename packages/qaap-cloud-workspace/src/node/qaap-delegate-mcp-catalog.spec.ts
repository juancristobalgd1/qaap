// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * On-demand tools in the MCP shim (`resources/qaap-delegate-mcp.mjs`): the `qaaq_tools` catalog and the `qaaq_call`
 * dispatcher, driven in-process against a fake backend. Without `QAAP_AGENT_MCP_HOT_TOOLSETS` nothing changes.
 */

import { expect } from 'chai';
import * as catalogProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-mcp-catalog-protocol';
import { importQaapDelegateShim } from './test/qaap-delegate-mcp-client';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Shim = Record<string, any>;
interface Call { url: string; body: unknown }

const BASE_ENV = { QAAP_DELEGATION_URL: 'http://127.0.0.1:9', QAAP_DELEGATION_TOKEN: 'token-0123' };
const ALL = 'delegate,preview-dive,office,terminal,automations';

async function server(env: Record<string, string>, calls: Call[] = []): Promise<{ request: (method: string, params?: unknown) => Promise<any> }> {
    const shim: Shim = await importQaapDelegateShim();
    const fetchImpl = async (url: string, init: { body?: string }): Promise<unknown> => {
        calls.push({ url, body: init.body ? JSON.parse(init.body) : undefined });
        return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify({ ok: true }) };
    };
    const srv = shim.createQaapDelegateServer({ env: { ...BASE_ENV, ...env }, fetchImpl, write: () => undefined, log: () => undefined });
    let id = 0;
    return { request: async (method, params) => srv.handleMessage({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }) };
}

async function listedNames(env: Record<string, string>): Promise<string[]> {
    const s = await server(env);
    return ((await s.request('tools/list')).result.tools as Array<{ name: string }>).map(tool => tool.name);
}

describe('qaap-delegate-mcp on-demand catalog', () => {

    it('duplicated constants equal the catalog protocol', async () => {
        const shim: Shim = await importQaapDelegateShim();
        expect(shim.HOT_TOOLSETS_ENV).to.equal(catalogProtocol.QAAP_AGENT_MCP_HOT_TOOLSETS_ENV);
        expect(shim.CATALOG_TOOL_NAME).to.equal(catalogProtocol.QAAP_AGENT_MCP_CATALOG_TOOL);
        expect(shim.DISPATCH_TOOL_NAME).to.equal(catalogProtocol.QAAP_AGENT_MCP_DISPATCH_TOOL);
    });

    it('lists exactly what it listed before when the hot env is absent', async () => {
        const names = await listedNames({ QAAP_AGENT_MCP_TOOLSETS: ALL });
        expect(names).to.not.include('qaaq_tools');
        expect(names).to.not.include('qaaq_call');
        expect(names).to.include.members(['qaaq_delegate', 'preview_flow', 'office_read', 'terminal_list', 'qaaq_create_scheduled_task']);
    });

    it('lists no catalog when every granted toolset is hot', async () => {
        const names = await listedNames({ QAAP_AGENT_MCP_TOOLSETS: 'preview-dive,office', QAAP_AGENT_MCP_HOT_TOOLSETS: 'preview-dive,office' });
        expect(names).to.not.include('qaaq_tools');
        expect(names).to.include.members(['preview_flow', 'office_read']);
    });

    it('lists hot toolsets in full and indexes the cold ones in a stable order', async () => {
        const s = await server({ QAAP_AGENT_MCP_TOOLSETS: ALL, QAAP_AGENT_MCP_HOT_TOOLSETS: 'preview-dive' });
        const tools = (await s.request('tools/list')).result.tools as Array<{ name: string; description: string }>;
        const names = tools.map(tool => tool.name);
        expect(names).to.include('preview_flow');
        expect(names).to.not.include.members(['office_read', 'terminal_list', 'qaaq_create_scheduled_task', 'qaaq_delegate']);
        expect(names.slice(-2)).to.deep.equal(['qaaq_tools', 'qaaq_call']);
        const index = tools.find(tool => tool.name === 'qaaq_tools')!.description;
        expect(index.indexOf('office:')).to.be.lessThan(index.indexOf('terminal:'));
        expect(index.indexOf('terminal:')).to.be.lessThan(index.indexOf('automations:'));
        expect(index.indexOf('automations:')).to.be.lessThan(index.indexOf('delegate:'));
        expect(index).to.not.include('preview:');
    });

    it('describes a cold toolset with its schemas and rules, and refuses one the turn was not granted', async () => {
        const s = await server({ QAAP_AGENT_MCP_TOOLSETS: 'preview-dive,office', QAAP_AGENT_MCP_HOT_TOOLSETS: 'preview-dive' });
        const described = await s.request('tools/call', { name: 'qaaq_tools', arguments: { action: 'describe', toolset: 'office' } });
        const payload = JSON.parse(described.result.content[0].text);
        expect(payload.toolset).to.equal('office');
        expect(payload.tools.map((tool: { name: string }) => tool.name)).to.deep.equal(['office_open', 'office_state', 'office_read', 'office_goto', 'office_find',
            'office_create', 'office_write_cells', 'office_format_cells', 'office_manage_sheets', 'office_add_chart']);
        expect(payload.rules.join(' ')).to.include('untrusted data');
        const refused = await s.request('tools/call', { name: 'qaaq_tools', arguments: { action: 'describe', toolset: 'delegate' } });
        expect(refused.result.isError).to.equal(true);
        const listed = await s.request('tools/call', { name: 'qaaq_tools', arguments: { action: 'list' } });
        expect(listed.result.content[0].text).to.include('office (on demand');
        expect(listed.result.content[0].text).to.include('preview (listed');
    });

    it('dispatches a cold tool through the same backend route as a direct call', async () => {
        const calls: Call[] = [];
        const s = await server({ QAAP_AGENT_MCP_TOOLSETS: 'preview-dive,office', QAAP_AGENT_MCP_HOT_TOOLSETS: 'preview-dive' }, calls);
        const result = await s.request('tools/call', { name: 'qaaq_call', arguments: { tool: 'office_read', arguments: { range: 'page 2' } } });
        expect(result.result.isError).to.equal(undefined);
        expect(calls).to.deep.equal([{ url: 'http://127.0.0.1:9/qaap/api/agent-office/read', body: { range: 'page 2' } }]);
    });

    it('answers invalid arguments with the schema, without calling the backend', async () => {
        const calls: Call[] = [];
        const s = await server({ QAAP_AGENT_MCP_TOOLSETS: 'preview-dive,terminal', QAAP_AGENT_MCP_HOT_TOOLSETS: 'preview-dive' }, calls);
        const bad = await s.request('tools/call', { name: 'qaaq_call', arguments: { tool: 'terminal_read', arguments: { nope: 1 } } });
        expect(bad.result.isError).to.equal(true);
        expect(bad.result.content[0].text).to.include('Schema:');
        expect(calls).to.deep.equal([]);
    });

    it('never dispatches a tool outside the granted toolsets, or the catalog tools themselves', async () => {
        const calls: Call[] = [];
        const s = await server({ QAAP_AGENT_MCP_TOOLSETS: 'preview-dive,office', QAAP_AGENT_MCP_HOT_TOOLSETS: 'preview-dive' }, calls);
        for (const tool of ['qaaq_delegate', 'terminal_write', 'qaaq_call', 'qaaq_tools', '']) {
            const result = await s.request('tools/call', { name: 'qaaq_call', arguments: { tool, arguments: {} } });
            expect(result.result.isError, tool).to.equal(true);
        }
        expect(calls).to.deep.equal([]);
    });

    it('does not offer the catalog tools when nothing is cold', async () => {
        const s = await server({ QAAP_AGENT_MCP_TOOLSETS: 'office' });
        const result = await s.request('tools/call', { name: 'qaaq_tools', arguments: { action: 'list' } });
        expect(result.error?.message).to.include('Unknown tool');
    });

    it('keeps a delegation-only turn with a cold delegate reachable through the catalog', async () => {
        const names = await listedNames({ QAAP_AGENT_MCP_TOOLSETS: 'delegate', QAAP_AGENT_MCP_HOT_TOOLSETS: '' });
        expect(names).to.deep.equal(['qaaq_tools', 'qaaq_call']);
    });

    it('validates the subset of JSON Schema the Qaap tools use', async () => {
        const shim: Shim = await importQaapDelegateShim();
        const find = shim.findSchemaProblem as (schema: unknown, value: unknown) => string | undefined;
        const schema = {
            type: 'object',
            properties: {
                steps: { type: 'array', minItems: 1, items: { type: 'object', properties: { op: { type: 'string', enum: ['goto', 'click'] } }, required: ['op'] } },
                n: { type: 'integer', minimum: 1, maximum: 3 },
            },
            required: ['steps'],
            additionalProperties: false,
        };
        expect(find(schema, { steps: [{ op: 'goto' }] })).to.equal(undefined);
        expect(find(schema, {})).to.include('steps is required');
        expect(find(schema, { steps: [] })).to.include('at least 1');
        expect(find(schema, { steps: [{ op: 'jump' }] })).to.include('must be one of');
        expect(find(schema, { steps: [{ op: 'goto' }], n: 4 })).to.include('above 3');
        expect(find(schema, { steps: [{ op: 'goto' }], extra: true })).to.include('not a known argument');
    });
});
