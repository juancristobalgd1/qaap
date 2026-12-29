// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FileUri } from '@theia/core/lib/common/file-uri';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { resolveQaapWorktreeLabelsByCwd } from '@theia/qaap-shared-core/lib/common/qaap-worktree-label';
import { qaapProjectRemovalIdentity } from '@theia/qaap-shared-core/lib/common/qaap-project-removal-identity';
import { qaapCloneRootIdentity, qaapProjectCloneIdentities } from '@theia/qaap-shared-core/lib/common/qaap-project-clone-identity';

const projectIdForUri = (uri: { toString(): string }): string => `ws:${uri.toString()}`;

/** Id of the synthetic sidebar project that stands for a conversation cwd. */
export const conversationCwdProjectId = (cwd: string): string => projectIdForUri(FileUri.create(cwd));

// Trailing separators are dropped: `…/repo/` and `…/repo` are the same folder.
const uriKey = (uri: { toString(): string } | undefined): string | undefined => uri?.toString().toLowerCase().replace(/\/+$/, '');

/**
 * Source clone of the conversation's worktree: `parallelBaseCwd` of a Qaap task worktree, else the clone a linked
 * worktree made outside Qaap (the IDE's "Git: Create Worktree") was added from. Display only: a worktree is never a
 * project of its own. `undefined` when the conversation does not run in a worktree.
 */
export const conversationWorktreeSourceCwd = (summary: QaapAgentConversationSummaryDTO): string | undefined =>
    summary.parallelBaseCwd ?? summary.linkedWorktreeSourceCwd;

/**
 * Source clone ({@link conversationWorktreeSourceCwd}) of the worktree at `uri`, from the conversations run in it, or
 * `undefined` when `uri` is not a known worktree.
 */
export const worktreeSourceCwdOf = (
    uri: { toString(): string } | undefined,
    summaries: readonly QaapAgentConversationSummaryDTO[],
): string | undefined => {
    const key = uriKey(uri);
    if (!key) {
        return undefined;
    }
    const summary = summaries.find(candidate => !!candidate.cwd && !!conversationWorktreeSourceCwd(candidate)
        && uriKey(FileUri.create(candidate.cwd)) === key);
    return summary ? conversationWorktreeSourceCwd(summary) : undefined;
};

type CwdKeyLookup = (cwd: string) => string;

// Share only normalized keys within a single merge or standalone resolver. A cwd can belong to
// different projects depending on the conversation's parent and worktree links.
const createCwdKeyLookup = (): CwdKeyLookup => {
    const keys = new Map<string, string>();
    return cwd => {
        let key = keys.get(cwd);
        if (key === undefined) {
            key = uriKey(FileUri.create(cwd))!;
            keys.set(cwd, key);
        }
        return key;
    };
};

interface ConversationProjectSources {
    /** Project clone of the conversation when it is not its own cwd; `undefined` when it runs in the project itself. */
    sourceOf(summary: QaapAgentConversationSummaryDTO): string | undefined;
    /** `path` followed through known worktrees to the clone they came from (`path` itself when it is no known worktree). */
    resolvePath(path: string | undefined): string | undefined;
}

/**
 * The project a conversation belongs to when it does not run in the project's own clone, for the "never list a project
 * twice" rule. A delegated helper belongs to its parent's project, whatever its own cwd says: a helper delegated from a
 * task that itself runs in a worktree gets that worktree as its `parallelBaseCwd` (a worktree of a worktree), and a
 * conversation moved to a device and mirrored back is rewritten under the clone while its helpers' copies still name the
 * parent's old worktree. A worktree source that is itself a known worktree is followed to its own source.
 */
export const resolveConversationProjectSources = (summaries: readonly QaapAgentConversationSummaryDTO[]): ConversationProjectSources =>
    createConversationProjectSources(summaries, createCwdKeyLookup());

const createConversationProjectSources = (
    summaries: readonly QaapAgentConversationSummaryDTO[],
    keyFor: CwdKeyLookup,
): ConversationProjectSources => {
    const byId = new Map<string, QaapAgentConversationSummaryDTO>();
    const directSources = new Map<string, string>();
    for (const summary of summaries) {
        byId.set(summary.id, summary);
        const source = conversationWorktreeSourceCwd(summary);
        if (summary.cwd && source) {
            directSources.set(keyFor(summary.cwd), source);
        }
    }
    const resolvePath = (path: string | undefined): string | undefined => {
        if (directSources.size === 0) {
            return path;
        }
        let visited: Set<string> | undefined;
        let current = path;
        while (current) {
            const key = keyFor(current);
            const next = directSources.get(key);
            if (!next || visited?.has(key)) {
                break;
            }
            visited ??= new Set();
            visited.add(key);
            current = next;
        }
        return current;
    };
    const projectCwdOf = (summary: QaapAgentConversationSummaryDTO, visited?: Set<string>): string | undefined => {
        const parent = summary.parentConversationId ? byId.get(summary.parentConversationId) : undefined;
        if (parent && !visited?.has(parent.id)) {
            visited ??= new Set();
            visited.add(summary.id);
            return projectCwdOf(parent, visited);
        }
        return resolvePath(conversationWorktreeSourceCwd(summary) ?? summary.cwd);
    };
    return {
        resolvePath,
        sourceOf: summary => {
            const project = projectCwdOf(summary);
            return project && summary.cwd && project !== summary.cwd && keyFor(project) !== keyFor(summary.cwd) ? project : undefined;
        },
    };
};

