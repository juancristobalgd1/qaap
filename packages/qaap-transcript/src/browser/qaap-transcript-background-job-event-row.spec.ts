// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { buildBackgroundJobResumePrompt, QAAP_AGENT_BG_RESUME_MARKER } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import { createTranscriptBackgroundJobEventRow, TRANSCRIPT_BG_JOB_EVENT_CLASS } from './qaap-transcript-background-job-event-row';

disableImportJSDOM();

describe('createTranscriptBackgroundJobEventRow', () => {
    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    it('draws a resume prompt as a compact system event per job with an expandable log tail, not a user bubble', () => {
        const prompt = buildBackgroundJobResumePrompt([
            { id: 'bg-1', command: 'npm install', outcome: 'exit 0', duration: '2 min', logTail: 'added 3 packages' },
            { id: 'bg-2', command: 'npm test', outcome: 'exit 1', duration: '1 min', logTail: '' },
        ]);
        const row = createTranscriptBackgroundJobEventRow(prompt)!;
        expect(row.className).to.equal(TRANSCRIPT_BG_JOB_EVENT_CLASS);
        expect(row.querySelector('.theia-mobile-agent-transcript-user, .theia-mod-user')).to.equal(null);
        const labels = Array.from(row.querySelectorAll(`.${TRANSCRIPT_BG_JOB_EVENT_CLASS}-label`)).map(label => label.textContent);
        expect(labels).to.deep.equal(['bg-1 finished · exit 0 · npm install', 'bg-2 finished · exit 1 · npm test']);
        const entries = row.querySelectorAll<HTMLDetailsElement>('details');
        expect(entries).to.have.length(2);
        expect(entries[0].open).to.equal(false);
        expect(entries[0].dataset.outcome).to.equal('success');
        expect(entries[1].dataset.outcome).to.equal('failure');
        expect(entries[0].querySelector('pre')?.textContent).to.equal('added 3 packages');
        expect(entries[1].querySelector('pre')?.textContent).to.equal('(no output)');
        expect(row.textContent).not.to.contain('Check the result');
    });

    it('returns undefined for ordinary user text and a generic event for an unparseable resume prompt', () => {
        expect(createTranscriptBackgroundJobEventRow('please run the tests')).to.equal(undefined);
        const legacy = createTranscriptBackgroundJobEventRow(`${QAAP_AGENT_BG_RESUME_MARKER}\n\nThe background command \`x\` (job bg-1) finished.`)!;
        expect(legacy.querySelector(`.${TRANSCRIPT_BG_JOB_EVENT_CLASS}-label`)?.textContent).to.equal('Background job finished');
    });
});
