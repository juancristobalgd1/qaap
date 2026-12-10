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

    it('never counts a write whose approval was rejected, or that failed, as a changed file', () => {
        const contentUi = new MobileProjectsTranscriptMessagesContentUi({} as never);
        const resolvers = new MobileProjectsTranscriptMessagesResolversUi({} as never, contentUi);
        const segments: QaapAgentMessageSegmentDTO[] = [
            {
                type: 'tool', name: 'Write', toolUseId: 'a', args: JSON.stringify({ file_path: 'src/rejected.ts', content: 'x\ny\n' }), finished: true,
                result: 'The user doesn\'t want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).',
            },
            { type: 'tool', name: 'Edit', toolUseId: 'b', args: JSON.stringify({ file_path: 'src/gate.ts', old_string: 'a', new_string: 'b' }), finished: true, result: 'The user rejected this tool call.' },
            { type: 'tool', name: 'Edit', toolUseId: 'c', args: JSON.stringify({ file_path: 'src/missing.ts', old_string: 'a', new_string: 'b' }), finished: true, result: '<tool_use_error>String to replace not found in file.</tool_use_error>' },
            { type: 'tool', name: 'Write', toolUseId: 'd', args: JSON.stringify({ file_path: 'src/ro.ts', content: 'x' }), finished: true, result: 'Error: EACCES: permission denied, open \'src/ro.ts\'' },
        ];
        expect(resolvers.resolveTranscriptChangedFiles(segments)).to.deep.equal([]);
    });

    it('still counts a successful edit whose quoted snippet mentions an error, and a write still running', () => {
        const contentUi = new MobileProjectsTranscriptMessagesContentUi({} as never);
        const resolvers = new MobileProjectsTranscriptMessagesResolversUi({} as never, contentUi);
        const segments: QaapAgentMessageSegmentDTO[] = [
            {
                type: 'tool', name: 'Edit', toolUseId: 'a', args: JSON.stringify({ file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }), finished: true,
                result: 'The file src/a.ts has been updated. Here\'s the result of running `cat -n` on a snippet of the edited file:\n    11\t        throw new Error(\'request failed\');',
            },
            { type: 'tool', name: 'Write', toolUseId: 'b', args: JSON.stringify({ file_path: 'src/b.ts', content: 'x' }), finished: false },
        ];
        expect(resolvers.resolveTranscriptChangedFiles(segments).map(file => file.path)).to.deep.equal(['src/a.ts', 'src/b.ts']);
    });

    it('lists every file of a Codex patch, marking the added ones as created', () => {
        const contentUi = new MobileProjectsTranscriptMessagesContentUi({} as never);
        const resolvers = new MobileProjectsTranscriptMessagesResolversUi({} as never, contentUi);
        const segments: QaapAgentMessageSegmentDTO[] = [
            {
                type: 'tool', name: 'Edit', toolUseId: 'item_21', finished: true,
                args: JSON.stringify({ type: 'file_change', changes: [{ path: 'src/new.ts', kind: 'add' }, { path: 'src/app.ts', kind: 'update' }] }),
            },
            { type: 'tool', name: 'Edit', toolUseId: 'item_22', finished: true, args: JSON.stringify({ type: 'file_change', path: 'index.html', kind: 'update' }) },
            // A patch from an older backend that dropped its paths changes nothing the card can list.
            { type: 'tool', name: 'Edit', toolUseId: 'item_23', finished: true, args: JSON.stringify({ type: 'file_change' }) },
        ];
        expect(resolvers.resolveTranscriptChangedFiles(segments).map(file => ({ path: file.path, kind: file.kind }))).to.deep.equal([
            { path: 'src/new.ts', kind: 'created' },
            { path: 'src/app.ts', kind: 'edited' },
            { path: 'index.html', kind: 'edited' },
        ]);
    });
});
