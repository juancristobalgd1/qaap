// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isTranscriptToolCallRejected, isTranscriptWriteToolFailed } from './qaap-transcript-tool-rejection';

describe('qaap-transcript-tool-rejection', () => {

    it('recognises refusals from Claude Code, the Tool Gate and other CLIs', () => {
        expect(isTranscriptToolCallRejected(
            'The user doesn\'t want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).',
        )).to.equal(true);
        expect(isTranscriptToolCallRejected('The user rejected this tool call.')).to.equal(true);
        expect(isTranscriptToolCallRejected('Approval timed out; ask the user again.')).to.equal(true);
        expect(isTranscriptToolCallRejected('patch rejected by user')).to.equal(true);
    });

    it('recognises OpenCode\'s permission denials, with or without the stream parser\'s "Error: " prefix', () => {
        const prompted = 'The user rejected permission to use this specific tool call. You may try again with different parameters.';
        expect(isTranscriptToolCallRejected(prompted)).to.equal(true);
        expect(isTranscriptToolCallRejected(`Error: ${prompted}`)).to.equal(true);
        expect(isTranscriptToolCallRejected(
            'Error: The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [{"permission":"edit","pattern":"*","action":"deny"}]',
        )).to.equal(true);
        expect(isTranscriptToolCallRejected(
            'The user rejected permission to use this specific tool call with the following feedback: keep the old name',
        )).to.equal(true);
    });

    it('does not mistake a successful edit that quotes refusal words in its snippet for a refusal', () => {
        const editResult = [
            'The file src/auth.ts has been updated. Here\'s the result of running `cat -n` on a snippet of the edited file:',
            '    41\t    if (!allowed) {',
            '    42\t        throw new Error(\'Permission denied\');',
            '    43\t    }',
            '    44\t    // the user rejected this tool call earlier',
        ].join('\n');
        expect(isTranscriptToolCallRejected(editResult)).to.equal(false);
        expect(isTranscriptWriteToolFailed(editResult)).to.equal(false);
        expect(isTranscriptToolCallRejected(undefined)).to.equal(false);
        expect(isTranscriptToolCallRejected('   ')).to.equal(false);
    });
});
