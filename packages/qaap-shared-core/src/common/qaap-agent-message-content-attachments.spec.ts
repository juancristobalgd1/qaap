// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { resolveTranscriptUserMessageView } from './qaap-agent-message-content';

const ID_IMAGE = '0123456789abcdef0123456789abcdef';
const ID_FILE = 'fedcba9876543210fedcba9876543210';

type UserMessage = NonNullable<Parameters<typeof resolveTranscriptUserMessageView>[0]>;

const image = { id: ID_IMAGE, name: 'screen.png', mimeType: 'image/png', size: 10 };
const file = { id: ID_FILE, name: 'notes.pdf', mimeType: 'application/pdf', size: 20 };

describe('resolveTranscriptUserMessageView with stored attachments', () => {
    it('previews a stored image through its conversation URL and lists a file by name', () => {
        const message = { role: 'user', content: 'Please check', attachments: [image, file] } as unknown as UserMessage;

        const view = resolveTranscriptUserMessageView(message, { conversationId: 'conv 1' });

        expect(view.displayText).to.equal('Please check');
        expect(view.imagePreviews).to.deep.equal([{
            src: `/qaap/api/agent-conversations/conv%201/attachments/${ID_IMAGE}`,
            fileName: 'screen.png',
        }]);
        expect(view.contextChips.map(chip => chip.title)).to.deep.equal(['notes.pdf']);
    });

    it('without a conversation id an image shows as a chip by name, never as a thumbnail with no source', () => {
        const message = { role: 'user', content: 'Please check', attachments: [image, file] } as unknown as UserMessage;

        const view = resolveTranscriptUserMessageView(message, {});

        expect(view.imagePreviews).to.deep.equal([]);
        expect(view.contextChips.map(chip => chip.title)).to.deep.equal(['screen.png', 'notes.pdf']);
    });

    it('a message with stored attachments never reads paths out of its text', () => {
        const message = {
            role: 'user',
            content: 'Look at .qaap-attachments/abc12345/old.png anyway',
            attachments: [image],
        } as unknown as UserMessage;

        const view = resolveTranscriptUserMessageView(message, { conversationId: 'conv-1' });

        expect(view.imagePreviews.map(preview => preview.fileName)).to.deep.equal(['screen.png']);
        expect(view.imagePreviews.every(preview => preview.wsRelativePath === undefined)).to.equal(true);
    });

    it('a legacy message without attachments keeps the path-based preview of its .qaap-attachments image', () => {
        const content = [
            'The user attached the following context with this message. Use it to answer; do not claim nothing was provided.',
            '',
            '### imageContext: .qaap-attachments/abc12345/screen.png',
            'Workspace image attached: .qaap-attachments/abc12345/screen.png (image/png).',
            'Read this file from the workspace if you need visual details.',
            '',
            '---',
            '',
            'Look here',
        ].join('\n');

        const view = resolveTranscriptUserMessageView({ role: 'user', content }, { conversationId: 'conv-1' });

        expect(view.displayText).to.equal('Look here');
        expect(view.imagePreviews).to.have.length(1);
        expect(view.imagePreviews[0]!.wsRelativePath).to.equal('.qaap-attachments/abc12345/screen.png');
        expect(view.imagePreviews[0]!.src).to.equal('');
    });
});
