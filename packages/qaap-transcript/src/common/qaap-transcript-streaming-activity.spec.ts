// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { resolveTranscriptStreamingActivityFromSegments } from './qaap-transcript-streaming-activity';

describe('qaap-transcript-streaming-activity', () => {

    it('returns stall state when requested', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([{ type: 'thinking', content: 'hmm' }], { stalled: true, stallTitle: 'Slow' });
        expect(view.kind).to.equal('stall');
        expect(view.title).to.equal('Slow');
    });

    it('says the agent is still starting when it stalls before any output', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([], { stalled: true, stallTitle: 'Slow' });
        expect(view.kind).to.equal('stall');
        expect(view.title).to.equal('Still starting the agent');
    });

    it('shows "Starting the agent" instead of "Planning next moves" before the first output', () => {
        expect(resolveTranscriptStreamingActivityFromSegments([]).title).to.equal('Starting the agent');
        expect(resolveTranscriptStreamingActivityFromSegments([{ type: 'thinking', content: '' }]).title).to.equal('Planning next moves');
    });

    it('returns timeout state when requested', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([], { timedOut: true });
        expect(view.kind).to.equal('timeout');
        expect(view.title).to.equal('The agent didn’t respond in time');
    });

    it('prefers the active unfinished tool', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([
            { type: 'tool', name: 'read_file', args: '{"path":"src/a.ts"}', finished: true, toolUseId: '1' },
            { type: 'tool', name: 'edit_file', args: '{"path":"src/b.ts"}', finished: false, toolUseId: '2' },
        ]);
        expect(view.kind).to.equal('editing');
        expect(view.title).to.match(/edit/i);
    });

    it('returns writing when answer text is present', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([
            { type: 'tool', name: 'read_file', args: '{}', finished: true, toolUseId: '1' },
            { type: 'text', content: 'Done' },
        ]);
        expect(view.kind).to.equal('writing');
    });

    it('returns planning during thinking-only segments', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([
            { type: 'thinking', content: 'planning' },
        ]);
        expect(view.kind).to.equal('planning');
    });

    it('surfaces the latest thinking text as the detail during the thinking phase', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([
            { type: 'thinking', content: 'First I will read the router\n\nconfig.' },
        ]);
        expect(view.kind).to.equal('planning');
        // Whitespace collapsed to a single clean line.
        expect(view.detail).to.equal('First I will read the router config.');
    });

    it('truncates a long thinking snippet at a word boundary with an ellipsis', () => {
        const long = 'I need to trace how the authentication middleware validates the incoming session token before the request reaches the handler';
        const view = resolveTranscriptStreamingActivityFromSegments([{ type: 'thinking', content: long }]);
        expect(view.detail.length).to.be.at.most(97);
        expect(view.detail.endsWith('…')).to.equal(true);
        expect(view.detail).to.not.contain('  ');
    });
});

describe('qaap-transcript-streaming-activity provider retry and slow start', () => {
    it('shows the provider retry attempt in place of the starting label', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([], {
            providerRetry: { attempt: 1, maxAttempts: 3 },
        });
        expect(view.kind).to.equal('retry');
        expect(view.title).to.contain('retrying (1/3)');
    });

    it('says the model has not responded yet, with actionable options, and keeps the turn running', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([], { slowFirstOutput: true });
        expect(view.kind).to.equal('slow-start');
        expect(view.title).to.contain('hasn’t responded yet');
        expect(view.detail).to.contain('pick another model');
    });

    it('keeps the plain starting label when no slow-start or retry is reported', () => {
        expect(resolveTranscriptStreamingActivityFromSegments([]).title).to.equal('Starting the agent');
    });

    it('says "Preparing the response" for text-only output with no tool run yet', () => {
        expect(resolveTranscriptStreamingActivityFromSegments([{ type: 'text', content: 'Voy a' }]).title).to.equal('Preparing the response');
    });

    it('says "Working" once a finished tool is followed by more text, not "Preparing the response"', () => {
        const view = resolveTranscriptStreamingActivityFromSegments([
            { type: 'text', content: 'Checklist: inspección.' },
            { type: 'tool', name: 'read_file', args: '{"path":"src/a.ts"}', finished: true, toolUseId: '1' },
            { type: 'text', content: 'Crear src/math.js' },
        ]);
        expect(view.kind).to.equal('writing');
        expect(view.title).to.equal('Working');
    });

    it('names what a waiting turn waits for, even when it looks stalled', () => {
        const waiting = (waitingFor: 'plan' | 'project' | 'server', limit?: number): string[] => {
            const view = resolveTranscriptStreamingActivityFromSegments([], {
                stalled: true, timedOut: true, turnPhase: { kind: 'waiting', status: 'queued', attempt: 0, maxAttempts: 0, startedAt: 0, waitingFor, limit },
            });
            return [view.kind, view.title, view.detail];
        };
        expect(waiting('plan', 1)).to.deep.equal(['waiting', 'Waiting for your other task to finish', 'your plan runs 1 agent at a time']);
        expect(waiting('plan', 2)[2]).to.equal('your plan runs 2 agents at a time');
        expect(waiting('project')[1]).to.equal('Waiting for another task in this project');
        expect(waiting('server')[1]).to.equal('Waiting for a free place on the server');
    });
});
