// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FileUri } from '@theia/core/lib/common/file-uri';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isQaapMainChat } from '@theia/qaap-shared-core/lib/common/qaap-main-chat';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { qaapCloneRootIdentity, qaapProjectCloneIdentities } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';
import { conversationWorktreeSourceCwd, createMainChatProject, mergeConversationCwdProjects } from './mobile-projects-sessions-sidebar-conversation-projects';

const nonEmpty = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
};

const uriKey = (uri: { toString(): string } | undefined): string | undefined => uri?.toString().toLowerCase().replace(/\/+$/, '');

/**
 * The Work Hub card a deep-linked conversation (`?qaap_conversation=<id>`, push notification) opens under, resolved
 * the way the sessions sidebar lists it, so the thread lands on the same card a sidebar tap would use:
 *
 * - The catalog is merged with the conversation's cwd ({@link mergeConversationCwdProjects}): a local project
 *   (`…/repos/users/<login>/local/<name>`) has no server catalog entry, so in a fresh browser its card only exists as
 *   the synthetic `ws:` card the sidebar builds from the conversation cwd.
 * - Cards are matched by canonical clone identity (`qaapProjectCloneIdentities` / `qaapCloneRootIdentity`), not only
 *   by literal URI: a legacy clone path, a trailing slash or another casing still resolves to the repository's card.
 * - A task worktree (`parallelBaseCwd` set), or a linked worktree the IDE made (`linkedWorktreeSourceCwd`), opens
 *   under its source project's card, never a `<project>_<n>` card.
 * - A conversation with a cwd never falls back to an unrelated card (the current workspace, the first card). Only a
 *   conversation without any cwd uses the current card, then the first one.
 *
 * @param projectCwd the filesystem cwd of a card (`MobileProjectsService.getProjectCwd`), matched literally too.
 */
export function resolveWorkHubDeepLinkProject(
    projects: readonly MobileProjectEntry[],
    summary: QaapAgentConversationSummaryDTO,
    options: { readonly cwd?: string; readonly projectCwd?: (project: MobileProjectEntry) => string | undefined } = {},
): MobileProjectEntry | undefined {
    const conversationCwd = nonEmpty(summary.cwd) ?? nonEmpty(options.cwd);
    if (conversationCwd && isQaapMainChat(summary)) {
        return createMainChatProject(conversationCwd);
    }
    const sourceCwd = nonEmpty(conversationWorktreeSourceCwd(summary));
    if (!conversationCwd && !sourceCwd) {
        return projects.find(project => project.isCurrent) ?? projects[0];
    }
    // The deep link names one conversation: its cwd (and its worktree's source clone) get a card even when the
    // conversation is archived or the thread store has not loaded it yet.
    const seeds: QaapAgentConversationSummaryDTO[] = [];
    if (sourceCwd) {
        seeds.push({ ...summary, id: `${summary.id}#source`, cwd: sourceCwd, parallelBaseCwd: undefined, linkedWorktreeSourceCwd: undefined, archived: false });
    }
    if (conversationCwd) {
        seeds.push({ ...summary, cwd: conversationCwd, archived: false });
    }
    const merged = mergeConversationCwdProjects(projects, seeds);
    const normalizePath = (value: string | undefined): string => (value ?? '').replace(/\/+$/, '').toLowerCase();
    const cardFor = (cwd: string): MobileProjectEntry | undefined => {
        const key = uriKey(FileUri.create(cwd));
        const path = normalizePath(cwd);
        const identity = qaapCloneRootIdentity(cwd);
        return merged.find(project => uriKey(project.uri) === key)
            ?? (options.projectCwd ? merged.find(project => {
                const projectPath = normalizePath(options.projectCwd!(project));
                return projectPath !== '' && projectPath === path;
            }) : undefined)
            ?? (identity ? merged.find(project => qaapProjectCloneIdentities(project).includes(identity)) : undefined);
    };
    // Source first: a worktree conversation belongs to its source project's card.
    return (sourceCwd ? cardFor(sourceCwd) : undefined) ?? (conversationCwd ? cardFor(conversationCwd) : undefined);
}
