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
});
