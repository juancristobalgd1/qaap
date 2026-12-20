// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QaapDeviceError,
    QaapDeviceFlowRequest,
    QaapDeviceFlowStep
} from './qaap-device-protocol';
import {
    QAAP_DEVICE_FLOW_BATCH_BUDGET_MS,
    QAAP_DEVICE_FLOW_BATCH_MAX_STEPS,
    QaapDeviceBatchStep,
    QaapDeviceFlowSegment,
    buildQaapDeviceFlowPlan,
    filterSnapshotNodes,
    listedSnapshotNodes,
    normalizeSelectorTerms,
    parseQaapDeviceFindRequest,
    parseQaapDeviceFlowRequest,
    qaapDeviceBatchStepCostMs,
    qaapDeviceTree,
    readQaapBatchOutput
} from './qaap-device-flow';

function flow(steps: QaapDeviceFlowStep[], extra: Partial<QaapDeviceFlowRequest> = {}): QaapDeviceFlowRequest {
    return { steps, ...extra };
}

function batchOf(segments: QaapDeviceFlowSegment[]): QaapDeviceBatchStep[][] {
    return segments.filter((segment): segment is Extract<QaapDeviceFlowSegment, { kind: 'batch' }> => segment.kind === 'batch')
        .map(segment => segment.steps);
}

function allBatchSteps(segments: QaapDeviceFlowSegment[]): QaapDeviceBatchStep[] {
    return batchOf(segments).flat();
}

function invalidMessage(action: () => unknown): string {
    try {
        action();
    } catch (error) {
        expect(error).to.be.instanceOf(QaapDeviceError);
        expect((error as QaapDeviceError).code).to.equal('invalid');
        return (error as QaapDeviceError).message;
    }
    throw new Error('expected the call to be refused');
}

