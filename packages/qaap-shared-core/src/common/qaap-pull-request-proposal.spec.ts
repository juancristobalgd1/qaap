// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { listQaapAgentRunChecks } from './qaap-agent-run-checks';
import { stripQaapControlMarkersForDisplay } from './qaap-agent-message-content';
import { findQaapPullRequestProposal, parseQaapPullRequestProposal } from './qaap-pull-request-proposal';
import { traceEventsToSegments, type QaapTranscriptTraceEventDTO } from './qaap-transcript-trace-model';

const said = (content: string): QaapTranscriptTraceEventDTO => ({ type: 'assistant_text', id: 'x', content }) as QaapTranscriptTraceEventDTO;
const ran = (command: string, result: string, name = 'Bash'): QaapTranscriptTraceEventDTO =>
    ({ type: 'tool_call', id: command, name, args: JSON.stringify({ command }), status: 'completed', result }) as QaapTranscriptTraceEventDTO;

describe('qaap-pull-request-proposal', () => {
    const line = '@@QAAP:PR@@ Keep the draft of a blocked send. || It was lost   when the computer went away.';

    it('reads the title and what changes, and shows neither in the chat', () => {
        expect(parseQaapPullRequestProposal(`Done.\n\n${line}`)).to.deep.equal({
            title: 'Keep the draft of a blocked send', summary: 'It was lost when the computer went away.',
        });
        expect(parseQaapPullRequestProposal('@@QAAP:PR@@ <title> || <what>')).to.equal(undefined);
        expect(parseQaapPullRequestProposal('```\n@@QAAP:PR@@ quoted\n```')).to.equal(undefined);
        expect(traceEventsToSegments([said(`Done.\n${line}\n@@QAAP:BLOCKED@@ Which one?`)])).to.deep.equal([{ type: 'text', content: 'Done.\nWhich one?' }]);
        expect(stripQaapControlMarkersForDisplay(`Done.\n${line}`)).to.equal('Done.');
    });

    it('takes what was said last', () => {
        expect(findQaapPullRequestProposal([
            { role: 'agent', traceEvents: [said('@@QAAP:PR@@ First')] }, { role: 'agent', content: line }, { role: 'user', content: '@@QAAP:PR@@ Mine' }, { role: 'agent', content: 'ok' },
        ])?.title).to.equal('Keep the draft of a blocked send');
    });
});

describe('qaap-agent-run-checks', () => {
    it('reads the totals of the last run of each check, and drops those before an edit', () => {
        const tests = '/usr/bin/bash -lc "cd packages/qaap-composer && npx mocha \'lib/**/*.spec.js\' 2>&1 | tail"';
        const events = [
            ran('npm test', '1 passing\n9 failing'), ran('', '', 'Edit'),
            ran(tests, '  6 passing (1s)\n  1 failing'), ran(tests, '  698 passing (17s)'), ran(tests, '  7 passing (207ms)'),
            { ...ran('', '', 'Edit'), args: '{"file_path":"/w/.qaap/merge/9/a.ts"}' } as QaapTranscriptTraceEventDTO,
            ran('cd ../../etc && npm test', 'Tests:       2 failed, 5 passed, 7 total'),
            ran('npx eslint a.ts', '\u2716 33 problems (0 errors, 33 warnings)'), ran('cat notes.txt', '12 passing'), ran('npx tsc -b 2>&1 >/dev/null; echo $? > /tmp/code', ''),
        ];
        expect(listQaapAgentRunChecks([{ role: 'agent', traceEvents: events }])).to.deep.equal([
            { kind: 'tests', folder: 'packages/qaap-composer', passed: 698, failed: 0 },
            { kind: 'tests', passed: 5, failed: 2 },
            { kind: 'lint', failed: 0 },
        ]);
    });

    it('never shows a result older than the code or than a run that did not end', () => {
        const checksOf = (...events: QaapTranscriptTraceEventDTO[]): number[] =>
            listQaapAgentRunChecks([{ role: 'agent', traceEvents: events }]).map(check => check.passed ?? 0);
        const green = ran('npm test', '10 passing');
        for (const command of ["sed -i 's/a/b/' src/a.ts", 'echo x > src/a.ts', "python3 - <<'PY'\nopen('a','w')\nPY", 'git checkout -- src/a.ts', 'npx eslint --fix src', 'cat a | tee b.ts']) {
            expect(checksOf(green, ran(command, '')), command).to.deep.equal([]);
        }
        expect(checksOf(green, ran('npm test', 'Error: Cannot find module'))).to.deep.equal([]);
        expect(checksOf(green, ran("sed -i 's/a/b/' a.ts && npm test", '3 passing')), 'changed, then checked').to.deep.equal([3]);
        expect(checksOf(green, ran('git status --short; rg "=> x" src', ''), ran('ls 2>/dev/null', ''))).to.deep.equal([10]);
    });
});
