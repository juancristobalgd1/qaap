// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { buildMobileExecutionEvents } from './mobile-execution-event-builder';
import { describeMobileToolGroupMeta, describeMobileToolGroupVerb, formatMobileEventSummary } from './mobile-execution-event-fingerprint';
import { createMobileToolGroupElement, mobileToolGroupStateLabel } from './mobile-execution-event-renderer';

/**
 * A collapsed tool group names what ran: a single command or file shows its own detail in the summary line, several
 * commands show the first one plus "+N more", and the full text stays available as a hover title.
 */
describe('mobile execution trace: tool group meta shows what ran', () => {
    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    const OPENCODE_DENIAL = 'The user rejected permission to use this specific tool call. You may try again with different parameters.';

    function bash(id: string, command: string, result: string | undefined = 'ok', finished = true): QaapAgentMessageSegmentDTO {
        return {
            type: 'tool',
            toolUseId: id,
            name: 'Bash',
            args: JSON.stringify({ command }),
            finished,
            ...(result !== undefined ? { result } : {}),
        } as QaapAgentMessageSegmentDTO;
    }

    function edit(id: string, file: string, result: string | undefined = 'The file has been updated.'): QaapAgentMessageSegmentDTO {
        return {
            type: 'tool',
            toolUseId: id,
            name: 'edit',
            args: JSON.stringify({ filePath: `/repo/${file}` }),
            finished: true,
            ...(result !== undefined ? { result } : {}),
        } as QaapAgentMessageSegmentDTO;
    }

    function todo(id: string, name: string): QaapAgentMessageSegmentDTO {
        return {
            type: 'tool',
            toolUseId: id,
            name,
            args: JSON.stringify({ todos: [{ content: 'Write the tests', status: 'pending' }] }),
            finished: true,
            result: 'ok',
        } as QaapAgentMessageSegmentDTO;
    }

    function firstEvent(segments: QaapAgentMessageSegmentDTO[]): ReturnType<typeof buildMobileExecutionEvents>['events'][number] {
        const [event] = buildMobileExecutionEvents(segments).events;
        return event;
    }

    it('shows the command of a single run group, in monospace, with the full command as title', () => {
        const event = firstEvent([bash('t1', 'ls -la')]);
        const meta = describeMobileToolGroupMeta(event);
        expect(meta.text).to.equal('ls -la');
        expect(meta.title).to.equal('ls -la');
        expect(meta.command).to.equal(true);

        const group = createMobileToolGroupElement(event);
        const metaEl = group.querySelector<HTMLElement>('.theia-mobile-tool-group-meta')!;
        expect(metaEl.textContent).to.equal('ls -la');
        expect(metaEl.classList.contains('theia-mod-command')).to.equal(true);
        expect(metaEl.title).to.equal('ls -la');
        expect(group.querySelector('.theia-mobile-tool-group-verb')).to.equal(null);
    });

    it('shows no visible "Run" label in a command row, and the accessible name carries "Run" and the command', () => {
        const event = firstEvent([bash('t1', 'wc -l src/ai/*.ts')]);
        const group = createMobileToolGroupElement(event);
        const summary = group.querySelector<HTMLElement>('.theia-mobile-tool-group-summary')!;

        expect(group.querySelector('.theia-mobile-tool-group-verb')).to.equal(null);
        expect(summary.textContent).to.not.contain('Run');
        expect(summary.textContent).to.contain('wc -l src/ai/*.ts');

        const name = summary.getAttribute('aria-label') ?? '';
        expect(name).to.contain('Run');
        expect(name).to.contain('wc -l src/ai/*.ts');
        expect(name).to.equal(`Run: wc -l src/ai/*.ts, ${mobileToolGroupStateLabel(event)}`);
    });

    it('keeps the full command in the accessible name of a multi-command row, one command per line joined', () => {
        const event = firstEvent([bash('t1', 'npm test'), bash('t2', 'npm run lint')]);
        const group = createMobileToolGroupElement(event);
        const summary = group.querySelector<HTMLElement>('.theia-mobile-tool-group-summary')!;

        expect(summary.textContent).to.not.contain('Run');
        expect(summary.getAttribute('aria-label')).to.contain('npm test, npm run lint');
    });

    it('keeps the visible verb of a non-command row and sets no command accessible name on it', () => {
        const event = firstEvent([edit('t1', 'math.js')]);
        const group = createMobileToolGroupElement(event);
        const summary = group.querySelector<HTMLElement>('.theia-mobile-tool-group-summary')!;

        expect(group.querySelector('.theia-mobile-tool-group-verb')!.textContent).to.equal('Update');
        expect(summary.hasAttribute('aria-label')).to.equal(false);
    });

    it('collapses newlines and repeated whitespace of a single command to one line', () => {
        const event = firstEvent([bash('t1', 'npm   run\nbuild')]);
        expect(formatMobileEventSummary(event)).to.equal('npm run build');
        expect(describeMobileToolGroupMeta(event).title).to.equal('npm   run\nbuild');
    });

    it('truncates a long single command to about 80 characters with an ellipsis, keeping the full title', () => {
        const command = `echo ${'word '.repeat(40)}end`;
        const event = firstEvent([bash('t1', command)]);
        const meta = describeMobileToolGroupMeta(event);
        expect(meta.text.length).to.be.at.most(80);
        expect(meta.text.endsWith('…')).to.equal(true);
        expect(meta.text.startsWith('echo word word')).to.equal(true);
        expect(meta.title).to.equal(command);
    });

    it('shows the first command and "+N more" when a run group has several commands, with every command in the title', () => {
        const event = firstEvent([
            bash('t1', 'npm test'),
            bash('t2', 'npm run lint'),
            bash('t3', 'node --test'),
        ]);
        const meta = describeMobileToolGroupMeta(event);
        expect(meta.text).to.equal('npm test +2 more');
        expect(meta.title).to.equal('npm test\nnpm run lint\nnode --test');
        expect(meta.command).to.equal(true);

        const group = createMobileToolGroupElement(event);
        const metaEl = group.querySelector<HTMLElement>('.theia-mobile-tool-group-meta')!;
        expect(metaEl.textContent).to.equal('npm test +2 more');
        expect(metaEl.title).to.equal('npm test\nnpm run lint\nnode --test');
    });

    it('truncates the first command of a multi-command group to about 60 characters before "+N more"', () => {
        const longFirst = `npx mocha ${'--spec some/very/long/path/'.repeat(4)}a.js`;
        const event = firstEvent([bash('t1', longFirst), bash('t2', 'npm run lint')]);
        const meta = describeMobileToolGroupMeta(event);
        expect(meta.text.endsWith(' +1 more')).to.equal(true);
        const first = meta.text.slice(0, meta.text.length - ' +1 more'.length);
        expect(first.length).to.be.at.most(60);
        expect(first.endsWith('…')).to.equal(true);
    });

    it('shows a single edited file name and keeps it out of monospace', () => {
        const event = firstEvent([edit('t1', 'math.js')]);
        const meta = describeMobileToolGroupMeta(event);
        expect(meta.text).to.equal('math.js');
        expect(meta.command).to.equal(false);

        const group = createMobileToolGroupElement(event);
        const metaEl = group.querySelector<HTMLElement>('.theia-mobile-tool-group-meta')!;
        expect(metaEl.textContent).to.equal('math.js');
        expect(metaEl.classList.contains('theia-mod-command')).to.equal(false);
        expect(group.querySelector('.theia-mobile-tool-group-verb')!.textContent).to.equal('Update');
    });

    it('keeps the plain count for several file tools', () => {
        const event = firstEvent([edit('t1', 'a.ts'), edit('t2', 'b.ts')]);
        expect(formatMobileEventSummary(event)).to.equal('2 files');
        expect(describeMobileToolGroupMeta(event).title).to.equal(undefined);
    });

    it('shows "plan" with the verb "Update" for a single todo/plan tool, whatever its case', () => {
        for (const name of ['todowrite', 'TodoWrite', 'update_plan']) {
            const event = firstEvent([todo('t1', name)]);
            expect(describeMobileToolGroupMeta(event).text, name).to.equal('plan');
            expect(describeMobileToolGroupVerb(event), name).to.equal('Update');

            const group = createMobileToolGroupElement(event);
            expect(group.querySelector('.theia-mobile-tool-group-verb')!.textContent, name).to.equal('Update');
            expect(group.querySelector('.theia-mobile-tool-group-meta')!.textContent, name).to.equal('plan');
        }
    });

    it('keeps the verb of other single tools unchanged', () => {
        const event = firstEvent([bash('t1', 'ls -la')]);
        expect(describeMobileToolGroupVerb(event)).to.equal('Run');
    });

    it('keeps the denied count text unchanged when a group has refused calls', () => {
        const event = firstEvent([
            bash('t1', 'npm test'),
            bash('t2', 'rm -rf build', OPENCODE_DENIAL),
        ]);
        expect(event.deniedCount).to.equal(1);
        const meta = describeMobileToolGroupMeta(event);
        expect(meta.text).to.equal('1 command, 1 denied');
        expect(meta.title).to.equal(undefined);
        expect(meta.command).to.equal(false);

        const group = createMobileToolGroupElement(event);
        const metaEl = group.querySelector<HTMLElement>('.theia-mobile-tool-group-meta')!;
        expect(metaEl.textContent).to.equal('1 command, 1 denied');
        expect(metaEl.hasAttribute('title')).to.equal(false);
    });

    it('keeps "denied" when every call of a single-command group was refused', () => {
        const event = firstEvent([bash('t1', 'rm -rf build', OPENCODE_DENIAL)]);
        expect(formatMobileEventSummary(event)).to.equal('denied');
        expect(describeMobileToolGroupMeta(event).command).to.equal(false);
    });

    it('names commands and MCP tools without the marks of the harness', () => {
        expect(firstEvent([bash('t1', "/bin/zsh -lc 'cat README.md'")]).tools[0].detail).to.equal('cat README.md');
        const team = firstEvent([{ type: 'tool', toolUseId: 't2', name: 'mcp__qaaq_a341a52d538e589f__qaaq_list_agents', args: '{}', finished: true, result: 'ok' }]);
        expect(team.tools[0].detail).to.equal('Checking which agents can help');
    });
});
