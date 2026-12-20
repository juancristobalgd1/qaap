// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { mergeConversationCwdProjects } from './mobile-projects-sessions-sidebar-conversation-projects';
import { mobileWorkHubProjectKey, mobileWorkHubThreadEnvironment, toMobileWorkHubProjectRows } from './mobile-work-hub-projects-source';

const entry = (id: string, name: string, uri: string, github?: string, extra: Partial<MobileProjectEntry> = {}): MobileProjectEntry => ({
    id, name, color: '#888', branch: 'main', status: 'idle', task: '', progress: 0, agents: [], lastActive: '', tokens: '', cost: '', pinned: false,
    isCurrent: false, uri: new URI(uri),
    ...(github ? { github: { owner: github.split('/')[0], name: github.split('/')[1], fullName: github, htmlUrl: '', private: false } } : {}),
    ...extra,
});

const summary = (id: string, cwd: string, extra: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO => ({
    id, cwd, agentId: 'claude', title: id, status: 'idle', createdAt: 1, updatedAt: 2, messageCount: 1, ...extra,
});

describe('Settings Projects source', () => {

    const desktopClone = '/Users/me/.qaap/workspaces/users/me/acme/app';
    const prodClone = '/workspace/repos/users/me/acme/app/';
    const worktree = '/tmp/qaap-worktrees/me/abc123';

    it('lists a repository once even when its conversations ran in a clone, a prod clone path and a worktree', () => {
        const summaries = [
            summary('c1', desktopClone),
            summary('c2', prodClone),
            summary('c3', worktree, { parallelBaseCwd: desktopClone }),
            summary('c4', worktree, { parallelBaseCwd: desktopClone, archived: true }),
        ];
        const catalog = [entry('github:acme/app', 'app', `file://${desktopClone}`, 'acme/app')];
        const merged = mergeConversationCwdProjects(catalog, summaries);
        const rows = toMobileWorkHubProjectRows(
            merged,
            project => summaries.filter(candidate => (candidate.parallelBaseCwd ?? candidate.cwd).replace(/\/+$/, '') === (project.uri?.path.toString() ?? '')
                || candidate.cwd.includes('/acme/app')),
            () => true,
            () => undefined,
        );
        expect(rows).to.have.length(1);
        expect(rows[0].key).to.equal('github:acme/app');
        expect(rows[0].detail).to.equal('acme/app');
    });

    it('collapses a worktree card and a clone card that share an identity into one row', () => {
        const projects = [
            entry('github:acme/app', 'app', `file://${desktopClone}`, 'acme/app'),
            entry('ws:file:///workspace/repos/users/me/acme/app', 'app_1', 'file:///workspace/repos/users/me/acme/app', undefined, { isCurrent: true }),
        ];
        const rows = toMobileWorkHubProjectRows(projects, () => [], () => true, () => undefined);
        expect(rows.map(row => row.key)).to.deep.equal(['github:acme/app']);
    });

    it('counts open and archived threads and ignores chat-session summaries', () => {
        const project = entry('github:acme/app', 'app', `file://${desktopClone}`, 'acme/app');
        const rows = toMobileWorkHubProjectRows(
            [project],
            () => [summary('a', desktopClone), summary('b', desktopClone), summary('c', desktopClone, { archived: true }), summary('d', desktopClone, { source: 'theia-chat' })],
            () => false,
            () => undefined,
        );
        expect(rows[0]).to.include({ openThreads: 2, archivedThreads: 1, canRemove: false });
    });

    it('keys a folder without a repository by its card id', () => {
        expect(mobileWorkHubProjectKey(entry('ws:file:///tmp/x', 'x', 'file:///tmp/x'))).to.equal('ws:file:///tmp/x');
    });

    it('maps the handoff lease to the environment: cloud once moved, else by runtime', () => {
        expect(mobileWorkHubThreadEnvironment({}, true)).to.equal('device');
        expect(mobileWorkHubThreadEnvironment({}, false)).to.equal('cloud');
        expect(mobileWorkHubThreadEnvironment({ handoff: { state: 'cloud', epoch: 1 } }, true)).to.equal('cloud');
        expect(mobileWorkHubThreadEnvironment({ handoff: { state: 'local', epoch: 1 } }, true)).to.equal('device');
    });
});
