// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { offersStdinApprovals } from './qaap-agent-task-runner-timeline2';

describe('offersStdinApprovals', () => {

    it('a request-approval run with an open stdin answers y/n prompts', () => {
        expect(offersStdinApprovals(false, undefined, undefined)).to.equal(true);
        expect(offersStdinApprovals(false, 'http-gate', 'qaiq-stdio')).to.equal(true);
    });

    it('an auto-approved run never does, even when its prompt travels over stdin', () => {
        expect(offersStdinApprovals(true, undefined, 'plain')).to.equal(false);
        expect(offersStdinApprovals(undefined, undefined, 'plain')).to.equal(false);
        expect(offersStdinApprovals(true, undefined, undefined)).to.equal(false);
    });

    it('a plain stdin prompt (stdin closed after the prompt) cannot answer prompts: no phantom "allow Bash?" card', () => {
        expect(offersStdinApprovals(false, undefined, 'plain')).to.equal(false);
    });

    it('Pi and Codex ask through their gate, not stdin', () => {
        expect(offersStdinApprovals(false, 'pi-extension', undefined)).to.equal(false);
        expect(offersStdinApprovals(false, 'codex-hook', undefined)).to.equal(false);
    });
});