describe('buildQaapDeviceFlowPlan', () => {

    it('maps open to open with snapshot false and drops the settle fields', () => {
        const plan = buildQaapDeviceFlowPlan(flow([{ op: 'open', app: 'com.apple.Preferences' }], { includeTree: false }));
        expect(allBatchSteps(plan)).to.deep.equal([
            { stepIndex: 0, command: 'open', input: { app: 'com.apple.Preferences', snapshot: false } }
        ]);
    });

    it('passes relaunch on open only when asked, and refuses it on other ops', () => {
        const plan = buildQaapDeviceFlowPlan(flow([{ op: 'open', app: 'com.apple.Preferences', relaunch: true }], { includeTree: false }));
        expect(allBatchSteps(plan)).to.deep.equal([
            { stepIndex: 0, command: 'open', input: { app: 'com.apple.Preferences', snapshot: false, relaunch: true } }
        ]);
        expect(() => buildQaapDeviceFlowPlan(flow([{ op: 'tap', target: 'General', relaunch: true }]))).to.throw();
    });

    it('maps tap by target to press with settle and the 2 s settle deadline', () => {
        const plan = buildQaapDeviceFlowPlan(flow([{ op: 'tap', target: 'General' }], { includeTree: false }));
        expect(allBatchSteps(plan)[0].input).to.deep.equal({ selector: 'text="General"', settle: true, timeoutMs: 2000 });
        expect(allBatchSteps(plan)[0].command).to.equal('press');
    });

    it('turns an @eN selector into a ref and passes other selectors as given', () => {
        const plan = buildQaapDeviceFlowPlan(flow([
            { op: 'tap', selector: '@e7' },
            { op: 'tap', selector: 'label="Wi-Fi" role=button' }
        ], { includeTree: false, settle: false }));
        const steps = allBatchSteps(plan);
        expect(steps[0].input).to.deep.equal({ ref: '@e7', settle: false });
        expect(steps[1].input).to.deep.equal({ selector: 'label="Wi-Fi" role=button', settle: false });
    });

    it('maps fill to fill with the text, keeping an empty text (clears the field)', () => {
        const plan = buildQaapDeviceFlowPlan(flow([{ op: 'fill', target: 'Search', text: '' }], { includeTree: false }));
        expect(allBatchSteps(plan)[0]).to.deep.equal({
            stepIndex: 0,
            command: 'fill',
            input: { selector: 'text="Search"', text: '', settle: true, timeoutMs: 2000 }
        });
    });

    it('maps type, key and back', () => {
        const plan = buildQaapDeviceFlowPlan(flow([
            { op: 'type', text: 'qa@example.com' },
            { op: 'key', key: 'dismiss' },
            { op: 'back' }
        ], { includeTree: false }));
        expect(allBatchSteps(plan).map(step => [step.command, step.input])).to.deep.equal([
            ['type', { text: 'qa@example.com' }],
            ['keyboard', { action: 'dismiss' }],
            ['back', { settle: true, timeoutMs: 2000 }]
        ]);
    });

    it('maps scroll with its direction and an until text', () => {
        const plan = buildQaapDeviceFlowPlan(flow([{ op: 'scroll', direction: 'down', until: 'Privacy' }], { includeTree: false, settle: false }));
        expect(allBatchSteps(plan)[0]).to.deep.equal({
            stepIndex: 0,
            command: 'scroll',
            input: { direction: 'down', until: 'text="Privacy"', settle: false }
        });
    });

    it('maps wait by text, by target and by absence, with the 4 s default', () => {
        const plan = buildQaapDeviceFlowPlan(flow([
            { op: 'wait', text: 'Ready' },
            { op: 'wait', target: 'Spinner', timeoutMs: 9000 },
            { op: 'wait', target: 'Spinner', absent: true }
        ], { includeTree: false }));
        expect(allBatchSteps(plan).map(step => [step.command, step.input])).to.deep.equal([
            ['wait', { text: 'Ready', timeoutMs: 4000 }],
            ['wait', { selector: 'text="Spinner"', timeoutMs: 9000 }],
            ['wait', { absent: 'text="Spinner"', timeoutMs: 4000 }]
        ]);
    });

    it('maps assert without a state to a polled wait with the 2.5 s default, and assert with a state to is', () => {
        const plan = buildQaapDeviceFlowPlan(flow([
            { op: 'assert', text: 'Saved' },
            { op: 'assert', target: 'Wi-Fi', state: 'selected' }
        ], { includeTree: false }));
        expect(allBatchSteps(plan).map(step => [step.command, step.input])).to.deep.equal([
            ['wait', { text: 'Saved', timeoutMs: 2500 }],
            ['is', { predicate: 'selected', selector: 'text="Wi-Fi"' }]
        ]);
    });

    it('sends coordinate taps, swipes, home and plain sleeps natively', () => {
        const plan = buildQaapDeviceFlowPlan(flow([
            { op: 'tap', x: 0.5, y: 0.25 },
            { op: 'swipe', x: 0.5, y: 0.8, x2: 0.5, y2: 0.2 },
            { op: 'home' },
            { op: 'wait', waitMs: 800 },
            { op: 'wait' }
        ], { includeTree: false }));
        expect(plan).to.deep.equal([
            { kind: 'native', stepIndex: 0, input: { op: 'tap', x: 0.5, y: 0.25 } },
            { kind: 'native', stepIndex: 1, input: { op: 'swipe', x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, durationMs: 250 } },
            { kind: 'native', stepIndex: 2, input: { op: 'home' } },
            { kind: 'native', stepIndex: 3, input: { op: 'sleep', ms: 800 } },
            { kind: 'native', stepIndex: 4, input: { op: 'sleep', ms: 300 } }
        ]);
    });

    it('splits batches around native steps and keeps the step index of each batch step', () => {
        const plan = buildQaapDeviceFlowPlan(flow([
            { op: 'tap', target: 'A' },
            { op: 'tap', x: 0.1, y: 0.1 },
            { op: 'type', text: 'b' }
        ], { includeTree: false }));
        expect(plan.map(segment => segment.kind)).to.deep.equal(['batch', 'native', 'batch']);
        expect(batchOf(plan)[0].map(step => step.stepIndex)).to.deep.equal([0]);
        expect(batchOf(plan)[1].map(step => step.stepIndex)).to.deep.equal([2]);
    });

    it('cuts a batch longer than 12 steps into several batches', () => {
        const steps: QaapDeviceFlowStep[] = Array.from({ length: 30 }, (_, index) => ({ op: 'type', text: `t${index}` }));
        const plan = buildQaapDeviceFlowPlan(flow(steps, { includeTree: false }));
        const batches = batchOf(plan);
        expect(batches.map(batch => batch.length)).to.deep.equal([12, 12, 6]);
        expect(QAAP_DEVICE_FLOW_BATCH_MAX_STEPS).to.equal(12);
    });

    it('appends a snapshot -i to the last batch, or starts a new batch when that batch is full', () => {
        const withTree = buildQaapDeviceFlowPlan(flow([{ op: 'type', text: 'x' }]));
        expect(allBatchSteps(withTree).map(step => [step.command, step.input])).to.deep.equal([
            ['type', { text: 'x' }],
            ['snapshot', { interactiveOnly: true }]
        ]);
        const fullBatch = buildQaapDeviceFlowPlan(flow(Array.from({ length: 12 }, () => ({ op: 'type' as const, text: 'x' }))));
        expect(batchOf(fullBatch).map(batch => batch.length)).to.deep.equal([12, 1]);
        expect(batchOf(fullBatch)[1][0].command).to.equal('snapshot');
    });

    it('adds the snapshot after a native last step, and not at all when includeTree is false', () => {
        const afterNative = buildQaapDeviceFlowPlan(flow([{ op: 'home' }]));
        expect(afterNative.map(segment => segment.kind)).to.deep.equal(['native', 'batch']);
        expect(allBatchSteps(afterNative)[0].command).to.equal('snapshot');
        const noTree = buildQaapDeviceFlowPlan(flow([{ op: 'type', text: 'x' }], { includeTree: false }));
        expect(allBatchSteps(noTree).map(step => step.command)).to.deep.equal(['type']);
    });

    it('escapes backslashes and double quotes in a target', () => {
        const plan = buildQaapDeviceFlowPlan(flow([{ op: 'tap', target: 'Say "hi" \\ now' }], { includeTree: false }));
        expect(allBatchSteps(plan)[0].input.selector).to.equal('text="Say \\"hi\\" \\\\ now"');
    });

    it('builds every batch input from an allowlist: no agent field reaches agent-device', () => {
        const steps: QaapDeviceFlowStep[] = [
            { op: 'open', app: 'Settings' },
            { op: 'tap', target: 'General' },
            { op: 'fill', target: 'Name', text: 'x' },
            { op: 'type', text: 'y' },
            { op: 'key', key: 'enter' },
            { op: 'scroll', direction: 'up' },
            { op: 'back' },
            { op: 'wait', text: 'z' },
            { op: 'assert', text: 'z', state: 'focused' }
        ];
        const allowedKeys: Record<string, string[]> = {
            open: ['app', 'snapshot'],
            press: ['selector', 'settle', 'timeoutMs'],
            fill: ['selector', 'text', 'settle', 'timeoutMs'],
            type: ['text'],
            keyboard: ['action'],
            scroll: ['direction', 'settle', 'timeoutMs'],
            back: ['settle', 'timeoutMs'],
            wait: ['text', 'timeoutMs'],
            is: ['predicate', 'selector'],
            snapshot: ['interactiveOnly']
        };
        const batch = allBatchSteps(buildQaapDeviceFlowPlan(flow(steps)));
        for (const step of batch) {
            expect(Object.keys(allowedKeys)).to.include(step.command);
            expect(Object.keys(step.input).every(key => allowedKeys[step.command].includes(key))).to.equal(true);
        }
    });

    it('refuses a step that does not describe one action', () => {
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'tap', x: 0.5 }])))).to.contain('y');
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'tap', target: 'A', x: 0.5, y: 0.5 }])))).to.contain('not both');
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'fill', target: 'A' }])))).to.contain('text');
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'scroll' }])))).to.contain('direction');
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'wait', absent: true }])))).to.contain('absent');
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'assert', text: 'a', absent: true, state: 'checked' }])))).to.contain('cannot');
    });

    it('refuses a field that does not apply to the op', () => {
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'tap', target: 'A', direction: 'up' }])))).to.contain('direction');
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'back', text: 'x' }])))).to.contain('text');
    });

    it('refuses more than 30 steps and an empty flow', () => {
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([])))).to.contain('steps');
        const tooMany: QaapDeviceFlowStep[] = Array.from({ length: 31 }, () => ({ op: 'back' as const }));
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow(tooMany)))).to.contain('steps');
    });

    it('refuses a selector or target that spans lines', () => {
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'tap', selector: 'label="a"\nb' }])))).to.contain('one');
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'tap', target: 'a\rb' }])))).to.contain('one');
    });

    it('auto-quotes unquoted multi-word values in key=value selectors and filters noisy layout chrome from snapshots', () => {
        expect(normalizeSelectorTerms('role=cell text=Añadir a pantalla de inicio')).to.equal('role=cell text="Añadir a pantalla de inicio"');
        expect(normalizeSelectorTerms('text=Añadir a pantalla de inicio')).to.equal('text="Añadir a pantalla de inicio"');
        expect(normalizeSelectorTerms('role=button text="Already quoted"')).to.equal('role=button text="Already quoted"');
        expect(normalizeSelectorTerms('text="Show role=button now"')).to.equal('text="Show role=button now"');
        expect(normalizeSelectorTerms('text="Say \\"role=button\\" now" label=Next item')).to.equal('text="Say \\"role=button\\" now" label="Next item"');
        expect(normalizeSelectorTerms('text=Don\'t continue role=button')).to.equal('text="Don\'t continue" role=button');
        expect(normalizeSelectorTerms('@e53')).to.equal('@e53');

        const plan = buildQaapDeviceFlowPlan(flow([{ op: 'tap', selector: 'role=cell text=Añadir a pantalla de inicio' }], { includeTree: false }));
        expect(plan[0].kind).to.equal('batch');
        if (plan[0].kind === 'batch') {
            expect(plan[0].steps[0].input.selector).to.equal('role=cell text="Añadir a pantalla de inicio"');
        }

        const listed = listedSnapshotNodes({
            nodes: [
                { ref: 'e1', kind: 'other', label: 'Padding-Left', hittable: true },
                { ref: 'e2', kind: 'other', label: 'Barra de desplazamiento vertical, 1 página', hittable: true },
                { ref: 'e3', kind: 'image', label: 'AdditionalDimmingOverlay', hittable: true },
                { ref: 'e4', kind: 'cell', label: 'Añadir a pantalla de inicio', hittable: true }
            ]
        });
        expect(listed.map(node => node.ref)).to.deep.equal(['e4']);
    });
});

