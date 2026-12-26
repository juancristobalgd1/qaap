// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { computeAgentMessageWireDelta, type QaapAgentMessageWireSnapshot } from './qaap-agent-message-wire-delta';
import * as traceModel from './qaap-transcript-trace-model';
import type { QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

describe('qaap-agent-message-wire-delta turn cost', () => {

    const events: QaapTranscriptTraceEventDTO[] = Array.from({ length: 200 }, (_, i) =>
        ({ type: 'tool_call', id: `t${i}`, name: 'Read', args: '{}', status: 'completed', result: 'ok' }));
    const snapshot = (traceEvents: QaapTranscriptTraceEventDTO[]): QaapAgentMessageWireSnapshot =>
        ({ id: 'a', role: 'agent', content: '', createdAt: 1, traceEvents });

    function countFingerprints(action: () => void): number {
        const exported = traceModel as { fingerprintQaapTraceEvent: typeof traceModel.fingerprintQaapTraceEvent };
        const original = exported.fingerprintQaapTraceEvent;
        let taken = 0;
        exported.fingerprintQaapTraceEvent = event => {
            taken++;
            return original(event);
        };
        try {
            action();
        } finally {
            exported.fingerprintQaapTraceEvent = original;
        }
        return taken;
    }

    it('does not fingerprint the events that are the same objects', () => {
        const added: QaapTranscriptTraceEventDTO = { type: 'assistant_text', id: 'x', content: 'hi', status: 'streaming' };
        expect(countFingerprints(() => {
            expect(computeAgentMessageWireDelta(snapshot(events), snapshot([...events]), 'claude').kind).to.equal('noop');
            expect(computeAgentMessageWireDelta(snapshot(events), snapshot([...events, added]), 'claude')).to.deep.include({ kind: 'append_trace_event', event: added });
        })).to.equal(0);
    });

    it('fingerprints only the event that was replaced', () => {
        const replaced = [...events];
        replaced[100] = { ...replaced[100] as Extract<QaapTranscriptTraceEventDTO, { type: 'tool_call' }>, result: 'ok, done' };
        expect(countFingerprints(() => {
            expect(computeAgentMessageWireDelta(snapshot(events), snapshot(replaced), 'claude'))
                .to.deep.include({ kind: 'patch_trace_event', eventId: 't100', resultAppend: ', done' });
        })).to.be.at.most(4);
    });
});
