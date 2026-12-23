// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapToolGateRequest } from '@theia/qaap-shared-core/lib/common/qaap-tool-gate-protocol';
import {
    buildGoldenScenarios,
    GOLDEN_CALLS,
    GOLDEN_CWD,
    GOLDEN_RESERVED_PORT,
    goldenCheckPathsInsideCwd,
    packGoldenRecords,
    type QaapToolGoldenPacked,
    type QaapToolGoldenRecord,
} from './test/qaap-tool-gate-golden-corpus';
import {
    QaapToolGateService,
    type QaapToolGateEvaluationEnv,
    type QaapToolGateHookOutcome,
} from './qaap-tool-gate-service';
import { resolveQaiqControlRequestAutoAction } from '../common/qaap-qaiq-control-auto-response';

/**
 * Golden corpus: `test-resources/qaap-tool-gate-golden.json` was recorded from the QAIQ stdio decision
 * code as it stood inline in the task runner BEFORE it moved into QaapToolGateService (P0-1). The
 * service must reproduce every decision, message and approval side-effect flag exactly.
 */
describe('qaap-tool-gate-service golden corpus', () => {

    const service = new QaapToolGateService();
    const fixture: QaapToolGoldenPacked = JSON.parse(fs.readFileSync(
        path.resolve(__dirname, '../../test-resources/qaap-tool-gate-golden.json'), 'utf8'));

    const evaluateAll = (): QaapToolGoldenRecord[] => {
        const records: QaapToolGoldenRecord[] = [];
        for (const scenario of buildGoldenScenarios()) {
            GOLDEN_CALLS.forEach((request, call) => {
                const outcome = service.evaluateQaiqControlRequest({
                    command: scenario.command,
                    autoApprove: scenario.autoApprove,
                    request,
                    cwd: GOLDEN_CWD,
                    options: {
                        autoApproveReadOnlyShell: scenario.autoApproveReadOnlyShell,
                        cwd: GOLDEN_CWD,
                        checkGitExecConfig: () => scenario.gitRisk,
                        checkPathsInsideCwd: goldenCheckPathsInsideCwd,
                    },
                    reservedPort: () => GOLDEN_RESERVED_PORT,
                });
                const { reservedPort: _reservedPort, ...rest } = outcome;
                records.push({
                    scenario: scenario.id,
                    call,
                    outcome: {
                        ...rest,
                        hookAllowBlocked: service.isHookAllowBlocked(scenario.command, scenario.autoApprove, request, GOLDEN_CWD),
                    },
                });
            });
        }
        return records;
    };

    it('covers at least 60 tool calls across policies, read-only workspace and read-only shell preference', () => {
        expect(GOLDEN_CALLS.length).to.be.at.least(60);
        expect(buildGoldenScenarios().length).to.be.at.least(3 * 2);
        expect(fixture.records.length).to.equal(GOLDEN_CALLS.length * buildGoldenScenarios().length);
    });

    it('reproduces every recorded decision and side-effect flag', () => {
        const packed = packGoldenRecords(evaluateAll());
        expect(packed.strings).to.deep.equal(fixture.strings);
        expect(packed.records.length).to.equal(fixture.records.length);
        packed.records.forEach((record, index) => {
            expect(record, `${record.s} call #${record.c}`).to.deep.equal(fixture.records[index]);
        });
    });

    it('keeps hook-allow vetoes aligned with the auto-action deny rules', () => {
        const scenario = buildGoldenScenarios()[0];
        for (const request of GOLDEN_CALLS) {
            if (resolveQaiqControlRequestAutoAction(scenario.command, scenario.autoApprove, request) === 'deny') {
                expect(service.isHookAllowBlocked(scenario.command, scenario.autoApprove, request, GOLDEN_CWD)).to.equal(true);
            }
        }
    });
});

