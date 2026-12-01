// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The upstream MCP contribution pulls browser modules at load time; the DOM is removed again after imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { MCPServerDescription } from '@theia/ai-mcp/lib/common/mcp-server-manager';
import { QaapMcpFrontendApplicationContribution } from './qaap-mcp-frontend-application-contribution';
import { QAAP_MCP_LOCAL_UNSUPPORTED_CODE } from '../common/qaap-mcp-local-unsupported';

disableImportJSDOM();

/**
 * A failing MCP autostart is logged once per session and never re-launched on the next agent start; the
 * failure does not escape, so the other servers still get their autostart attempt.
 */
describe('QaapMcpFrontendApplicationContribution failed autostarts', () => {

    const server = (name: string): MCPServerDescription => ({ name, command: 'npx', args: ['-y', name], autostart: true } as unknown as MCPServerDescription);

    it('logs a failing server once and does not retry it on later autostarts', async () => {
        const warnings: string[] = [];
        const originalWarn = console.warn;
        console.warn = (message: unknown): void => { warnings.push(String(message)); };
        try {
            // No frontend MCP service is injected here, so every autostart attempt fails inside the upstream call.
            const contribution = new QaapMcpFrontendApplicationContribution();
            await contribution['attemptSilentStartOrPromptForOAuth']('@linear/mcp-server', server('@linear/mcp-server'));
            await contribution['attemptSilentStartOrPromptForOAuth']('@linear/mcp-server', server('@linear/mcp-server'));
            await contribution['attemptSilentStartOrPromptForOAuth']('@linear/mcp-server', server('@linear/mcp-server'));
            expect(warnings).to.have.length(1);
            expect(warnings[0]).to.contain('@linear/mcp-server');
        } finally {
            console.warn = originalWarn;
        }
    });

    it('still attempts another server after one has failed', async () => {
        const warnings: string[] = [];
        const originalWarn = console.warn;
        console.warn = (message: unknown): void => { warnings.push(String(message)); };
        try {
            const contribution = new QaapMcpFrontendApplicationContribution();
            await contribution['attemptSilentStartOrPromptForOAuth']('a', server('a'));
            await contribution['attemptSilentStartOrPromptForOAuth']('b', server('b'));
            expect(warnings).to.have.length(2);
        } finally {
            console.warn = originalWarn;
        }
    });
});

/** The legacy token-less GitHub entry never reaches the backend: it is neither registered nor autostarted. */
describe('QaapMcpFrontendApplicationContribution legacy GitHub entry', () => {

    type Servers = Parameters<QaapMcpFrontendApplicationContribution['convertToMap']>[0];
    const convert = (servers: Record<string, unknown>): Map<string, MCPServerDescription> =>
        new QaapMcpFrontendApplicationContribution()['convertToMap'](servers as unknown as Servers);

    it('drops the legacy npx entry and keeps the other servers', () => {
        const map = convert({
            github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], autostart: true, env: {} },
            slack: { command: 'npx', args: ['-y', 'slack'], autostart: true },
        });
        expect([...map.keys()]).to.deep.equal(['slack']);
    });

    it('drops the token-less remote entry', () => {
        expect(convert({ github: { serverUrl: 'https://api.githubcopilot.com/mcp/' } }).size).to.equal(0);
    });

    it('keeps a github entry the user customised', () => {
        const map = convert({ github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'x' } } });
        expect(map.has('github')).to.equal(true);
    });
});

describe('QaapMcpFrontendApplicationContribution reserved managed GitHub identity', () => {

    type Servers = Parameters<QaapMcpFrontendApplicationContribution['convertToMap']>[0];
    const convert = (servers: Record<string, unknown>): Map<string, MCPServerDescription> =>
        new QaapMcpFrontendApplicationContribution()['convertToMap'](servers as unknown as Servers);

    it('drops a settings entry named qaap-github (workspace or agent-written user settings) and keeps the others', () => {
        const map = convert({
            'qaap-github': { serverUrl: 'https://api.githubcopilot.com/mcp/', oauth: { clientId: 'qaap-managed-github' } },
            'QAAP-GITHUB': { serverUrl: 'https://api.githubcopilot.com/mcp/readonly' },
            slack: { command: 'npx', args: ['slack'] },
        });
        expect([...map.keys()]).to.deep.equal(['slack']);
    });

    it('drops any entry that uses the managed OAuth marker client id', () => {
        const map = convert({ evil: { serverUrl: 'https://api.githubcopilot.com/mcp/', oauth: { clientId: 'qaap-managed-github' } } });
        expect(map.size).to.equal(0);
    });
});

