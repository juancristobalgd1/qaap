// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileProjectsTranscriptMessagesUi } from './mobile-projects-transcript-messages-ui';

disableImportJSDOM();

describe('resolveComposerActivityFiles', () => {

    const edit = (id: string, newString: string): object => ({
        type: 'tool_call', id, name: 'Edit', args: JSON.stringify({ file_path: '/w/src/a.ts', old_string: 'a', new_string: newString }), status: 'completed', result: 'ok',
    });
    const conversation = (status: 'idle' | 'streaming', ...traceEvents: object[]): QaapAgentConversationDTO => ({
        id: 'c1', cwd: '/w', agentId: 'claude', title: 'T', status, createdAt: 1, updatedAt: 1,
        messages: [{ id: 'g1', role: 'agent', content: '', createdAt: 1, traceEvents }],
    } as unknown as QaapAgentConversationDTO);

    const setup = (): { ui: MobileProjectsTranscriptMessagesUi; scans(): number } => {
        const ui = new MobileProjectsTranscriptMessagesUi(
            ...([{}, {}] as unknown as ConstructorParameters<typeof MobileProjectsTranscriptMessagesUi>));
        const resolvers = (ui as unknown as { resolversUi: { resolveTranscriptDiffStats(segments: unknown): unknown } }).resolversUi;
        const original = resolvers.resolveTranscriptDiffStats.bind(resolvers);
        let scans = 0;
        resolvers.resolveTranscriptDiffStats = segments => { scans++; return original(segments); };
        return { ui, scans: () => scans };
    };

    it('scans the tool output of a settled conversation once, whatever asks for it', () => {
        const { ui, scans } = setup();
        const conv = conversation('idle', edit('t1', 'b\nc'));
        const first = ui.resolveComposerActivityFiles(conv);
        expect(first.files).to.have.lengthOf(1);
        expect(first.files[0]).to.include({ kind: 'edited', added: 2, removed: 1 });
        expect(ui.resolveComposerActivityFiles(conv, undefined, { allTurns: true }).files).to.deep.equal(first.files);
        expect(ui.resolveComposerActivityFiles({ ...conv, title: 'Renamed' }).files).to.deep.equal(first.files);
        expect(scans()).to.equal(1);
    });

    it('scans again when the messages change and on every read while the agent works', () => {
        const { ui, scans } = setup();
        ui.resolveComposerActivityFiles(conversation('idle', edit('t1', 'b')));
        const more = ui.resolveComposerActivityFiles(conversation('idle', edit('t1', 'b'), edit('t2', 'x\ny\nz')));
        expect(more.files[0]).to.include({ added: 4, removed: 2 });
        const streaming = conversation('streaming', edit('t1', 'b'));
        ui.resolveComposerActivityFiles(streaming);
        ui.resolveComposerActivityFiles(streaming);
        expect(scans()).to.equal(4);
    });

    it('does not call the previous turn\'s edits "this turn" while a new turn has no reply yet', () => {
        const { ui } = setup();
        const settled = {
            id: 'c1', cwd: '/w', agentId: 'shell', title: 'T', status: 'idle', createdAt: 1, updatedAt: 1,
            messages: [{ id: 'u1', role: 'user', content: 'edit', createdAt: 1 }, { id: 'g1', role: 'agent', content: 'done', createdAt: 2 }],
            checkpoints: [{ id: 'k1', messageId: 'u1', kind: 'post-turn', added: 4, removed: 2, createdAt: 2 }],
        } as unknown as QaapAgentConversationDTO;
        expect(ui.resolveComposerActivityFiles(settled)).to.deep.include({ stats: { added: 4, removed: 2 }, statsScope: 'turn' });

        const next = {
            ...settled, status: 'streaming', gitDiffAdded: 4, gitDiffRemoved: 2,
            messages: [...settled.messages, { id: 'u2', role: 'user', content: 'again', createdAt: 3 }],
        } as unknown as QaapAgentConversationDTO;
        expect(ui.resolveComposerActivityFiles(next)).to.deep.include({ stats: { added: 4, removed: 2 }, statsScope: 'task' });
    });
});
