// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { buildMobileExecutionEvents } from './mobile-execution-event-builder';
import { formatMobileEventSummary, resolveMobileToolGroupState } from './mobile-execution-event-fingerprint';
import { createMobileToolGroupElement } from './mobile-execution-event-renderer';
import { tryPatchMobileExecutionEventTimeline } from './mobile-execution-timeline-patcher';
import { createMobileExecutionEventTimeline } from './qaap-execution-event-timeline';

/**
 * OpenCode + "Ask before changes": the user denied a write and the agent said nothing was written, yet the expanded
 * trace showed "Update 1 file · Completed" (second external QA, Dec 2026). A refused call never ran: its row says so,
 * and it is left out of the file count.
 */
describe('mobile execution trace: refused tool calls', () => {
    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    const OPENCODE_DENIAL = 'The user rejected permission to use this specific tool call. You may try again with different parameters.';

    function edit(id: string, file: string, result: string | undefined, finished = true): QaapAgentMessageSegmentDTO {
        return {
            type: 'tool',
            toolUseId: id,
            name: 'edit',
            args: JSON.stringify({ filePath: `/repo/${file}` }),
            finished,
            ...(result !== undefined ? { result } : {}),
        } as QaapAgentMessageSegmentDTO;
    }

    it('shows a denied write as Denied, not Completed, and counts no file (OpenCode wording, with and without "Error: ")', () => {
        for (const result of [OPENCODE_DENIAL, `Error: ${OPENCODE_DENIAL}`]) {
            const [event] = buildMobileExecutionEvents([edit('t1', 'auth.ts', result)]).events;
            expect(event.tools[0].isRejected, result).to.equal(true);
            expect(event.tools[0].isError, result).to.equal(false);
            expect(event.hasError).to.equal(false);
            expect(resolveMobileToolGroupState(event)).to.equal('denied');
            expect(formatMobileEventSummary(event)).to.equal('denied');

            const group = createMobileToolGroupElement(event);
            const state = group.querySelector<HTMLElement>('.theia-mobile-tool-group-state')!;
            expect(state.getAttribute('aria-label')).to.equal('Denied');
            expect(state.classList.contains('complete')).to.equal(false);
            expect(state.querySelector('.codicon-circle-slash')).to.not.equal(null);
            expect(group.querySelector('.theia-mobile-tool-group-meta')!.textContent).to.not.match(/\bfile\b/);
            expect(group.querySelector('.theia-mobile-tool-detail.theia-mod-denied')).to.not.equal(null);
        }
    });

    it('counts only the writes that ran when some of a group were denied', () => {
        const [event] = buildMobileExecutionEvents([
            edit('t1', 'a.ts', 'The file /repo/a.ts has been updated.'),
            edit('t2', 'b.ts', OPENCODE_DENIAL),
        ]).events;
        expect(event.deniedCount).to.equal(1);
        expect(formatMobileEventSummary(event)).to.equal('1 file, 1 denied');
        expect(resolveMobileToolGroupState(event)).to.equal('complete');
    });

    it('keeps real failures Failed and plain successes Completed', () => {
        const [failed] = buildMobileExecutionEvents([edit('t1', 'a.ts', 'Error: String to replace not found in file.')]).events;
        expect(resolveMobileToolGroupState(failed)).to.equal('failed');
        const [ok] = buildMobileExecutionEvents([edit('t1', 'a.ts', 'The file /repo/a.ts has been updated.')]).events;
        expect(resolveMobileToolGroupState(ok)).to.equal('complete');
        expect(formatMobileEventSummary(ok)).to.equal('1 file');
    });

    it('patches a streaming write that is then denied from Running to Denied in place', () => {
        const running = [edit('t1', 'auth.ts', undefined, false)];
        const denied = [edit('t1', 'auth.ts', `Error: ${OPENCODE_DENIAL}`)];
        const container = createMobileExecutionEventTimeline(running);
        const patched = tryPatchMobileExecutionEventTimeline(
            container,
            buildMobileExecutionEvents(running).events,
            buildMobileExecutionEvents(denied).events,
        );
        expect(patched).to.equal(true);
        const state = container.querySelector<HTMLElement>('.theia-mobile-tool-group-state')!;
        expect(state.getAttribute('aria-label')).to.equal('Denied');
        expect(state.classList.contains('denied')).to.equal(true);
        expect(state.classList.contains('complete')).to.equal(false);
        expect(container.querySelector('.theia-mobile-tool-group-meta')!.textContent).to.equal('denied');
        expect(container.querySelector('.theia-mobile-tool-detail.theia-mod-denied')).to.not.equal(null);
    });
});
