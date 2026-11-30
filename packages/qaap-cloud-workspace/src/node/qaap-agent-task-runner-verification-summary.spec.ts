// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { summarizeVerificationFailureExtracted } from './qaap-agent-task-runner-tool-pills2';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';

describe('summarizeVerificationFailureExtracted', () => {
    const ctx = { truncateHead: (text: string) => text } as unknown as QaapAgentTaskRunnerContext;

    it('drops terminal colour codes from the output shown in the closing card', () => {
        const summary = summarizeVerificationFailureExtracted(ctx, 'npm run build', {
            exitCode: 1, timedOut: true, stdout: '\u001b[2m-\u001b[22m @theia/qaap-composer:compile', stderr: '',
        } as never);
        expect(summary).to.equal('npm run build exited with code 1. The command timed out.\n- @theia/qaap-composer:compile');
    });
});