describe('parseQaapDeviceFlowRequest', () => {

    it('keeps only the known fields of a valid body', () => {
        const parsed = parseQaapDeviceFlowRequest({
            deviceId: 'ABC',
            steps: [{ op: 'tap', target: 'General', timeoutMs: undefined }],
            settle: false
        });
        expect(parsed).to.deep.equal({ deviceId: 'ABC', steps: [{ op: 'tap', target: 'General' }], settle: false });
    });

    it('refuses unknown top-level and step fields', () => {
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'back' }], udid: 'x' })).to.throw(QaapDeviceError, 'udid');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'tap', target: 'a', session: 'x' }] })).to.throw(QaapDeviceError, 'session');
    });

    it('refuses an app that has a slash or a colon, or a path or URL', () => {
        for (const app of ['/Applications/Settings.app', 'file:///x', 'https://a.b', 'com.apple:Settings', 'a/b']) {
            expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'open', app }] })).to.throw(QaapDeviceError, 'app');
        }
        expect(parseQaapDeviceFlowRequest({ steps: [{ op: 'open', app: 'Qaaq Demo_App-1.2' }] }).steps[0].app).to.equal('Qaaq Demo_App-1.2');
    });

    it('enforces the ranges', () => {
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'tap', x: 1.5, y: 0 }] })).to.throw(QaapDeviceError, 'x');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'wait', waitMs: 6000 }] })).to.throw(QaapDeviceError, 'waitMs');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'wait', text: 'a', timeoutMs: 50 }] })).to.throw(QaapDeviceError, 'timeoutMs');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'type', text: 'a'.repeat(2001) }] })).to.throw(QaapDeviceError, 'text');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'tap', target: 'a' }], settle: 'yes' })).to.throw(QaapDeviceError, 'settle');
    });

    it('refuses an unknown op, key, direction and state (enabled is not an agent-device predicate)', () => {
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'batch' }] })).to.throw(QaapDeviceError, 'op');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'key', key: 'escape' }] })).to.throw(QaapDeviceError, 'key');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'scroll', direction: 'top' }] })).to.throw(QaapDeviceError, 'direction');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'assert', target: 'a', state: 'enabled' }] })).to.throw(QaapDeviceError, 'state');
    });

    it('refuses a missing steps array and more than 30 steps', () => {
        expect(() => parseQaapDeviceFlowRequest({})).to.throw(QaapDeviceError, 'steps');
        expect(() => parseQaapDeviceFlowRequest({ steps: Array.from({ length: 31 }, () => ({ op: 'back' })) })).to.throw(QaapDeviceError, 'steps');
    });
});

