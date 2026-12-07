// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
    QAAP_AGENT_TERMINAL_API_PATH,
    QAAP_AGENT_TERMINAL_ROUTES,
    QAAP_TERMINAL_CLI_EXIT_FAILED,
    QAAP_TERMINAL_CLI_EXIT_OK,
    QAAP_TERMINAL_TOKEN_FILE_ENV,
    QAAP_TERMINAL_URL_ENV,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import {
    appendAgentDefaultWorkflowToPrompt,
    replaceAgentTerminalToolsPromptBlockWithCli,
} from '../common/qaap-agent-default-workflow';
import { applyQaapTerminalCli, releaseQaapDelegationMcpConfigFile, resolveQaapTerminalCliPath } from './qaap-agent-delegation-launch';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

interface QaaqTerminalModule {
    readonly TERMINAL_API_PATH: string;
    readonly TERMINAL_TOKEN_HEADER: string;
    readonly TERMINAL_URL_ENV: string;
    readonly TERMINAL_TOKEN_FILE_ENV: string;
    readonly TERMINAL_EXIT_OK: number;
    readonly TERMINAL_EXIT_FAILED: number;
    readonly TERMINAL_ROUTES: Record<string, string>;
    parseTerminalCliArgs(argv: string[]): {
        readonly help: boolean;
        readonly operation?: string;
        readonly body?: Record<string, unknown>;
    };
    runTerminalCli(
        argv: string[],
        options?: {
            readonly env?: NodeJS.ProcessEnv;
            readonly fetch?: typeof fetch;
        },
    ): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
}

