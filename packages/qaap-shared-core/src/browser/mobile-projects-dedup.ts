// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import URI from '@theia/core/lib/common/uri';
import { parseGithubFullNameFromWorkspacePath, parseQaapWorkspaceRepoRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import type { MobileProjectEntry } from './mobile-projects-types';
import { qaapProjectRemovalIdentity } from '../common/qaap-project-removal-identity';

export interface MobileProjectDedupContext {
    normalizeName(name: string | undefined): string | undefined;
    cwdFromUri(uri: URI | undefined): string | undefined;
    projectActivityTime(project: MobileProjectEntry): number;
}

/** Collapse workspace/github/recent cards that describe the same repository. */
export function deduplicateMobileProjectEntries(
    entries: readonly MobileProjectEntry[],
    ctx: MobileProjectDedupContext,
): MobileProjectEntry[] {
    if (entries.length <= 1) {
        return [...entries];
    }
    const sorted = [...entries].sort((a, b) => compareProjectEntryPrecedence(a, b, ctx));
    const kept: MobileProjectEntry[] = [];
    const claimedBy = new Map<string, MobileProjectEntry>();

    for (const project of sorted) {
        const { claims, probes } = collectProjectDeduplicationKeys(project, ctx);
        const duplicateOf = (key: string): boolean => {
            const claimant = claimedBy.get(key);
            if (!claimant) {
                return false;
            }
            // A display-name match is NOT a duplicate when both sides carry github identities
            // with different owners — alice/demo and bob/demo are provably distinct repos.
            if (key.startsWith('name:') && project.github && claimant.github
                && project.github.owner.toLowerCase() !== claimant.github.owner.toLowerCase()) {
                return false;
            }
            return true;
        };
        if (claims.some(duplicateOf) || probes.some(duplicateOf)) {
            continue;
        }
        for (const key of claims) {
            claimedBy.set(key, project);
        }
        kept.push(project);
    }
    return kept;
}

/**
 * Gives each card without `github` the identity of the GitHub card of the same managed clone. A repository opened in the
 * IDE is listed as a `recent:`/`ws:` card that wins over its `github:` one, and without the identity Work Hub treats
 * it as a local project (no "Create PR"). Only for a card whose own path is the per-user clone: opening a card with
 * `github` opens that clone, so a legacy `repos/{owner}/{repo}` checkout keeps opening by its path.
 */
export function inheritGithubIdentity(
    entries: readonly MobileProjectEntry[],
    githubCards: readonly MobileProjectEntry[],
    cwdFromUri: (uri: URI | undefined) => string | undefined,
): MobileProjectEntry[] {
    return entries.map(entry => {
        const cwd = entry.github ? undefined : cwdFromUri(entry.uri);
        const clone = cwd ? parseQaapWorkspaceRepoRoot(cwd) : undefined;
        if (!clone?.login) {
            return entry;
        }
        const fullName = `${clone.owner}/${clone.repo}`;
        const matches = githubCards.filter(card => card.github?.fullName.toLowerCase() === fullName.toLowerCase());
        // Session keys can be lower-cased; prefer the card spelled like the folder.
        const github = (matches.find(card => card.github?.fullName === fullName) ?? matches[0])?.github;
        return github ? { ...entry, github } : entry;
    });
}

function compareProjectEntryPrecedence(
    a: MobileProjectEntry,
    b: MobileProjectEntry,
    ctx: MobileProjectDedupContext,
): number {
    return projectEntryPrecedence(a, ctx) - projectEntryPrecedence(b, ctx);
}

function projectEntryPrecedence(project: MobileProjectEntry, ctx: MobileProjectDedupContext): number {
    let score = 0;
    if (project.isCurrent) {
        score -= 1_000_000;
    }
    if (project.id.startsWith('ws:')) {
        score -= 10_000;
    } else if (project.id.startsWith('recent:')) {
        score -= 5_000;
    } else if (project.id.startsWith('github:')) {
        score -= 1_000;
    }
    if (project.uri) {
        score -= 100;
    }
    if (project.pinned) {
        score -= 50;
    }
    score -= ctx.projectActivityTime(project) / 1_000_000_000;
    return score;
}

/**
 * `claims` identify this project and are registered so later (lower-precedence) entries collapse
 * into it. `probes` are only checked against already-claimed keys, never registered.
 *
 * The display name is a claim ONLY for the current workspace and a probe for everything else:
 * the current repo often appears again as a github/custom/recent card whose URI takes a different
 * form (legacy flat path vs per-user clone path, trailing slash), so the exact uri/cwd keys miss
 * and the name is the only stable link. Registering the name for non-current entries would
 * wrongly merge distinct repos that merely share a basename (forks, alpha/demo vs beta/demo) —
 * as a probe, same-named non-current entries still coexist with each other.
 */
function collectProjectDeduplicationKeys(
    project: MobileProjectEntry,
    ctx: MobileProjectDedupContext,
): { claims: string[]; probes: string[] } {
    const claims = new Set<string>();
    const probes = new Set<string>();

    const uri = project.uri?.toString();
    if (uri) {
        claims.add(`uri:${uri}`);
    }

    if (project.github) {
        claims.add(`github:${project.github.owner}/${project.github.name}`.toLowerCase());
    } else {
        const inferredGithub = inferGithubKeyFromWorkspacePath(ctx.cwdFromUri(project.uri));
        if (inferredGithub) {
            // Link recent/ws cards to the matching github: session row even when URIs differ
            // (legacy flat clone vs per-user path) or the github card has no uri yet.
            claims.add(inferredGithub);
        }
    }

    const cwd = ctx.cwdFromUri(project.uri);
    if (cwd) {
        claims.add(`cwd:${cwd.toLowerCase()}`);
    }

    const displayName = ctx.normalizeName(project.name);
    if (displayName) {
        if (project.isCurrent) {
            claims.add(`name:${displayName}`);
        } else {
            probes.add(`name:${displayName}`);
        }
    }

    return { claims: [...claims], probes: [...probes] };
}

function inferGithubKeyFromWorkspacePath(cwd: string | undefined): string | undefined {
    if (!cwd) {
        return undefined;
    }
    const fullName = parseGithubFullNameFromWorkspacePath(cwd);
    return fullName ? `github:${fullName}`.toLowerCase() : undefined;
}

/**
 * Drop hub cards of projects the user removed (`github:owner/repo` identities, see
 * {@link qaapProjectRemovalIdentity}), whether the card carries the GitHub repository, a
 * `ws:`/`recent:` id or only a clone path. The server stays authoritative: re-importing clears the removal.
 */
export function withoutRemovedMobileProjects(
    entries: readonly MobileProjectEntry[],
    removedProjects: ReadonlySet<string>,
    cwdFromUri: (uri: URI | undefined) => string | undefined,
): MobileProjectEntry[] {
    if (removedProjects.size === 0) {
        return [...entries];
    }
    const isRemoved = (key: string | undefined): boolean => {
        const identity = qaapProjectRemovalIdentity(key);
        return !!identity && removedProjects.has(identity);
    };
    return entries.filter(entry => !(
        (entry.github && isRemoved(`github:${entry.github.fullName}`))
        || isRemoved(entry.id)
        || isRemoved(entry.uri?.toString())
        || isRemoved(cwdFromUri(entry.uri))
    ));
}