/**
 * Add a synthetic project for every conversation cwd that no catalog project covers, so authenticated
 * history stays reachable before the repository catalog loads. Worktree conversations (cwd is a hash
 * directory under the worktrees root, `parallelBaseCwd` is the source repo) are named
 * `<projectName>_<n>` instead of the hash; existing synthetic entries are relabelled in place so a
 * label that arrives later (e.g. after a server backfill) replaces the hash.
 *
 * @param isRemovalPending projects the user is deleting right now — never re-synthesized from the
 *        thread store while the optimistic delete is in flight.
 * @param removedProjects identities the user removed (see `qaapProjectRemovalIdentity`): conversations whose
 *        cwd (or worktree source, `parallelBaseCwd`) is in such a clone never bring its card back, and a
 *        catalog or cached card of a worktree checked out from such a clone is dropped.
 *
 * Archived conversations never add a card: the hub does not list them, and the server archives the
 * conversations of a removed project, whose card they would otherwise bring back.
 *
 * A cwd is covered by a catalog card when both resolve to the same canonical `github:owner/repo`
 * identity, not only when the URIs are byte-identical: a github card without a clone URI yet, a
 * conversation recorded under the legacy flat clone path (`repos/<owner>/<repo>`) while the card
 * carries the per-user one (`repos/users/<login>/<owner>/<repo>`), a trailing slash or a casing
 * difference all used to synthesize a second card with the same name next to the real one.
 */
