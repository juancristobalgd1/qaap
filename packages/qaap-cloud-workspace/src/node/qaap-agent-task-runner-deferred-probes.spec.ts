// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as http from 'http';
import { QaapBackendLifecycle } from '@theia/qaap-shared-core/lib/node/qaap-backend-lifecycle';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import type { AgentCandidate } from './qaap-agent-task-runner-types';
import { detectCodexAgentExtracted, logDetectedAgentsExtracted } from './qaap-agent-task-runner-render2';

const HELP_WITH_APPROVE_FOR_ME = 'Usage: codex exec --approve-for-me';

/** Context whose deferred boot probes are scheduled on a real lifecycle, as the runner wires them. */
function servingContext(lifecycle: QaapBackendLifecycle, overrides: Partial<Record<string, unknown>>): {
    ctx: QaapAgentTaskRunnerContext;
    detected: Map<string, AgentCandidate>;
} {
    const detected = new Map<string, AgentCandidate>();
    const ctx = {
        detectedAgents: detected,
        isOnPath: (): boolean => true,
        cachedCodexHelp: (): string | undefined => undefined,
        probeCodexHelp: (): Promise<string> => Promise.resolve(''),
        runAfterServing: (task: () => void): void => lifecycle.runWhenServing(task),
        ...overrides,
    } as unknown as QaapAgentTaskRunnerContext;
    return { ctx, detected };
}

function tick(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
}

describe('deferred agent CLI boot probes', () => {

    let savedInfo: typeof console.info;
    let savedLog: typeof console.log;
    let savedWarn: typeof console.warn;

    beforeEach(() => {
        savedInfo = console.info;
        savedLog = console.log;
        savedWarn = console.warn;
        console.info = (): void => undefined;
        console.log = (): void => undefined;
        console.warn = (): void => undefined;
    });

    afterEach(() => {
        console.info = savedInfo;
        console.log = savedLog;
        console.warn = savedWarn;
    });

    it('does not spawn the codex help probe before the backend serves, and runs it after onDidServe', async () => {
        const lifecycle = new QaapBackendLifecycle();
        let probes = 0;
        let answer: (help: string) => void = () => undefined;
        const { ctx, detected } = servingContext(lifecycle, {
            probeCodexHelp: (): Promise<string> => {
                probes++;
                return new Promise<string>(resolve => { answer = resolve; });
            },
        });

        const pending = detectCodexAgentExtracted(ctx);
        expect(probes, 'no spawn while starting').to.equal(0);
        expect(detected.get('codex')?.codexSupportsApproveForMe, 'unknown CLI defaults until the probe answers').to.equal(false);

        lifecycle.onStart({} as unknown as http.Server);
        expect(probes, 'still no spawn in the same tick as serving').to.equal(0);
        await tick();
        expect(probes).to.equal(1);

        answer(HELP_WITH_APPROVE_FOR_ME);
        await pending;
        expect(detected.get('codex')?.codexSupportsApproveForMe).to.equal(true);
    });

    it('runs the codex help probe at once when the context has no serving deferral', async () => {
        let probes = 0;
        const { ctx, detected } = servingContext(new QaapBackendLifecycle(), {
            runAfterServing: undefined,
            probeCodexHelp: (): Promise<string> => { probes++; return Promise.resolve(HELP_WITH_APPROVE_FOR_ME); },
        });

        await detectCodexAgentExtracted(ctx);
        expect(probes).to.equal(1);
        expect(detected.get('codex')?.codexSupportsApproveForMe).to.equal(true);
    });

    it('does not run the qaiq --version probe before the backend serves', async () => {
        const lifecycle = new QaapBackendLifecycle();
        const { ctx, detected } = servingContext(lifecycle, {});
        detected.set('qaiq', {} as AgentCandidate);
        let resolutions = 0;
        const resolveQaiq = (): string | undefined => { resolutions++; return undefined; };

        logDetectedAgentsExtracted(ctx, resolveQaiq);
        expect(resolutions, 'qaiq is not resolved or spawned while starting').to.equal(0);

        lifecycle.onStart({} as unknown as http.Server);
        await tick();
        expect(resolutions).to.equal(1);
    });
});
