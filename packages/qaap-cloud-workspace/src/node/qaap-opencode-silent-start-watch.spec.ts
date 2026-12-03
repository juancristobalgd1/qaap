// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { resolveAgentTurnFailureMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { agentTurnQualifiesForModelFallback, freeModelStallEvidence, isOpencodeFreeModelStallLog } from '../common/qaap-agent-model-fallback';
import {
    QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV,
    QAAP_OPENCODE_SILENT_START_TIMEOUT_MS,
    formatOpencodeSilentStartLogLine,
    opencodeSilentStartCutApplies,
    resolveOpencodeSilentStartTimeoutMs,
    startOpencodeSilentStartWatch,
} from './qaap-opencode-silent-start-watch';

describe('OpenCode silent-start cut', () => {
    let clock: sinon.SinonFakeTimers;
    beforeEach(() => {
        clock = sinon.useFakeTimers();
    });
    afterEach(() => {
        clock.restore();
    });

    function start(overrides: { running?: () => boolean; waiting?: () => boolean } = {}): { fired: () => number; watch: ReturnType<typeof startOpencodeSilentStartWatch> } {
        let fired = 0;
        const watch = startOpencodeSilentStartWatch({
            timeoutMs: 180_000,
            isRunning: overrides.running ?? (() => true),
            isWaitingForUser: overrides.waiting ?? (() => false),
            onSilent: () => { fired++; },
        });
        return { fired: () => fired, watch };
    }

    describe('watch', () => {
        it('fires when no JSON event arrives within the timeout', () => {
            const { fired } = start();
            clock.tick(179_999);
            expect(fired()).to.equal(0);
            clock.tick(1);
            expect(fired()).to.equal(1);
        });

        it('does not count stderr-style noise on stdout as an event', () => {
            const { fired, watch } = start();
            watch.pushStdout('retrying in 30s\n');
            clock.tick(180_000);
            expect(fired()).to.equal(1);
        });

        it('does not fire once an event arrived, even if the run then goes silent', () => {
            const { fired, watch } = start();
            watch.pushStdout('{"type":"step_start","timestamp":1}\n');
            expect(watch.hasSeenEvent()).to.be.true;
            clock.tick(10 * 60_000);
            expect(fired()).to.equal(0);
        });

        it('reads an event whose line is split across chunks', () => {
            const { fired, watch } = start();
            watch.pushStdout('  \n');
            clock.tick(60_000);
            watch.pushStdout('{"type":"te');
            clock.tick(10 * 60_000);
            expect(fired()).to.equal(0);
        });

        it('does not fire for a task that is no longer running (stopped by the user)', () => {
            let running = true;
            const { fired } = start({ running: () => running });
            running = false;
            clock.tick(180_000);
            expect(fired()).to.equal(0);
        });

        it('keeps waiting while the turn waits for an approval, then fires when the wait ends', () => {
            let waiting = true;
            const { fired } = start({ waiting: () => waiting });
            clock.tick(180_000);
            expect(fired()).to.equal(0);
            waiting = false;
            clock.tick(180_000);
            expect(fired()).to.equal(1);
        });

        it('stop() cancels the cut', () => {
            const { fired, watch } = start();
            watch.stop();
            clock.tick(10 * 60_000);
            expect(fired()).to.equal(0);
        });
    });

    describe('eligibility', () => {
        it('applies to OpenCode on a free model', () => {
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/big-pickle', false)).to.be.true;
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/mimo-v2.5-free', false)).to.be.true;
            expect(opencodeSilentStartCutApplies('OpenCode', 'ling-3.0-flash-fin-free', false)).to.be.true;
        });

        it('does not apply to a paid model, an unknown model or no model', () => {
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/qwen3.6-plus', false)).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', 'anthropic/claude-sonnet-5-5', false)).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', undefined, false)).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', '  ', false)).to.be.false;
        });

        it('does not apply to other harnesses, even on a free-looking model, nor through ACP', () => {
            expect(opencodeSilentStartCutApplies('claude', 'opencode/big-pickle', false)).to.be.false;
            expect(opencodeSilentStartCutApplies('pi', 'x-free', false)).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/big-pickle', true)).to.be.false;
        });
    });

    describe('timeout resolution', () => {
        it('defaults to 3 minutes', () => {
            expect(resolveOpencodeSilentStartTimeoutMs({})).to.equal(QAAP_OPENCODE_SILENT_START_TIMEOUT_MS);
            expect(QAAP_OPENCODE_SILENT_START_TIMEOUT_MS).to.equal(180_000);
        });

        it('takes a millisecond override, clamps it to one second, and 0 turns the cut off', () => {
            expect(resolveOpencodeSilentStartTimeoutMs({ [QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV]: '45000' })).to.equal(45_000);
            expect(resolveOpencodeSilentStartTimeoutMs({ [QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV]: '5' })).to.equal(1000);
            expect(resolveOpencodeSilentStartTimeoutMs({ [QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV]: '0' })).to.equal(undefined);
        });

        it('ignores a junk override', () => {
            expect(resolveOpencodeSilentStartTimeoutMs({ [QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV]: 'soon' })).to.equal(QAAP_OPENCODE_SILENT_START_TIMEOUT_MS);
            expect(resolveOpencodeSilentStartTimeoutMs({ [QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV]: '-5' })).to.equal(QAAP_OPENCODE_SILENT_START_TIMEOUT_MS);
        });
    });

    describe('settled turn', () => {
        const log = formatOpencodeSilentStartLogLine(180_000);

        it('qualifies for the next free model when it settles failed with no output', () => {
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, { content: '' })).to.be.true;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, undefined)).to.be.true;
        });

        it('never qualifies once the user stopped it or it was interrupted', () => {
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'cancelled' }, { content: '' })).to.be.false;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'interrupted' }, { content: '' })).to.be.false;
        });

        it('explains itself with a clear notice, not an account-level failure', () => {
            expect(resolveAgentTurnFailureMessage(log, { state: 'failed', agentId: 'opencode' }))
                .to.equal('The free model did not respond within 180s — trying another free model.');
        });

        const stderrChatter = 'retrying in 30s (attempt 2)\nretrying in 60s (attempt 3)\n';
        const stalledLog = `${stderrChatter}${log}`;

        it('recognises the cut in a log that also carries the CLI retry chatter, and only that cut', () => {
            expect(isOpencodeFreeModelStallLog(stalledLog)).to.be.true;
            expect(isOpencodeFreeModelStallLog(stderrChatter)).to.be.false;
            expect(isOpencodeFreeModelStallLog(undefined)).to.be.false;
        });

        it('a stalled turn qualifies for the next free model even with retry chatter in its log', () => {
            // The backfill reads the chatter as text; the stall evidence says "no answer", which is what happened.
            const backfilledChatter = { content: 'retrying in 30s (attempt 2)', segments: [{ type: 'text', content: 'retrying in 30s (attempt 2)' }] };
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, backfilledChatter)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, freeModelStallEvidence())).to.be.true;
        });

        it('says no other free model could take the turn once the chain is exhausted', () => {
            expect(resolveAgentTurnFailureMessage(stalledLog, { state: 'failed', agentId: 'opencode', freeModelsExhausted: true }))
                .to.equal('The free model did not respond within 180s, and no other free model could take the turn. Pick another model to continue.');
        });
    });
});