describe('qaaq-terminal CLI fallback & harness prompt parity', () => {
    let mod: QaaqTerminalModule;
    let tmpDir: string;
    let tokenFile: string;

    before(async () => {
        const dynamicImport = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<QaaqTerminalModule>;
        mod = await dynamicImport(pathToFileURL(resolveQaapTerminalCliPath()).href);
    });

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-terminal-cli-spec-'));
        tokenFile = path.join(tmpDir, 'token');
        fs.writeFileSync(tokenFile, 'tok-terminal-secret\n', { mode: 0o600 });
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('keeps its protocol constants pinned to qaap-agent-terminal-protocol', () => {
        expect(mod.TERMINAL_API_PATH).to.equal(QAAP_AGENT_TERMINAL_API_PATH);
        expect(mod.TERMINAL_TOKEN_HEADER).to.equal(QAAP_AGENT_DELEGATION_TOKEN_HEADER);
        expect(mod.TERMINAL_URL_ENV).to.equal(QAAP_TERMINAL_URL_ENV);
        expect(mod.TERMINAL_TOKEN_FILE_ENV).to.equal(QAAP_TERMINAL_TOKEN_FILE_ENV);
        expect(mod.TERMINAL_EXIT_OK).to.equal(QAAP_TERMINAL_CLI_EXIT_OK);
        expect(mod.TERMINAL_EXIT_FAILED).to.equal(QAAP_TERMINAL_CLI_EXIT_FAILED);
        expect(mod.TERMINAL_ROUTES).to.deep.equal(QAAP_AGENT_TERMINAL_ROUTES);
    });

    it('parses list, create, write, read, and close arguments', () => {
        expect(mod.parseTerminalCliArgs(['list'])).to.deep.include({ help: false, operation: 'list', body: {} });
        expect(mod.parseTerminalCliArgs(['create', '--cwd', 'web', '--title', 'App', '--command', 'npm test', '--wait-ms', '2000'])).to.deep.include({
            operation: 'create',
            body: { cwd: 'web', title: 'App', command: 'npm test', waitMs: 2000 },
        });
        expect(mod.parseTerminalCliArgs(['write', '--id', '7', '--input', 'echo hi', '--no-newline', '--signal', 'ctrl_c', '--wait-ms', '500'])).to.deep.include({
            operation: 'write',
            body: { terminalId: 7, input: 'echo hi', appendNewline: false, signal: 'ctrl_c', waitMs: 500 },
        });
        expect(mod.parseTerminalCliArgs(['read', '--id', '7', '--lines', '80', '--raw', '--grep', 'ERR'])).to.deep.include({
            operation: 'read',
            body: { terminalId: 7, lines: 80, raw: true, grep: 'ERR' },
        });
        expect(mod.parseTerminalCliArgs(['close', '--id', '7'])).to.deep.include({
            operation: 'close',
            body: { terminalId: 7 },
        });
    });

    it('sends the token from QAAP_TERMINAL_TOKEN_FILE and maps HTTP results to exit codes 0/2', async () => {
        const calls: Array<{ url: string; header: string; body: unknown }> = [];
        const makeFetch = (status: number, payload: unknown): typeof fetch => (async (input: RequestInfo | URL, init?: RequestInit) => {
            const headers = init?.headers as Record<string, string>;
            calls.push({ url: String(input), header: headers[QAAP_AGENT_DELEGATION_TOKEN_HEADER], body: JSON.parse(String(init?.body ?? '{}')) });
            return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) } as Response;
        }) as typeof fetch;
        const env: NodeJS.ProcessEnv = {
            [QAAP_TERMINAL_URL_ENV]: 'http://127.0.0.1:4873',
            [QAAP_TERMINAL_TOKEN_FILE_ENV]: tokenFile,
        };

        const ok = await mod.runTerminalCli(['list'], { env, fetch: makeFetch(200, { terminals: [] }) });
        expect(ok.exitCode).to.equal(0);
        expect(calls[0]).to.deep.equal({
            url: `http://127.0.0.1:4873${QAAP_AGENT_TERMINAL_API_PATH}/list`,
            header: 'tok-terminal-secret',
            body: {},
        });

        const failed = await mod.runTerminalCli(['read', '--id', '99'], { env, fetch: makeFetch(404, { error: 'Not found', code: 'not-found' }) });
        expect(failed.exitCode).to.equal(2);
        expect(JSON.parse(failed.stdout)).to.deep.include({ code: 'not-found', httpStatus: 404 });
    });

    it('stages an executable wrapper on PATH with a 0600 token file and cleans it up on release', () => {
        const taskId = 'task-terminal-cli-stage-1';
        const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
        const staged = applyQaapTerminalCli(env, taskId, { url: 'http://127.0.0.1:4873', token: 'secret-tok' }, undefined);
        expect(staged).to.not.equal(undefined);
        expect(env[QAAP_TERMINAL_URL_ENV]).to.equal('http://127.0.0.1:4873');
        expect(env[QAAP_TERMINAL_TOKEN_FILE_ENV]).to.equal(staged!.tokenFile);
        expect(fs.readFileSync(staged!.tokenFile, 'utf8').trim()).to.equal('secret-tok');
        expect(env.PATH?.startsWith(staged!.binDir)).to.equal(true);

        releaseQaapDelegationMcpConfigFile(taskId);
        expect(fs.existsSync(staged!.tokenFile)).to.equal(false);
        expect(fs.existsSync(staged!.binDir)).to.equal(false);
    });

    it('keeps issueAgentTerminal token independent from issueAgentMcp preview token until task revoke', () => {
        const tokens = new QaapToolGateTokenService();
        const preview = tokens.issueAgentMcp('task-both', 'alice', '/repo', ['preview'], 0)!;
        const terminalToken = tokens.issueAgentTerminal('task-both', 'alice', '/repo');

        expect(tokens.authorize(preview.token, 'preview').ok).to.equal(true);
        expect(tokens.authorize(terminalToken, 'terminal').ok).to.equal(true);
        expect(tokens.authorize(terminalToken, 'preview').ok).to.equal(false);
        expect(tokens.hasScope('task-both', 'preview')).to.equal(true);
        expect(tokens.hasScope('task-both', 'terminal')).to.equal(true);

        tokens.revoke('task-both');
        expect(tokens.authorize(preview.token, 'preview').ok).to.equal(false);
        expect(tokens.authorize(terminalToken, 'terminal').ok).to.equal(false);
    });

    it('injects both interactive preview and integrated terminal prompt blocks for every harness transport', () => {
        for (const harness of ['claude', 'codex', 'pi', 'qaiq', 'openclaude', 'opencode', 'cursor', 'copilot', 'grok', 'gemini', 'antigravity']) {
            const mcpPrompt = appendAgentDefaultWorkflowToPrompt('Fix the button', harness, { previewTools: 'mcp', terminalTools: 'mcp' });
            expect(mcpPrompt, `${harness} mcp preview`).to.include('[QAAP preview tools]').and.to.include('preview_navigate').and.to.include('preview_interact');
            expect(mcpPrompt, `${harness} mcp terminal`).to.include('[QAAP terminal tools]').and.to.include('terminal_list').and.to.include('terminal_write');
        }

        const cliPrompt = appendAgentDefaultWorkflowToPrompt('Fix the button', 'antigravity', { previewTools: 'cli', terminalTools: 'cli' });
        expect(cliPrompt).to.include('qaaq-preview navigate').and.to.include('qaaq-preview interact').and.to.include('qaaq-preview console');
        expect(cliPrompt).to.include('[QAAP terminal tools]').and.to.include('qaaq-terminal list').and.to.include('qaaq-terminal write');

        const mcpOpencodePrompt = appendAgentDefaultWorkflowToPrompt('Fix the button', 'opencode', { previewTools: 'mcp', terminalTools: 'mcp' });
        expect(mcpOpencodePrompt).to.include('qaaq-terminal');
        const swappedToCli = replaceAgentTerminalToolsPromptBlockWithCli(mcpOpencodePrompt);
        expect(swappedToCli).to.include('qaaq-terminal list').and.to.not.include('terminal_list');
    });
});