describe('parseQaapDeviceFindRequest', () => {

    it('defaults the limit to 40 and refuses unknown fields and bad roles', () => {
        expect(parseQaapDeviceFindRequest({ query: 'Wi-Fi' })).to.deep.equal({ query: 'Wi-Fi', limit: 40 });
        expect(() => parseQaapDeviceFindRequest({ query: 'x', bundle: 'y' })).to.throw(QaapDeviceError, 'bundle');
        expect(() => parseQaapDeviceFindRequest({ role: 'button; rm' })).to.throw(QaapDeviceError, 'role');
        expect(() => parseQaapDeviceFindRequest({ limit: 101 })).to.throw(QaapDeviceError, 'limit');
    });
});

describe('readQaapBatchOutput', () => {

    it('reads a successful batch into per-step results', () => {
        const readout = readQaapBatchOutput({
            success: true,
            data: {
                results: [
                    { step: 1, command: 'press', ok: true, data: { message: 'Tapped label=General (201, 424)' }, durationMs: 120 },
                    { step: 2, command: 'wait', ok: true, data: { waitedMs: 340 }, durationMs: 340 }
                ]
            }
        }, 'fallback');
        expect(readout.failure).to.equal(undefined);
        expect(readout.results.map(result => result.durationMs)).to.deep.equal([120, 340]);
        expect(readout.results[0].data.message).to.equal('Tapped label=General (201, 424)');
    });

    it('reads a failed batch: the error message and the steps that ran from details', () => {
        const readout = readQaapBatchOutput({
            success: false,
            error: {
                code: 'SELECTOR_NOT_FOUND',
                message: 'No element matched text="Privacy".',
                details: { results: [{ step: 1, command: 'press', ok: true, data: {}, durationMs: 9 }] }
            }
        }, 'fallback');
        expect(readout.failure).to.equal('No element matched text="Privacy".');
        expect(readout.results).to.have.length(1);
    });

    it('falls back to the text of a non-JSON response', () => {
        expect(readQaapBatchOutput(undefined, 'boom').failure).to.equal('boom');
    });
});

