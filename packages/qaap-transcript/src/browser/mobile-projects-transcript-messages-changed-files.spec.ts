// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileProjectsTranscriptMessagesContentUi } from './mobile-projects-transcript-messages-content-ui';
import { MobileProjectsTranscriptMessagesResolversUi } from './mobile-projects-transcript-messages-resolvers-ui';

disableImportJSDOM();

describe('resolveTranscriptChangedFiles', () => {
    it('keeps the full tool path beside the shortened display path, so per-hunk review can find the file', () => {
        const contentUi = new MobileProjectsTranscriptMessagesContentUi({} as never);
        const resolvers = new MobileProjectsTranscriptMessagesResolversUi({} as never, contentUi);
        const full = '/Users/me/.qaap/workspaces/users/_dev/qa-sandbox/notes-mobile/server.js';
        const segments: QaapAgentMessageSegmentDTO[] = [
            { type: 'tool', name: 'Edit', toolUseId: 'a', args: JSON.stringify({ file_path: full, old_string: 'x', new_string: 'y' }), result: 'ok', finished: true },
            { type: 'tool', name: 'Write', toolUseId: 'b', args: JSON.stringify({ path: 'src/new.ts' }), result: 'ok', finished: true },
        ];
        const files = resolvers.resolveTranscriptChangedFiles(segments);
        expect(files.map(file => ({ path: file.path, fullPath: file.fullPath, kind: file.kind }))).to.deep.equal([
            { path: 'qa-sandbox/notes-mobile/server.js', fullPath: full, kind: 'edited' },
            { path: 'src/new.ts', fullPath: 'src/new.ts', kind: 'created' },
        ]);
        expect(resolvers.extractTranscriptToolPath(segments[0].type === 'tool' ? segments[0].args : '')).to.equal('qa-sandbox/notes-mobile/server.js');
    });
});
