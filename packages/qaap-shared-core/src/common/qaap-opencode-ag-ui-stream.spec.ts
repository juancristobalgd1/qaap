// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapOpencodeAgUiStreamEmitter } from './qaap-opencode-ag-ui-stream';
import { isOpencodeCompactionSummary, QaapOpencodeStreamAccumulator } from './qaap-opencode-stream';

describe('QaapOpencodeAgUiStreamEmitter', () => {
    it('maps tool_use and text JSON events to AG-UI events', () => {
        const emitter = new QaapOpencodeAgUiStreamEmitter();
        const events = emitter.push([
            '{"type":"tool_use","part":{"id":"p1","type":"tool","tool":"read","input":{"filePath":"a.ts"},"state":{"status":"completed","output":"ok"}}}',
            '{"type":"text","part":{"type":"text","text":"Done."}}',
        ].join('\n') + '\n');
        expect(events.some(event => event.type === 'TOOL_CALL_START' && event.toolCallId === 'p1')).to.equal(true);
        expect(events.some(event => event.type === 'TOOL_CALL_RESULT' && event.toolCallId === 'p1')).to.equal(true);
        expect(events.some(event => event.type === 'TEXT_MESSAGE_CONTENT')).to.equal(true);
    });

    it('maps reasoning events to REASONING_MESSAGE events', () => {
        const emitter = new QaapOpencodeAgUiStreamEmitter();
        const events = emitter.push('{"type":"reasoning","part":{"type":"reasoning","text":"plan step"}}\n');
        expect(events.map(event => event.type)).to.deep.equal(['REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT']);
    });

    it('leaves out the summary OpenCode writes for itself when a session fills up, in both readers', () => {
        const summary = '## Objective\n- Review the composer.\n\n## Work State\n### Completed\n- Read it.\n\n## Next Move\n1. Report.\n\n## Relevant Files\n- `a.ts`';
        const log = ['Looking.', summary, 'Two problems.'].map((text, index) => JSON.stringify({ type: 'text', part: { id: `p${index}`, type: 'text', text } })).join('\n') + '\n';
        const said = new QaapOpencodeAgUiStreamEmitter().push(log).flatMap(event => event.type === 'TEXT_MESSAGE_CONTENT' ? [event.delta] : []);
        expect(said).to.deep.equal(['Looking.', 'Two problems.']);
        const reader = new QaapOpencodeStreamAccumulator();
        reader.push(log);
        expect(reader.getDisplayText()).to.equal('Looking.\n\nTwo problems.');
        expect(isOpencodeCompactionSummary('## Goal\nMake it fast.\n\n## Relevant Files\n- a.ts'), 'an answer with some of those headings').to.equal(false);
    });
});