describe('snapshot tree', () => {

    const node = (ref: string, kind: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
        ref, kind, hittable: true, rect: { x: 0, y: 0, width: 1, height: 1 }, ...extra
    });

    it('skips iOS scroll indicators (other nodes whose value is a percentage)', () => {
        const nodes = listedSnapshotNodes({
            nodes: [
                node('e18', 'other', { label: 'Barra de desplazamiento vertical, 2 páginas', value: '0\u00a0%' }),
                node('e19', 'other', { label: 'Vertical scroll bar, 2 pages', value: '100%' }),
                node('e7', 'cell', { label: 'Versión de iOS, 26.2' })
            ]
        });
        expect(nodes.map(n => n.ref)).to.deep.equal(['e7']);
    });

    it('lists labelled nodes in the compact format and skips unlabelled and unhittable other nodes', () => {
        const nodes = listedSnapshotNodes({
            nodes: [
                node('e7', 'cell', { label: 'Versión de iOS, 26.2' }),
                node('e8', 'other', { label: 'Barra de desplazamiento', hittable: false }),
                node('e9', 'other', {}),
                node('e10', 'switch', { identifier: 'wifi', value: '1' })
            ]
        });
        expect(nodes.map(item => item.ref)).to.deep.equal(['e7', 'e10']);
        expect(qaapDeviceTree(nodes).lines).to.deep.equal([
            '@e7 [cell] "Versión de iOS, 26.2"',
            '@e10 [switch] "wifi" [value:"1"]'
        ]);
    });

    it('truncates the tree at 60 lines and says so', () => {
        const many = Array.from({ length: 65 }, (_, index) => node(`e${index}`, 'button', { label: `B${index}` }));
        const tree = qaapDeviceTree(listedSnapshotNodes({ nodes: many }));
        expect(tree.lines).to.have.length(60);
        expect(tree.truncated).to.equal(true);
    });

    it('finds by case-insensitive text over label, value and identifier, and by exact kind', () => {
        const nodes = listedSnapshotNodes({
            nodes: [
                node('e1', 'button', { label: 'General' }),
                node('e2', 'cell', { label: 'Wi-Fi', value: 'Casa' }),
                node('e3', 'button', { identifier: 'general-tab' })
            ]
        });
        expect(filterSnapshotNodes(nodes, { query: 'GENERAL', limit: 40 }).map(item => item.ref)).to.deep.equal(['e1', 'e3']);
        expect(filterSnapshotNodes(nodes, { query: 'casa', limit: 40 }).map(item => item.ref)).to.deep.equal(['e2']);
        expect(filterSnapshotNodes(nodes, { role: 'button', limit: 40 }).map(item => item.ref)).to.deep.equal(['e1', 'e3']);
    });
});

