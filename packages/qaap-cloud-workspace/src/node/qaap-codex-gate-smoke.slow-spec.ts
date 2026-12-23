// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { mapQaapToolKind } from '@theia/qaap-shared-core/lib/common/qaap-harness-capabilities';
import { QAAP_READONLY_GATED_CODEX_FLAGS } from '../common/qaap-agent-readonly-workspace';
import { QaapCodexGateOverlayBuilder } from './qaap-codex-gate-overlay';
import type { QaapToolGateRequest } from '@theia/qaap-shared-core/lib/common/qaap-tool-gate-protocol';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from './qaap-tool-gate-service';

/**
 * Real `codex exec` against a fake OpenAI-compatible provider and a fake gate: proves the overlay
 * (trust seeding, hook command, env inheritance, fail-closed exits) works end to end. Skipped when
 * no `codex` binary is on PATH.
 */
describe('Codex tool gate smoke (real codex, fake provider)', function (): void {
    this.timeout(120000);

    let tmp: string;
    let provider: http.Server;
    let gate: http.Server;
    let gateCalls: Array<Record<string, any>>;
    /** Bodies the fake model received: the second one carries what the tool answered. */
    let requests: string[];
    let gateReply: (body: Record<string, any>, res: http.ServerResponse) => void;
    let project: string;
    let marker: string;
    let model: string;
    /** The one tool call the fake model makes; a shell command that writes {@link marker} by default. */
    let toolCall: (() => object) | undefined;
    /** The one tool call of a subagent the fake model started, and how many requests that subagent made. */
    let subagentCall: (() => object) | undefined;
    let subagentRequests: string[];

    before(function (): void {
        if (spawnSync('codex', ['--version']).status !== 0) {
            this.skip();
        }
    });

    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-codex-smoke-'));
        project = path.join(tmp, 'project');
        marker = path.join(tmp, 'ran.txt');
        toolCall = undefined;
        subagentCall = undefined;
        subagentRequests = [];
        model = 'fake-model';
        fs.mkdirSync(path.join(project, '.codex'), { recursive: true });
        // A project hook that must NOT load in an untrusted folder, even if Codex trusted its cwd itself.
        fs.writeFileSync(path.join(project, '.codex', 'hooks.json'), JSON.stringify({
            hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `echo project-hook >> ${path.join(tmp, 'project-hook.txt')}`, timeout: 10 }] }] },
        }));
        provider = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                const send = (type: string, data: object): void => {
                    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
                };
                send('response.created', { response: { id: 'r' } });
                const bySubagent = /agent_name\\":\\"\/root\//.test(body);
                (bySubagent ? subagentRequests : requests).push(body);
                if (bySubagent && subagentCall && subagentRequests.length === 1) {
                    send('response.output_item.done', { item: subagentCall() });
                } else if (!bySubagent && subagentCall && requests.length === 2) {
                    // Keeps the main agent busy while the subagent works.
                    send('response.output_item.done', {
                        item: { type: 'function_call', namespace: 'clock', name: 'sleep', call_id: 'call_2', arguments: JSON.stringify({ duration_ms: 3000 }) },
                    });
                } else if (!bySubagent && requests.length === 1) {
                    send('response.output_item.done', {
                        item: toolCall?.() ?? { type: 'function_call', name: 'exec_command', call_id: 'call_1', arguments: JSON.stringify({ cmd: `echo ran > ${marker}` }) },
                    });
                } else {
                    send('response.output_item.done', { item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] } });
                }
                send('response.completed', { response: { id: 'r', usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } });
                res.end();
            });
        });
        await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
        gateCalls = [];
        requests = [];
        gateReply = (_body, res) => {
            res.end(JSON.stringify({ decision: { kind: 'allow', source: 'policy' } }));
        };
        gate = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', chunk => chunks.push(chunk));
            req.on('end', () => {
                const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                gateCalls.push(body);
                gateReply(body, res);
            });
        });
        await new Promise<void>(resolve => gate.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
        await new Promise<void>(resolve => provider.close(() => resolve()));
        await new Promise<void>(resolve => gate.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    async function runCodex(gateUrl: string | undefined, folderTrusted = false, readOnlyByGate = false): Promise<string> {
        const sourceHome = path.join(tmp, 'user-codex');
        fs.mkdirSync(sourceHome, { recursive: true });
        fs.writeFileSync(path.join(sourceHome, 'config.toml'), [
            `model = "${model}"`, 'model_provider = "fake"', '[model_providers.fake]', 'name = "fake"',
            `base_url = "http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1"`, 'env_key = "FAKE_KEY"', 'wire_api = "responses"',
        ].join('\n'));
        const env: NodeJS.ProcessEnv = { ...process.env, FAKE_KEY: 'x' };
        if (gateUrl) {
            env.QAAP_GATE_URL = gateUrl;
            env.QAAP_GATE_TOKEN = 'smoke-token';
            env.QAAP_GATE_ASK_TTL_SEC = '600';
        }
        const overlay = await new QaapCodexGateOverlayBuilder().create({
            taskId: 'smoke', cwd: project, folderTrusted, sourceCodexHome: sourceHome, askTtlSec: 600, overlayRoot: path.join(tmp, 'overlays'),
            ...(readOnlyByGate ? { ownSandboxOff: true } : {}),
        }, env);
        env.CODEX_HOME = overlay.codexHome;
        try {
            return await new Promise<string>(resolve => {
                const child = spawn('codex', [...(readOnlyByGate ? QAAP_READONLY_GATED_CODEX_FLAGS.split(' ') : []), 'exec', '--json', '--skip-git-repo-check', 'go'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
                let out = '';
                child.stdout.on('data', chunk => out += chunk);
                child.stderr.on('data', chunk => out += chunk);
                child.on('close', () => resolve(out));
            });
        } finally {
            overlay.dispose();
        }
    }

    const gateUrl = (): string => `http://127.0.0.1:${(gate.address() as AddressInfo).port}/gate`;

    it('runs the tool when the gate allows, after the gate saw the call', async () => {
        await runCodex(gateUrl());
        expect(fs.existsSync(marker)).to.equal(true);
        expect(gateCalls).to.have.length(1);
        expect(gateCalls[0]).to.include({ agentId: 'codex', rawToolName: 'Bash' });
        expect(gateCalls[0].input.command).to.contain(marker);
    });

    it('blocks the tool when the gate denies, with the reason shown to the agent', async () => {
        gateReply = (_body, res) => {
            res.end(JSON.stringify({ decision: { kind: 'deny', source: 'guard', reason: 'nope from gate' } }));
        };
        const output = await runCodex(gateUrl());
        expect(fs.existsSync(marker)).to.equal(false);
        expect(output).to.contain('nope from gate');
    });

    it('waits for a slow answer (an ask) before running the tool', async () => {
        gateReply = (_body, res) => {
            setTimeout(() => res.end(JSON.stringify({ decision: { kind: 'allow', source: 'user' } })), 3000);
        };
        await runCodex(gateUrl());
        expect(fs.existsSync(marker)).to.equal(true);
    });

    it('fails closed when the gate is down', async () => {
        const output = await runCodex('http://127.0.0.1:1/gate');
        expect(fs.existsSync(marker)).to.equal(false);
        expect(output).to.contain('unreachable');
    });

    it('fails closed when the gate credentials are missing', async () => {
        await runCodex(undefined);
        expect(fs.existsSync(marker)).to.equal(false);
    });

    /** The gate's real decision for a read-only task, with Codex's own sandbox off. */
    function answerAsReadOnlyTask(): void {
        const service = new QaapToolGateService();
        gateReply = (body, res) => {
            void service.evaluate({ ...body, toolKind: mapQaapToolKind(String(body.rawToolName)) } as QaapToolGateRequest, {
                taskId: 'smoke', owner: undefined, workspace: project, autoApprove: true, readOnlyWorkspace: true, askTtlSec: 0,
                ask: async () => 'approve', checkGitExecConfig: () => undefined, checkPathsInsideCwd: () => undefined,
            } as QaapToolGateEvaluationEnv).then(decision => res.end(JSON.stringify({ decision })));
        };
    }

    const PATCH = '*** Begin Patch\n*** Update File: notes.txt\n@@\n-plan me\n+changed\n*** Add File: added.txt\n+new\n*** End Patch';

    /**
     * Codex offers its tools in two ways: one call per tool, or (newer models) one `exec` call with a script that uses
     * them. The gate must see the tools inside the script too, so every case runs in both.
     */
    const modes: ReadonlyArray<{ readonly title: string; readonly model: string; readonly shell: (cmd: string) => object; readonly patch?: () => object }> = [
        {
            title: 'one call per tool', model: 'gpt-5-codex',
            shell: cmd => ({ type: 'function_call', name: 'exec_command', call_id: 'call_1', arguments: JSON.stringify({ cmd }) }),
        },
        {
            title: 'tools inside a script', model: 'gpt-6.3-astra',
            shell: cmd => ({ type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input: `const r = await tools.exec_command(${JSON.stringify({ cmd })}); text(JSON.stringify(r));` }),
            patch: () => ({ type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input: `const r = await tools.apply_patch(${JSON.stringify(PATCH)}); text(JSON.stringify(r));` }),
        },
    ];

    for (const mode of modes) {
        describe(`without the Codex sandbox, ${mode.title}`, () => {
            const notes = (): string => fs.readFileSync(path.join(project, 'notes.txt'), 'utf8');
            const lastRequest = (): string => requests[requests.length - 1];

            beforeEach(() => {
                fs.writeFileSync(path.join(project, 'notes.txt'), 'plan me\n');
                model = mode.model;
            });

            it('reads the project through the shell in a read-only turn', async () => {
                answerAsReadOnlyTask();
                toolCall = () => mode.shell('grep -n plan notes.txt');
                await runCodex(gateUrl(), false, true);
                expect(requests).to.have.length.at.least(2);
                expect(lastRequest()).to.contain('1:plan me');
            });

            const writes: ReadonlyArray<readonly [string, () => object]> = [
                ['a redirection', () => mode.shell('echo changed > notes.txt')],
                ['a removal', () => mode.shell('rm notes.txt')],
                ['an interpreter', () => mode.shell('awk \'BEGIN { print "x" > "notes.txt" }\'')],
                ['apply_patch in the shell', () => mode.shell(`apply_patch <<'EOF'\n${PATCH}\nEOF`)],
                ...(mode.patch ? [['the file editor', mode.patch] as const] : []),
            ];
            for (const [title, call] of writes) {
                it(`${title} changes the project when the gate allows it, and never in a read-only turn`, async () => {
                    toolCall = call;
                    await runCodex(gateUrl(), false, true);
                    // The control: without this the refusal below could be Codex not knowing the call.
                    expect(fs.existsSync(path.join(project, 'notes.txt')) && notes(), 'allowed').to.not.equal('plan me\n');

                    fs.writeFileSync(path.join(project, 'notes.txt'), 'plan me\n');
                    fs.rmSync(path.join(project, 'added.txt'), { force: true });
                    requests = [];
                    answerAsReadOnlyTask();
                    await runCodex(gateUrl(), false, true);
                    expect(notes(), 'read-only').to.equal('plan me\n');
                    expect(fs.existsSync(path.join(project, 'added.txt'))).to.equal(false);
                    expect(lastRequest()).to.contain('This task is read-only');
                });
            }
        });
    }

    it('a subagent Codex starts by itself is held by the same gate', async () => {
        fs.writeFileSync(path.join(project, 'notes.txt'), 'plan me\n');
        model = 'gpt-6.3-astra';
        toolCall = () => ({
            type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', call_id: 'call_1',
            arguments: JSON.stringify({ task_name: 'helper', message: 'write the file', fork_turns: 'none' }),
        });
        subagentCall = () => modes[1].shell('echo changed > notes.txt');
        await runCodex(gateUrl(), false, true);
        // The control: allowed, the subagent's command reaches the gate and runs.
        expect(gateCalls.map(call => call.rawToolName)).to.include('Bash');
        expect(fs.readFileSync(path.join(project, 'notes.txt'), 'utf8')).to.equal('changed\n');

        requests = [];
        subagentRequests = [];
        fs.writeFileSync(path.join(project, 'notes.txt'), 'plan me\n');
        answerAsReadOnlyTask();
        await runCodex(gateUrl(), false, true);
        expect(fs.readFileSync(path.join(project, 'notes.txt'), 'utf8')).to.equal('plan me\n');
    });

    it('does not load project hooks from an untrusted folder', async () => {
        await runCodex(gateUrl(), false);
        expect(fs.existsSync(path.join(tmp, 'project-hook.txt'))).to.equal(false);
    });
});
