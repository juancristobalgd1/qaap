// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { resolveAgentTurnFailureMessage } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { agentModelKey, agentTurnQualifiesForModelFallback, buildAgentModelFallbackChain, freeModelStallEvidence, isOpencodeFreeModelStallLog, resolveNextFallbackAgentModel } from '../common/qaap-agent-model-fallback';
import { resolveQaapAcpBridgePath, resolveQaapAcpSpawnCommand } from './harness/acp/qaap-acp-bridge-launch';
import {
    QAAP_OPENCODE_SILENT_START_TIMEOUT_ENV,
    QAAP_OPENCODE_SILENT_START_TIMEOUT_MS,
    classifyOpencodeStdoutLine,
    formatOpencodeSilentStartLogLine,
    opencodeSilentStartCutApplies,
    resolveOpencodeSilentStartTimeoutMs,
    startOpencodeSilentStartWatch,
} from './qaap-opencode-silent-start-watch';

/** The parts of the ACP bridge module the specs drive: its real translator, so the lines are the ones it writes. */
interface AcpBridgeModule {
    readonly FLAVORS: Readonly<Record<string, object>>;
    readonly AcpStreamTranslator: new (flavor: object) => {
        header(): object[];
        update(update: object, cwd: string): { lines: object[] };
        result(stopReason: string, usage?: object): object[];
    };
}
// The bridge is an ES module with no side effects on import (its entry runs only when executed directly). Its path is
// the package's own resource, resolved at run time, so it cannot be a literal.
// eslint-disable-next-line import/no-dynamic-require
const acpBridge = require(resolveQaapAcpBridgePath()) as AcpBridgeModule;

/** A fresh translator for the OpenCode flavor, as one turn of the bridge uses it. */
function newTranslator(): InstanceType<AcpBridgeModule['AcpStreamTranslator']> {
    return new acpBridge.AcpStreamTranslator(acpBridge.FLAVORS.opencode);
}

/** One stdout line as the bridge writes it: a JSON record and a newline. */
function jsonLine(record: object): string {
    return `${JSON.stringify(record)}\n`;
}