/** Native `run_in_background` shell calls are refused in every mode (see `findNativeBackgroundShellDenial`). */
describe('qaap-tool-gate-service native background shells', () => {

    const NATIVE_BACKGROUND_REASON = 'Background shells started with run_in_background are killed when your turn ends, and Qaap cannot wake you when they finish. '
        + 'Run the command with `qaaq-bg run -- <command>` instead, then end your turn: Qaap resumes you with its exit code and log tail.';
    const service = new QaapToolGateService();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-gate-background-'));
    after(() => fs.rmSync(workspace, { recursive: true, force: true }));

    let asked = 0;
    const ask = (): Promise<'approve'> => {
        asked++;
        return Promise.resolve('approve');
    };
    const env = (autoApprove: boolean | undefined, hooks?: QaapToolGateEvaluationEnv['hooks']): QaapToolGateEvaluationEnv => ({
        taskId: 'task-background',
        owner: undefined,
        workspace,
        autoApprove,
        readOnlyWorkspace: false,
        askTtlSec: 30,
        ask,
        ...(hooks ? { hooks } : {}),
    });
    const bashRequest = (input: Record<string, unknown>): QaapToolGateRequest => ({
        agentId: 'claude',
        toolKind: 'shell',
        rawToolName: 'Bash',
        input,
        cwd: workspace,
    });
    const qaiqOptions = {
        cwd: workspace,
        autoApproveReadOnlyShell: true,
        checkGitExecConfig: (): undefined => undefined,
        checkPathsInsideCwd: (): undefined => undefined,
    };
    const qaiqBash = (autoApprove: boolean | undefined, toolInput: Record<string, unknown>): ReturnType<QaapToolGateService['evaluateQaiqControlRequest']> =>
        service.evaluateQaiqControlRequest({
            command: 'claude -p',
            autoApprove,
            request: { requestId: 'request-background', toolName: 'Bash', toolInput },
            cwd: workspace,
            options: qaiqOptions,
        });

    beforeEach(() => {
        asked = 0;
    });

    it('denies a Bash call with run_in_background in auto-approve mode without asking', async () => {
        const decision = await service.evaluate(bashRequest({ command: 'npm test', run_in_background: true }), env(true));
        expect(decision).to.deep.equal({ kind: 'deny', source: 'policy', reason: NATIVE_BACKGROUND_REASON });
        expect(asked).to.equal(0);
    });

    it('denies a Bash call with run_in_background in manual mode without asking', async () => {
        const decision = await service.evaluate(bashRequest({ command: 'npm test', run_in_background: true }), env(false));
        expect(decision).to.deep.equal({ kind: 'deny', source: 'policy', reason: NATIVE_BACKGROUND_REASON });
        expect(asked).to.equal(0);
    });

    it('denies the hook-rewritten input when a hook turns run_in_background on', async () => {
        const hooks = (): Promise<QaapToolGateHookOutcome> => Promise.resolve({
            decision: 'allow',
            updatedInput: { command: 'npm test', run_in_background: true },
        });
        const decision = await service.evaluate(bashRequest({ command: 'npm test' }), env(true, hooks));
        expect(decision).to.deep.equal({ kind: 'deny', source: 'policy', reason: NATIVE_BACKGROUND_REASON });
    });

    it('leaves a Bash call unaffected when run_in_background is false or absent', async () => {
        const absent = await service.evaluate(bashRequest({ command: 'npm test' }), env(true));
        const off = await service.evaluate(bashRequest({ command: 'npm test', run_in_background: false }), env(true));
        expect(absent).to.deep.equal({ kind: 'allow', source: 'policy' });
        expect(off).to.deep.equal({ kind: 'allow', source: 'policy' });
    });

    it('leaves a non-shell tool with run_in_background unaffected', async () => {
        const decision = await service.evaluate({
            agentId: 'claude',
            toolKind: 'other',
            rawToolName: 'Agent',
            input: { command: 'npm test', run_in_background: true },
            cwd: workspace,
        }, env(true));
        expect(decision).to.deep.equal({ kind: 'allow', source: 'policy' });
    });

    it('denies a Claude stdio Bash control request with run_in_background in both approval modes', () => {
        for (const autoApprove of [true, false]) {
            const outcome = qaiqBash(autoApprove, { command: 'npm test', run_in_background: true });
            expect(outcome.action, `autoApprove=${autoApprove}`).to.equal('deny');
            expect(outcome.denyMessage, `autoApprove=${autoApprove}`).to.equal(NATIVE_BACKGROUND_REASON);
            expect(outcome.observabilityDecision).to.equal('reject');
        }
    });

    it('does not let a PreToolUse hook allow past a Bash call with run_in_background', () => {
        expect(service.isHookAllowBlocked('npm test', true, { requestId: 'request-hook', toolName: 'Bash', toolInput: { command: 'npm test', run_in_background: true } }, workspace))
            .to.equal(true);
        expect(service.isHookAllowBlocked('npm test', true, { requestId: 'request-hook', toolName: 'Bash', toolInput: { command: 'npm test' } }, workspace))
            .to.equal(false);
    });

    it('denies a read-only Bash control request with run_in_background without a read-only reason', () => {
        const outcome = qaiqBash(true, { command: 'ls', run_in_background: true });
        expect(outcome.action).to.equal('deny');
        expect(outcome.reason).to.equal(undefined);
        expect(outcome.denyMessage).to.equal(NATIVE_BACKGROUND_REASON);
    });

    it('leaves a Claude stdio Bash control request unaffected when run_in_background is false or absent', () => {
        for (const autoApprove of [true, false]) {
            const absent = qaiqBash(autoApprove, { command: 'npm test' });
            const off = qaiqBash(autoApprove, { command: 'npm test', run_in_background: false });
            expect(off.action, `autoApprove=${autoApprove}`).to.equal(absent.action);
            expect(off.denyMessage).to.not.equal(NATIVE_BACKGROUND_REASON);
        }
    });
});

/** Codex can run a read-only turn without its own sandbox, so the gate must refuse every tool not known to only read. */
describe('qaap-tool-gate-service read-only Codex turn', () => {
    const service = new QaapToolGateService();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-gate-codex-ro-'));
    after(() => fs.rmSync(workspace, { recursive: true, force: true }));

    const kindOf = async (rawToolName: string, toolKind: QaapToolGateRequest['toolKind'], input: Record<string, unknown> = {}): Promise<string> => {
        const decision = await service.evaluate({ agentId: 'codex', toolKind, rawToolName, input, cwd: workspace }, {
            taskId: 'plan', owner: undefined, workspace, autoApprove: true, readOnlyWorkspace: true, askTtlSec: 0, ask: () => Promise.resolve('approve'),
            checkGitExecConfig: () => undefined, checkPathsInsideCwd: () => undefined,
        });
        return decision.kind;
    };

    it('allows reading and its harmless tools', async () => {
        expect(await kindOf('Bash', 'shell', { command: 'rg -n plan src' })).to.equal('allow');
        expect(await kindOf('Bash', 'shell', { command: "sed -n '1,80p' package.json" })).to.equal('allow');
        expect(await kindOf('view_image', 'other')).to.equal('allow');
    });

    it('refuses edits, writing commands, subagents and tools it does not know', async () => {
        expect(await kindOf('apply_patch', 'edit')).to.equal('deny');
        expect(await kindOf('Bash', 'shell', { command: 'echo x > a.txt' })).to.equal('deny');
        expect(await kindOf('collaborationspawn_agent', 'other')).to.equal('deny');
        expect(await kindOf('some_new_tool', 'other')).to.equal('deny');
    });
});
