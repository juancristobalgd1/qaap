// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { FileUri } from '@theia/core/lib/common/file-uri';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { conversationCwdProjectId } from './mobile-projects-sessions-sidebar-conversation-projects';
import { resolveWorkHubDeepLinkProject } from './qaap-work-hub-deep-link-project';

const GITHUB_CLONE = '/workspace/repos/users/alice/acme/web';
const LOCAL_PROJECT = '/workspace/repos/users/alice/local/notes';
const WORKTREE = '/tmp/qaap-worktrees/alice/e895ac21';

const summary = (cwd: string | undefined, extra: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO => ({
    id: 'conv-1', cwd, agentId: 'claude', title: 'chat', status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 1, ...extra,
} as QaapAgentConversationSummaryDTO);

const card = (id: string, cwd: string | undefined, extra: Partial<MobileProjectEntry> = {}): MobileProjectEntry => ({
    id, name: id, uri: cwd ? FileUri.create(cwd) : undefined,
    color: '#000', branch: 'main', status: 'idle', task: '', progress: 0, agents: [],
    lastActive: '—', tokens: '—', cost: '—', pinned: false, isCurrent: false, ...extra,
} as MobileProjectEntry);

const projectCwd = (project: MobileProjectEntry): string | undefined => project.uri?.path.fsPath();

describe('resolveWorkHubDeepLinkProject', () => {
    const githubCard = card('github:acme/web', GITHUB_CLONE, { github: { owner: 'acme', name: 'web' } } as Partial<MobileProjectEntry>);
    const unrelatedCurrent = card('github:acme/api', '/workspace/repos/users/alice/acme/api', { isCurrent: true });

    it('still opens a GitHub project conversation under its catalog card', () => {
        const project = resolveWorkHubDeepLinkProject([unrelatedCurrent, githubCard], summary(GITHUB_CLONE), { projectCwd });
        expect(project?.id).to.equal('github:acme/web');
    });

    it('matches a GitHub card by canonical identity when the conversation ran in the legacy clone path', () => {
        const project = resolveWorkHubDeepLinkProject([unrelatedCurrent, githubCard], summary('/workspace/repos/acme/web/'), { projectCwd });
        expect(project?.id).to.equal('github:acme/web');
    });

    it('opens a local project conversation under its own ws: card, never the unrelated current card', () => {
        const project = resolveWorkHubDeepLinkProject([unrelatedCurrent, githubCard], summary(LOCAL_PROJECT), { projectCwd });
        expect(project?.id).to.equal(conversationCwdProjectId(LOCAL_PROJECT));
        expect(project?.uri?.path.toString()).to.equal(LOCAL_PROJECT);
    });

    it('opens a local project under its catalog card when the browser has one (custom: entry)', () => {
        const custom = card('custom:notes', LOCAL_PROJECT);
        const project = resolveWorkHubDeepLinkProject([unrelatedCurrent, custom], summary(LOCAL_PROJECT), { projectCwd });
        expect(project?.id).to.equal('custom:notes');
    });

    it('opens a local project even when the catalog is empty (fresh browser)', () => {
        const project = resolveWorkHubDeepLinkProject([], summary(LOCAL_PROJECT), { projectCwd });
        expect(project?.id).to.equal(conversationCwdProjectId(LOCAL_PROJECT));
    });

    it('opens a task worktree conversation under its source GitHub project card', () => {
        const project = resolveWorkHubDeepLinkProject([unrelatedCurrent, githubCard],
            summary(WORKTREE, { parallelBaseCwd: GITHUB_CLONE, worktreeOrdinal: 1 }), { projectCwd });
        expect(project?.id).to.equal('github:acme/web');
    });

    it('opens a task worktree of a local project under the local source card, not a worktree card', () => {
        const project = resolveWorkHubDeepLinkProject([unrelatedCurrent],
            summary(WORKTREE, { parallelBaseCwd: LOCAL_PROJECT, worktreeOrdinal: 1 }), { projectCwd });
        expect(project?.id).to.equal(conversationCwdProjectId(LOCAL_PROJECT));
    });

    it('opens an archived conversation under its own card too', () => {
        const project = resolveWorkHubDeepLinkProject([unrelatedCurrent], summary(LOCAL_PROJECT, { archived: true }), { projectCwd });
        expect(project?.id).to.equal(conversationCwdProjectId(LOCAL_PROJECT));
    });

    it('uses the current card only when the conversation has no cwd at all', () => {
        const project = resolveWorkHubDeepLinkProject([githubCard, unrelatedCurrent], summary(undefined), { projectCwd });
        expect(project?.id).to.equal('github:acme/api');
    });
});
