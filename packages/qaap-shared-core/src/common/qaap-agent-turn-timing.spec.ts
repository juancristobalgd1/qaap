// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { formatQaapTurnTimingLog } from './qaap-agent-stream-metrics';

describe('formatQaapTurnTimingLog', () => {

    it('writes one compact line with the send-to-spawn, spawn-to-output and total spans in ms', () => {
        const line = formatQaapTurnTimingLog({
            conversationId: 'conv-1',
            agentId: 'claude',
            modelId: 'sonnet-x',
            sentAt: 1_000,
            spawnAt: 1_350,
            firstOutputAt: 1_900,
            endedAt: 4_000,
        });
        expect(line).to.equal(
            '[qaap-turn-timing] conv=conv-1 agent=claude model=sonnet-x send_to_spawn=350ms spawn_to_first_output=550ms total=3000ms'
        );
        expect(line.includes('\n')).to.equal(false);
    });

    it('reads na for every span whose endpoint never happened', () => {
        const line = formatQaapTurnTimingLog({
            conversationId: 'conv-2',
            agentId: undefined,
            modelId: undefined,
            sentAt: 10,
            spawnAt: undefined,
            firstOutputAt: undefined,
            endedAt: 40,
        });
        expect(line).to.equal(
            '[qaap-turn-timing] conv=conv-2 agent=na model=na send_to_spawn=na spawn_to_first_output=na total=30ms'
        );
    });

    it('reads na instead of a negative span when a mark is out of order', () => {
        const line = formatQaapTurnTimingLog({
            conversationId: 'conv-3',
            agentId: 'codex',
            modelId: 'm',
            sentAt: 500,
            spawnAt: 100,
            firstOutputAt: undefined,
            endedAt: 600,
        });
        expect(line).to.contain('send_to_spawn=na');
        expect(line).to.contain('total=100ms');
    });

    it('appends per-stage breakdown spans when latencyMarks and firstAssistantOutputAt are provided', () => {
        const line = formatQaapTurnTimingLog({
            conversationId: 'conv-4',
            agentId: 'claude',
            modelId: 'claude-haiku-4-5',
            sentAt: 1_000,
            spawnAt: 2_500,
            firstOutputAt: 5_000,
            firstAssistantOutputAt: 9_000,
            endedAt: 12_000,
            latencyMarks: {
                spawn_gate_start: 1_050,
                spawn_gate_end: 1_250,
                turn_context_prefetch_start: 1_250,
                turn_context_prefetch_end: 1_650,
                worktree_baseline_end: 1_750,
                build_agent_command_start: 1_800,
                build_agent_command_end: 1_900,
                tenant_isolation_start: 1_750,
                tenant_isolation_end: 1_850,
                task_sandbox_start: 1_850,
                task_sandbox_end: 2_450,
                user_mcp_start: 2_100,
                user_mcp_end: 2_350,
                spawn_start: 2_500,
                spawn_end: 2_600,
                first_stdout_chunk: 5_000,
            },
        });
        expect(line).to.equal(
            '[qaap-turn-timing] conv=conv-4 agent=claude model=claude-haiku-4-5'
            + ' send_to_spawn=1500ms spawn_to_first_output=2500ms total=11000ms'
            + ' queue=50ms gate=200ms prefetch=400ms baseline=100ms build=100ms'
            + ' isolation=100ms sandbox=600ms mcp=250ms env_wait=600ms spawn_setup=100ms'
            + ' proc_to_first_out=2400ms first_out_to_assistant=4000ms send_to_assistant=8000ms'
        );
    });

    it('leaves no step between the message and the agent process without a span', () => {
        const latencyMarks = {
            create_request_received: 100,
            create_worktree_start: 300,
            create_worktree_end: 900,
            spawn_gate_start: 1_010,
            spawn_gate_end: 1_030,
            turn_context_prefetch_start: 1_030,
            turn_context_prefetch_end: 1_070,
            worktree_baseline_end: 1_150,
            pre_turn_hooks_end: 1_310,
            sign_in_check_end: 1_630,
            build_agent_command_start: 1_630,
            build_agent_command_end: 2_270,
            spawn_start: 3_550,
            codex_overlay_start: 3_560,
            codex_overlay_end: 4_000,
        };
        const line = formatQaapTurnTimingLog({
            conversationId: 'conv-5', agentId: 'codex', modelId: 'm', sentAt: 1_000, spawnAt: 3_550, firstOutputAt: undefined, endedAt: 5_000, latencyMarks,
        });
        const spans = new Map([...line.matchAll(/ (\w+)=(\d+)ms/g)].map(match => [match[1], Number(match[2])]));
        expect(spans.get('create_prep')).to.equal(900);
        expect(spans.get('worktree')).to.equal(600);
        expect(spans.get('codex_overlay')).to.equal(440);
        const steps = ['queue', 'gate', 'prefetch', 'baseline', 'hooks', 'sign_in', 'build', 'env_wait'].map(name => spans.get(name));
        expect(steps).to.deep.equal([10, 20, 40, 80, 160, 320, 640, 1280]);
        expect(steps.reduce((sum, value) => sum! + value!, 0)).to.equal(spans.get('send_to_spawn'));
    });
});