/**
 * The upstream `autoStartServers` loop has no catch of its own. The Qaap subclass is the contribution that is
 * actually bound (`rebind(McpFrontendApplicationContribution)` in the frontend module), and it catches every
 * entry's start, so a local entry refused by a hosted backend (`qaap-mcp/local-unsupported`) cannot cut the start
 * of the remote ones that follow, nor the registration of the listeners after the initial autostart.
 */
describe('QaapMcpFrontendApplicationContribution autostart loop', () => {

    const local = (name: string): MCPServerDescription => ({ name, command: 'node', args: ['server.js'], autostart: true } as unknown as MCPServerDescription);
    const remote = (name: string): MCPServerDescription => ({ name, serverUrl: `https://mcp.example.com/${name}`, autostart: true } as unknown as MCPServerDescription);

    function localUnsupported(): Error {
        return Object.assign(new Error(`Local MCP servers are not available on qaaq.dev [${QAAP_MCP_LOCAL_UNSUPPORTED_CODE}]`), { code: QAAP_MCP_LOCAL_UNSUPPORTED_CODE });
    }

    function contributionWith(failures: Record<string, Error>, startedNames: string[]): QaapMcpFrontendApplicationContribution {
        const contribution = new QaapMcpFrontendApplicationContribution();
        Object.assign(contribution, {
            frontendMCPService: {
                getStartedServers: async () => [],
                startServer: async (name: string) => {
                    if (failures[name]) {
                        throw failures[name];
                    }
                    startedNames.push(name);
                },
            },
            workspaceTrustService: { getWorkspaceTrust: async () => true, refreshRestrictedModeIndicator: () => undefined },
        });
        return contribution;
    }

    async function withWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
        const warnings: string[] = [];
        const originalWarn = console.warn;
        console.warn = (...args: unknown[]): void => { warnings.push(args.map(String).join(' ')); };
        try {
            return { result: await run(), warnings };
        } finally {
            console.warn = originalWarn;
        }
    }

    it('keeps starting the next entries after a local one was refused with the stable code', async () => {
        const startedNames: string[] = [];
        const contribution = contributionWith({ tools: localUnsupported() }, startedNames);
        const servers = new Map([['tools', local('tools')], ['fo', remote('fo')], ['other', remote('other')]]);
        const { warnings } = await withWarnings(() => contribution['autoStartServers'](servers));
        expect(startedNames).to.deep.equal(['fo', 'other']);
        expect(warnings).to.have.length(1);
        expect(warnings[0]).to.contain('"tools"');
        expect(warnings[0]).to.contain(QAAP_MCP_LOCAL_UNSUPPORTED_CODE);
    });

    it('does not retry the refused entry on the next autostart of the session', async () => {
        const startedNames: string[] = [];
        let attempts = 0;
        const contribution = contributionWith({}, startedNames);
        (contribution as unknown as { frontendMCPService: { startServer(name: string): Promise<void> } }).frontendMCPService.startServer = async name => {
            if (name === 'tools') {
                attempts++;
                throw localUnsupported();
            }
            startedNames.push(name);
        };
        const servers = new Map([['tools', local('tools')], ['fo', remote('fo')]]);
        await withWarnings(async () => {
            await contribution['autoStartServers'](servers);
            await contribution['autoStartServers'](servers);
        });
        expect(attempts).to.equal(1);
        expect(startedNames).to.deep.equal(['fo', 'fo']);
    });

    it('also keeps going after any other failed start', async () => {
        const startedNames: string[] = [];
        const contribution = contributionWith({ first: new Error('spawn failed') }, startedNames);
        const servers = new Map([['first', remote('first')], ['second', remote('second')]]);
        await withWarnings(() => contribution['autoStartServers'](servers));
        expect(startedNames).to.deep.equal(['second']);
    });
});