export const mergeConversationCwdProjects = (
    projects: readonly MobileProjectEntry[],
    summaries: readonly QaapAgentConversationSummaryDTO[],
    isRemovalPending: (projectId: string, uri: { toString(): string }) => boolean = () => false,
    removedProjects: ReadonlySet<string> = new Set(),
): MobileProjectEntry[] => {
    const keyFor = createCwdKeyLookup();
    const inRemovedProject = (cwd: string | undefined): boolean => {
        const identity = removedProjects.size > 0 ? qaapProjectRemovalIdentity(cwd) : undefined;
        return !!identity && removedProjects.has(identity);
    };
    // Synthetic `ws:` cards (from an earlier merge) never claim: the deduplicated catalog keeps a `ws:`
    // card next to a github card of the same repo only when the `ws:` one was synthesized here.
    // `MobileProjectsConversationIndexUi.conversationsForProject` lists a claimed cwd's conversations
    // under the claiming card through the same `qaapProjectCloneIdentities` rule, so none is hidden.
    const catalogIdentities = new Set(projects.flatMap(qaapProjectCloneIdentities));
    const coveredByCatalog = (cwd: string | undefined): boolean => {
        const identity = qaapCloneRootIdentity(cwd);
        return !!identity && catalogIdentities.has(identity);
    };
    // The card of the workspace open right now also claims, so it is matched against the other cards only.
    const nonSyntheticIdentities = new Set(projects.filter(project => !project.id.startsWith('ws:')).flatMap(qaapProjectCloneIdentities));
    const absorbedCurrentIdentities = new Set<string>();
    const byUri = new Map<string, MobileProjectEntry>();
    for (const project of projects) {
        const key = uriKey(project.uri);
        if (key && !byUri.has(key)) {
            byUri.set(key, project);
        }
    }
    const labelsByCwd = resolveQaapWorktreeLabelsByCwd(summaries, baseCwd => byUri.get(keyFor(baseCwd))?.name);
    const labelsByUri = new Map<string, string>();
    for (const [cwd, label] of labelsByCwd) {
        labelsByUri.set(keyFor(cwd), label);
    }

    // Task worktrees (`parallelBaseCwd`) and linked worktrees the IDE made (`linkedWorktreeSourceCwd`) alike, resolved to
    // the project they belong to (see resolveConversationProjectSources).
    const projectSources = createConversationProjectSources(summaries, keyFor);
    const worktreeSources = new Map<string, string>();
    for (const summary of summaries) {
        const source = projectSources.sourceOf(summary);
        if (summary.cwd && source) {
            worktreeSources.set(keyFor(summary.cwd), source);
        }
    }

    // NEVER list a project twice. A task worktree (cwd under the worktrees root, `parallelBaseCwd` = its source clone)
    // is not a project: its conversations are listed under the source project's card (conversationsForProject →
    // getVariantsForBaseCwd). Only a worktree whose source has no card at all keeps a `<project>_<n>` card, so its
    // conversations stay reachable.
    const sourceCardKeys = new Set(projects
        .filter(project => !worktreeSources.has(uriKey(project.uri) ?? ''))
        .map(project => uriKey(project.uri))
        .filter((key): key is string => !!key));
    const sourceHasCard = (baseCwd: string | undefined): boolean => !!baseCwd
        && (sourceCardKeys.has(keyFor(baseCwd)) || coveredByCatalog(baseCwd));

    const merged = projects.flatMap(project => {
        if (!project.id.startsWith('ws:')) {
            return [project];
        }
        const key = uriKey(project.uri);
        const worktreeSourceCwd = key ? worktreeSources.get(key) ?? projectSources.resolvePath(project.worktreeSourceCwd) : undefined;
        if (sourceHasCard(worktreeSourceCwd)) {
            return [];
        }
        // Before the current-card shortcut: a worktree open right now must not keep a removed source's card.
        if (inRemovedProject(worktreeSourceCwd) || inRemovedProject(project.uri?.path.toString())) {
            return [];
        }
        if (project.isCurrent) {
            // The open workspace is a clone of a repository that already has a card: that card becomes the
            // current one instead of listing the same repository twice.
            const identities = qaapProjectCloneIdentities(project);
            if (identities.some(identity => nonSyntheticIdentities.has(identity))) {
                identities.forEach(identity => absorbedCurrentIdentities.add(identity));
                return [];
            }
            return [project];
        }
        if (coveredByCatalog(project.uri?.path.toString())) {
            return [];
        }
        const label = key ? labelsByUri.get(key) : undefined;
        const relabelled = label && label !== project.name ? { ...project, name: label } : project;
        return [worktreeSourceCwd && worktreeSourceCwd !== relabelled.worktreeSourceCwd ? { ...relabelled, worktreeSourceCwd } : relabelled];
    });
    if (absorbedCurrentIdentities.size > 0) {
        for (let index = 0; index < merged.length; index++) {
            const project = merged[index];
            if (!project.isCurrent && qaapProjectCloneIdentities(project).some(identity => absorbedCurrentIdentities.has(identity))) {
                merged[index] = { ...project, isCurrent: true };
            }
        }
    }
    const seen = new Set(merged.map(project => uriKey(project.uri)).filter((key): key is string => !!key));
    for (const summary of summaries) {
        const sourceCwd = projectSources.sourceOf(summary);
        if (!summary.cwd || summary.archived || inRemovedProject(summary.cwd) || inRemovedProject(sourceCwd)) {
            continue;
        }
        const key = keyFor(summary.cwd);
        if (seen.has(key) || coveredByCatalog(summary.cwd) || sourceHasCard(sourceCwd)) {
            continue;
        }
        const uri = FileUri.create(summary.cwd);
        const id = projectIdForUri(uri);
        if (isRemovalPending(id, uri)) {
            continue;
        }
        seen.add(key);
        merged.push({
            id, name: labelsByUri.get(key) ?? uri.path.base, uri, ...(sourceCwd ? { worktreeSourceCwd: sourceCwd } : {}),
            color: 'var(--theia-descriptionForeground)', branch: '', status: 'idle',
            task: '', progress: 0, agents: [], lastActive: '', tokens: '—', cost: '—', pinned: false, isCurrent: false
        });
    }
    // Final pass over the whole list (a source card may have been synthesized above): drop every worktree card whose
    // source project has a card. A project is never listed twice.
    const isWorktreeCard = (project: MobileProjectEntry): boolean => !!project.worktreeSourceCwd || worktreeSources.has(uriKey(project.uri) ?? '');
    const finalSourceKeys = new Set(merged.filter(project => !isWorktreeCard(project))
        .map(project => uriKey(project.uri))
        .filter((key): key is string => !!key));
    return merged.filter(project => {
        if (!project.id.startsWith('ws:') || !isWorktreeCard(project)) {
            return true;
        }
        const source = worktreeSources.get(uriKey(project.uri) ?? '') ?? projectSources.resolvePath(project.worktreeSourceCwd);
        return !source || !(finalSourceKeys.has(keyFor(source)) || coveredByCatalog(source));
    });
};
