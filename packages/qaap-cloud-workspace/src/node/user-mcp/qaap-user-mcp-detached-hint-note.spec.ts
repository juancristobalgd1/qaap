// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { formatQaapUserMcpDetachedHintNote } from './qaap-user-mcp-detached-hint-note';

describe('formatQaapUserMcpDetachedHintNote', () => {

    it('wraps the note in a bracketed block', () => {
        expect(formatQaapUserMcpDetachedHintNote('Servers: fo.')).to.equal('[Qaap note] Servers: fo.');
    });

    it('has no block without a note', () => {
        expect(formatQaapUserMcpDetachedHintNote(undefined)).to.equal(undefined);
        expect(formatQaapUserMcpDetachedHintNote('')).to.equal(undefined);
        expect(formatQaapUserMcpDetachedHintNote('   ')).to.equal(undefined);
    });

    it('trims the note', () => {
        expect(formatQaapUserMcpDetachedHintNote('  note  ')).to.equal('[Qaap note] note');
    });
});