describe('OpenCode silent-start cut', () => {
    let clock: sinon.SinonFakeTimers;
    beforeEach(() => {
        clock = sinon.useFakeTimers();
    });
    afterEach(() => {
        clock.restore();
    });

    function start(overrides: { running?: () => boolean; waiting?: () => boolean; viaAcp?: boolean } = {}): { fired: () => number; watch: ReturnType<typeof startOpencodeSilentStartWatch> } {
        let fired = 0;
        const watch = startOpencodeSilentStartWatch({
            timeoutMs: 180_000,
            viaAcp: overrides.viaAcp ?? false,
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

    describe('ACP bridge stream', () => {
        it('arms: a free OpenCode model that stays silent after the bridge starts is cut', () => {
            const translator = newTranslator();
            const { fired, watch } = start({ viaAcp: true });
            for (const record of translator.header()) {
                watch.pushStdout(jsonLine(record));
            }
            expect(watch.hasSeenEvent()).to.be.false;
            clock.tick(179_999);
            expect(fired()).to.equal(0);
            clock.tick(1);
            expect(fired()).to.equal(1);
        });

        it('the init line the bridge writes at start does not disarm the cut', () => {
            const { watch } = start({ viaAcp: true });
            watch.pushStdout(jsonLine({ type: 'system', subtype: 'init', qaap_transport: 'acp', flavor: 'opencode' }));
            expect(watch.hasSeenEvent()).to.be.false;
        });

        it('the heartbeat of a pending permission keeps the wait without counting as output', () => {
            const { fired, watch } = start({ viaAcp: true });
            const heartbeat = jsonLine({ type: 'system', subtype: 'qaap_heartbeat' });
            for (let beat = 0; beat < 20; beat++) {
                watch.pushStdout(heartbeat);
                clock.tick(15_000);
            }
            expect(fired()).to.equal(0);
            expect(watch.hasSeenEvent()).to.be.false;
            // The approval ends and the beats stop: the silence is measured again from the last beat.
            clock.tick(180_000);
            expect(fired()).to.equal(1);
        });

        it('a warning the bridge writes does not disarm the cut', () => {
            const { fired, watch } = start({ viaAcp: true });
            watch.pushStdout(jsonLine({ type: 'system', subtype: 'qaap_warning', code: 'unpermitted-mutation', detail: 'x' }));
            expect(watch.hasSeenEvent()).to.be.false;
            clock.tick(180_000);
            expect(fired()).to.equal(1);
        });

        it('the first text, reasoning, tool or result record of the turn disarms the cut', () => {
            const cases: ReadonlyArray<[string, (translator: InstanceType<AcpBridgeModule['AcpStreamTranslator']>) => object[]]> = [
                ['text', translator => translator.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hola' } }, '/w').lines],
                ['reasoning', translator => translator.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Pienso' } }, '/w').lines],
                ['tool', translator => translator.update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'bash', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } }, '/w').lines],
                ['result', translator => translator.result('end_turn')],
            ];
            for (const [name, produce] of cases) {
                const translator = newTranslator();
                const { fired, watch } = start({ viaAcp: true });
                for (const record of translator.header()) {
                    watch.pushStdout(jsonLine(record));
                }
                for (const record of produce(translator)) {
                    watch.pushStdout(jsonLine(record));
                }
                expect(watch.hasSeenEvent(), name).to.be.true;
                clock.tick(10 * 60_000);
                expect(fired(), name).to.equal(0);
            }
        });

        it('session updates that write nothing to stdout cannot disarm the cut', () => {
            const translator = newTranslator();
            for (const sessionUpdate of ['plan', 'available_commands_update', 'current_mode_update', 'config_option_update', 'session_info_update', 'user_message_chunk', 'usage_update']) {
                expect(translator.update({ sessionUpdate }, '/w').lines, sessionUpdate).to.deep.equal([]);
            }
        });

        it('classifies by the record type: unknown records prove nothing, and a partial head waits for more', () => {
            expect(classifyOpencodeStdoutLine('{"type":"telemetry"}', true, true)).to.equal('ignored');
            expect(classifyOpencodeStdoutLine('{"type":"sys', false, true)).to.be.undefined;
            expect(classifyOpencodeStdoutLine('{"type":"stream_event","event":{}}', false, true)).to.equal('output');
            expect(classifyOpencodeStdoutLine('{"type":"system","subtype":"qaap_heartbeat"}', true, true)).to.equal('waiting');
            expect(classifyOpencodeStdoutLine('{"type":"system","subtype":"init"}', true, true)).to.equal('ignored');
        });
    });

    describe('native opencode run stream', () => {
        it('keeps its rule: any JSON event on stdout disarms the cut, the first one included', () => {
            expect(classifyOpencodeStdoutLine('{"type":"step_start","timestamp":1}', true, false)).to.equal('output');
            expect(classifyOpencodeStdoutLine('{"type":"system","subtype":"init"}', true, false)).to.equal('output');
        });
    });

    describe('eligibility', () => {
        it('applies to OpenCode on a free model, through its native run', () => {
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/big-pickle', undefined)).to.be.true;
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/mimo-v2.5-free', undefined)).to.be.true;
            expect(opencodeSilentStartCutApplies('OpenCode', 'ling-3.0-flash-fin-free', undefined)).to.be.true;
        });

        it('applies to OpenCode on a free model through the ACP bridge (the OpenCode flavor)', () => {
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/big-pickle', 'opencode')).to.be.true;
        });

        it('does not apply to a paid model, an unknown model or no model, through ACP or not', () => {
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/qwen3.6-plus', undefined)).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/qwen3.6-plus', 'opencode')).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', 'anthropic/claude-sonnet-5-5', 'opencode')).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', undefined, 'opencode')).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', '  ', 'opencode')).to.be.false;
        });

        it('does not apply to other harnesses, even on a free-looking model', () => {
            expect(opencodeSilentStartCutApplies('claude', 'opencode/big-pickle', undefined)).to.be.false;
            expect(opencodeSilentStartCutApplies('pi', 'x-free', undefined)).to.be.false;
        });

        it('does not apply to the other ACP flavors (Copilot, Grok, Antigravity), even on a free-looking model', () => {
            expect(opencodeSilentStartCutApplies('copilot', 'x-free', 'copilot')).to.be.false;
            expect(opencodeSilentStartCutApplies('grok', 'x-free', 'grok')).to.be.false;
            expect(opencodeSilentStartCutApplies('antigravity', 'x-free', 'antigravity')).to.be.false;
            expect(opencodeSilentStartCutApplies('opencode', 'opencode/big-pickle', 'copilot')).to.be.false;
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

    describe('ACP stall through the fallback chain', () => {
        const opencode = (id: string) => ({ provider: 'openai' as const, vendor: 'opencode', modelId: `opencode/${id}` });

        it('a turn the ACP cut settled as failed qualifies, with the bridge init line and the cut in its log', () => {
            // The log the runner writes for a silent ACP run: the bridge's init line, the stop line, then the cut's line.
            const acpLog = [
                JSON.stringify({ type: 'system', subtype: 'init', qaap_transport: 'acp', flavor: 'opencode' }),
                '',
                '[qaap] opencode exited before the turn ended (SIGTERM).',
                formatOpencodeSilentStartLogLine(180_000),
            ].join('\n');
            expect(isOpencodeFreeModelStallLog(acpLog)).to.be.true;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, freeModelStallEvidence())).to.be.true;
            expect(resolveAgentTurnFailureMessage(acpLog, { state: 'failed', agentId: 'opencode' }))
                .to.equal('The free model did not respond within 180s — trying another free model.');
        });

        it('the next free model is picked after the cut, and the ACP command hands it to the bridge', () => {
            const discovered = [opencode('mimo-v2.5-free'), opencode('ling-3.0-flash-fin-free'), opencode('big-pickle'), opencode('claude-sonnet-5')];
            const current = opencode('big-pickle');
            const tried = new Set([agentModelKey(current)!]);
            const chain = buildAgentModelFallbackChain('opencode', current, discovered).map(model => model.modelId);
            expect(chain).to.not.include('opencode/claude-sonnet-5');
            const next = resolveNextFallbackAgentModel('opencode', current, tried, discovered);
            expect(next?.modelId).to.equal('opencode/mimo-v2.5-free');

            const command = `opencode run --format json --print-logs --log-level ERROR --model ${next!.modelId}`;
            const spawn = resolveQaapAcpSpawnCommand({
                flavor: 'opencode',
                taskId: 'task-fallback',
                command,
                env: {},
                quoteShellArg: value => value,
            });
            expect(spawn).to.include('--model opencode/mimo-v2.5-free');
            expect(spawn).to.not.include('--model opencode/big-pickle');
        });
    });
});
