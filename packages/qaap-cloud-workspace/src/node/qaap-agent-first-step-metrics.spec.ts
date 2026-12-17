// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapAgentFirstStepMetrics, QaapFirstStepSample } from './qaap-agent-first-step-metrics';

describe('QaapAgentFirstStepMetrics', () => {
    const collect = (...chunks: string[]): QaapFirstStepSample[] => {
        const samples: QaapFirstStepSample[] = [];
        const meter = new QaapAgentFirstStepMetrics(100, sample => samples.push(sample));
        chunks.forEach((chunk, index) => meter.push(chunk, 150 + index));
        return samples;
    };

    it('counts the first OpenCode step including cache, ignoring later steps and startup messages', () => {
        expect(collect('{"type":"step_start"}\n{"type":"to', 'ol_use"}\n',
            '{"type":"step_finish","part":{"tokens":{"input":10,"cache":{"read":6,"write":2}}}}\n{"type":"step_finish","tokens":{"input":40}}\n'))
            .to.deep.equal([{ firstOutputMs: 51 }, { firstStepInputTokens: 18 }]);
    });

    it('deduplicates Claude message_start and assistant usage and ignores thinking', () => {
        expect(collect('{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":4,'
            + '"cache_read_input_tokens":9,"cache_creation_input_tokens":1}}}}\n',
            '{"type":"assistant","message":{"content":[{"type":"thinking"}]}}\n',
            '{"type":"assistant","message":{"usage":{"input_tokens":4},"content":[{"type":"text"}]}}\n'))
            .to.deep.equal([{ firstStepInputTokens: 14 }, { firstOutputMs: 52 }]);
    });

    it('does not count the Codex cache twice or attribute multi-step usage to the first step', () => {
        const end = '{"type":"turn.completed","usage":{"input_tokens":40,"cached_input_tokens":25}}\n';
        expect(collect('{"type":"item.completed","item":{"type":"agent_message"}}\n', end))
            .to.deep.equal([{ firstOutputMs: 50 }, { firstStepInputTokens: 40 }]);
        expect(collect('{"type":"item.started","item":{"type":"mcp_tool_call"}}\n', end)).to.deep.equal([{ firstOutputMs: 50 }]);
    });

    it('discards oversized lines and malformed reports without recording their contents', () => {
        expect(collect('x'.repeat(300000), '{"type":"text"}\n{bad}\n{"type":"step_finish","tokens":{"input":-1}}\n',
            '{"type":"text","text":"private"}\n')).to.deep.equal([{ firstOutputMs: 52 }]);
    });
});
