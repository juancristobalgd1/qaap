// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapConversationMessageError } from './qaap-agent-conversation-client';
import { QaapAgentAttachmentUploadError } from './qaap-agent-attachment-client';
import { isQaapAttachmentNotFoundError } from './qaap-agent-attachment-errors';

describe('isQaapAttachmentNotFoundError', () => {
    it('matches a conversation send refused with 404 "Attachment not found."', () => {
        expect(isQaapAttachmentNotFoundError(new QaapConversationMessageError('Attachment not found.', 404))).to.equal(true);
    });

    it('matches an upload answered with the same 404 text', () => {
        expect(isQaapAttachmentNotFoundError(new QaapAgentAttachmentUploadError('Attachment not found.', 404))).to.equal(true);
    });

    it('does not match the same text on another status', () => {
        expect(isQaapAttachmentNotFoundError(new QaapConversationMessageError('Attachment not found.', 400))).to.equal(false);
    });

    it('does not match a 404 for something else', () => {
        expect(isQaapAttachmentNotFoundError(new QaapConversationMessageError('Conversation not found.', 404))).to.equal(false);
    });

    it('does not match a plain error, a string or undefined', () => {
        expect(isQaapAttachmentNotFoundError(new Error('Attachment not found.'))).to.equal(false);
        expect(isQaapAttachmentNotFoundError('Attachment not found.')).to.equal(false);
        expect(isQaapAttachmentNotFoundError(undefined)).to.equal(false);
    });
});