describe('flow batch budget and empty text', () => {

    it('estimates a settling press at 3 s, a wait at its timeout, an open at 15 s and everything else at 1 s', () => {
        expect(qaapDeviceBatchStepCostMs('press', { settle: true, timeoutMs: 2000 })).to.equal(3000);
        expect(qaapDeviceBatchStepCostMs('press', {})).to.equal(1000);
        expect(qaapDeviceBatchStepCostMs('wait', { text: 'x', timeoutMs: 4000 })).to.equal(4000);
        expect(qaapDeviceBatchStepCostMs('open', { app: 'Settings' })).to.equal(15000);
        expect(qaapDeviceBatchStepCostMs('type', { text: 'x' })).to.equal(1000);
        expect(QAAP_DEVICE_FLOW_BATCH_BUDGET_MS).to.equal(45000);
    });

    it('fits up to 12 settling taps (12 x 3 s = 36 s <= 45 s) in a single batch', () => {
        const steps: QaapDeviceFlowStep[] = Array.from({ length: 13 }, () => ({ op: 'tap', target: 'A' }));
        const batches = batchOf(buildQaapDeviceFlowPlan(flow(steps, { includeTree: false })));
        expect(batches.map(batch => batch.length)).to.deep.equal([12, 1]);
    });

    it('accepts optional platform on flow and find requests', () => {
        expect(parseQaapDeviceFlowRequest({ platform: 'ios', steps: [{ op: 'home' }] })).to.deep.equal({
            platform: 'ios',
            steps: [{ op: 'home' }]
        });
        expect(parseQaapDeviceFindRequest({ platform: 'android', query: 'Save' })).to.deep.equal({
            platform: 'android',
            query: 'Save',
            limit: 40
        });
        expect(() => parseQaapDeviceFlowRequest({ platform: 'web', steps: [{ op: 'home' }] })).to.throw(QaapDeviceError, 'platform');
    });

    it('closes a batch of 15 s waits at 3 steps (3 x 15 s = 45 s)', () => {
        const steps: QaapDeviceFlowStep[] = Array.from({ length: 5 }, () => ({ op: 'wait', text: 'x', timeoutMs: 15000 }));
        const batches = batchOf(buildQaapDeviceFlowPlan(flow(steps, { includeTree: false })));
        expect(batches.map(batch => batch.length)).to.deep.equal([3, 2]);
    });

    it('refuses empty text on wait and assert, at the parser and at the plan', () => {
        expect(invalidMessage(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'wait', text: '' }] }))).to.contain('must not be empty');
        expect(invalidMessage(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'assert', text: '' }] }))).to.contain('must not be empty');
        expect(invalidMessage(() => buildQaapDeviceFlowPlan(flow([{ op: 'wait', text: '' }])))).to.contain('non-empty');
    });

    it('accepts empty text on fill, which clears the field, at the parser and at the plan', () => {
        const parsed = parseQaapDeviceFlowRequest({ steps: [{ op: 'fill', target: 'Name', text: '' }] });
        expect(parsed.steps[0].text).to.equal('');
        const plan = buildQaapDeviceFlowPlan(flow([...parsed.steps], { includeTree: false }));
        expect(allBatchSteps(plan)[0].input.text).to.equal('');
    });

    it('parses and plans openUrl as a native flow step and rejects unsafe URLs', () => {
        const parsed = parseQaapDeviceFlowRequest({
            steps: [
                { op: 'openUrl', url: 'myapp://checkout/42?tab=pay' },
                { op: 'wait', target: 'Pay now' }
            ]
        });
        expect(parsed.steps[0]).to.deep.equal({ op: 'openUrl', url: 'myapp://checkout/42?tab=pay' });
        const segments = buildQaapDeviceFlowPlan(parsed);
        expect(segments[0]).to.deep.equal({
            kind: 'native',
            stepIndex: 0,
            input: { op: 'openUrl', url: 'myapp://checkout/42?tab=pay' }
        });
        expect(segments[1].kind).to.equal('batch');

        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'openUrl', url: 'not-a-url' }] })).to.throw(QaapDeviceError, 'url');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'openUrl', url: 'https://example.com/a b' }] })).to.throw(QaapDeviceError, 'url');
        expect(() => parseQaapDeviceFlowRequest({ steps: [{ op: 'openUrl', url: 'https://example.com/\n' }] })).to.throw(QaapDeviceError, 'url');
        expect(() => buildQaapDeviceFlowPlan(flow([{ op: 'openUrl' }]))).to.throw(QaapDeviceError, 'openUrl');
    });
});
