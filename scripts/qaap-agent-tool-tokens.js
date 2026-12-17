#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/*
 * Measures what Qaap adds to the first step of an agent turn, with on-demand tools OFF and ON
 * (doc/qaap-agent-on-demand-tools.md): the exact `tools/list` JSON of the per-task MCP shim, the system-prompt MCP
 * guidance and the default workflow blocks, for four scenarios. Needs compiled packages (`npm run compile`).
 *
 *   node scripts/qaap-agent-tool-tokens.js            # table (characters and ≈ tokens at 4 chars/token)
 *   node scripts/qaap-agent-tool-tokens.js --default-browser # measure the built-in browser instead of QaaqDive
 *   node scripts/qaap-agent-tool-tokens.js --dump DIR # also writes every payload to DIR for an exact tokenizer
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const root = path.resolve(__dirname, '..');
const lib = rel => path.join(root, 'packages/qaap-cloud-workspace/lib', rel);
const { appendAgentDefaultWorkflowToPrompt, buildAgentPreviewToolsPromptBlock, buildAgentTerminalToolsPromptBlock } = require(lib('common/qaap-agent-default-workflow'));
const { QaapAgentToolPlanner, resolveQaapAgentHotToolsets, isQaapAgentToolCategoryHot } = require(lib('common/qaap-agent-tool-plan'));
const { buildQaapAgentMcpGuidance } = require(lib('node/qaap-agent-delegation-launch'));

// The toolsets an attended OpenCode turn gets with the QaaqDive plugin and office tools on (the measured turn);
// `delegate` too when QAAP_AGENT_DELEGATION is on (`--with-delegate`).
const withDelegate = process.argv.includes('--with-delegate');
const dive = !process.argv.includes('--default-browser');
const GRANTED = [...(withDelegate ? ['delegate'] : []), dive ? 'preview-dive' : 'preview', 'office', 'terminal', 'automations'];

const SCENARIOS = [
    { id: 'browser-only', query: 'Open the preview, click Login with a wrong password and tell me what error shows.', signals: { previewEntryPoint: true, previewActive: true } },
    { id: 'plain-coding', query: 'Rename parseConfig to loadConfig everywhere and fix the failing unit test.', signals: { previewEntryPoint: false } },
    { id: 'office-doc', query: 'Summarize the attached quarterly report.', signals: { previewEntryPoint: false, officeDocument: true } },
    { id: 'scheduling', query: 'Schedule a daily summary of open pull requests at 9:00 Madrid time.', signals: { previewEntryPoint: false } },
];

async function listTools(env) {
    const shim = await import(pathToFileURL(path.join(root, 'packages/qaap-cloud-workspace/resources/qaap-delegate-mcp.mjs')).href);
    const server = shim.createQaapDelegateServer({ env, write: () => undefined, log: () => undefined });
    const reply = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    return JSON.stringify(reply.result.tools);
}

function workflow(query, plan) {
    const previewCold = plan && !isQaapAgentToolCategoryHot(plan, 'preview');
    const terminalCold = plan && !isQaapAgentToolCategoryHot(plan, 'terminal');
    return appendAgentDefaultWorkflowToPrompt('', 'opencode', {
        gitAvailable: true, userQuery: query, previewTools: 'mcp', previewFlowTools: dive, terminalTools: 'mcp', gitCli: true, bgCli: true,
        ...(previewCold ? { previewToolsOnDemand: plan.access, webProject: false } : {}),
        ...(terminalCold ? { terminalToolsOnDemand: plan.access } : {}),
    });
}

async function main() {
    const dumpIndex = process.argv.indexOf('--dump');
    const dump = dumpIndex > 0 ? process.argv[dumpIndex + 1] : undefined;
    if (dump) {
        fs.mkdirSync(dump, { recursive: true });
    }
    const rows = [];
    for (const scenario of SCENARIOS) {
        for (const mode of ['off', 'on']) {
            let plan = mode === 'on' ? new QaapAgentToolPlanner().plan({ userQuery: scenario.query, ...scenario.signals }) : undefined;
            const prompt = workflow(scenario.query, plan);
            if (plan) {
                plan = {
                    ...plan,
                    ...(prompt.includes(buildAgentPreviewToolsPromptBlock('mcp', true, dive)) ? { promptPreviewBlock: dive ? 'flow' : 'browser' } : {}),
                    ...(prompt.includes(buildAgentTerminalToolsPromptBlock('mcp')) ? { promptTerminalBlock: true } : {}),
                };
            }
            const hot = resolveQaapAgentHotToolsets(GRANTED, plan);
            const tools = await listTools({ QAAP_AGENT_MCP_TOOLSETS: GRANTED.join(','), ...(hot ? { QAAP_AGENT_MCP_HOT_TOOLSETS: hot.join(',') } : {}) });
            const guidance = buildQaapAgentMcpGuidance(GRANTED, undefined, undefined, plan);
            const parts = { tools, guidance, workflow: prompt };
            if (dump) {
                for (const [name, text] of Object.entries(parts)) {
                    fs.writeFileSync(path.join(dump, `${scenario.id}.${mode}.${name}.txt`), text);
                }
            }
            rows.push({ scenario: scenario.id, mode, hot: plan ? plan.hot.join('+') : 'all', ...Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, v.length])) });
        }
    }
    const tok = chars => `${chars} (~${Math.round(chars / 4)})`;
    console.log(`granted toolsets: ${GRANTED.join(', ')}`);
    console.log('scenario      mode  hot                     tools JSON       MCP guidance   workflow blocks');
    for (const row of rows) {
        console.log(`${row.scenario.padEnd(13)} ${row.mode.padEnd(5)} ${row.hot.padEnd(23)} ${tok(row.tools).padEnd(16)} ${tok(row.guidance).padEnd(14)} ${tok(row.workflow)}`);
    }
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
