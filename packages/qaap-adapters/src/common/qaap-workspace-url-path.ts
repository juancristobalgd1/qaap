// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { qaapWorktreesContainerSourceName } from './qaap-user-isolation';

/**
 * Short browser addresses of hosted projects.
 *
 * A hosted clone lives at `/workspace/repos/users/{login}/{owner}/{repo}`. The address bar shows the same project as
 * `/#/{owner}/{repo}`: the login is dropped because the signed-in user owns the clone. Folders on disk never move.
 * Pure string logic shared by the browser (no node modules, no window access).
 */

/** The hosted per-user repository root: `/workspace/repos/users/{login}/…`. */
export const QAAP_HOSTED_USERS_ROOT = '/workspace/repos/users';

/**
 * localStorage key of the workspace this device last had open (a `file:` URI). The Work Hub reads it before
 * WorkspaceService has resolved the workspace, and a short address is resolved through it without a session request.
 */
export const QAAP_LAST_WORKSPACE_URI_KEY = 'qaap.mobileProjects.lastWorkspaceUri';

/** A hosted clone: `/workspace/repos/users/{login}/{owner}/{repo}`, identifiers exactly as written in the path. */
export interface QaapHostedCloneLocation {
    readonly login: string;
    readonly owner: string;
    readonly repo: string;
}

const HOSTED_USERS_ROOT_PREFIX = `${QAAP_HOSTED_USERS_ROOT}/`;

/** Splits a hosted per-user path below the root into its segments, or `undefined` when it is not one. */
function hostedSegments(path: string | undefined): string[] | undefined {
    if (!path || !path.startsWith(HOSTED_USERS_ROOT_PREFIX)) {
        return undefined;
    }
    return path.substring(HOSTED_USERS_ROOT_PREFIX.length).split('/');
}

/**
 * The hosted clone `path` names when it is EXACTLY `/workspace/repos/users/{login}/{owner}/{repo}` (trailing slashes
 * tolerated). A subfolder, a legacy flat `/workspace/repos/{owner}/{repo}`, a worktree and a `{repo}.worktrees`
 * container are not a clone and resolve to `undefined`.
 */
export function qaapHostedCloneOfPath(path: string | undefined): QaapHostedCloneLocation | undefined {
    const trimmed = path?.replace(/\/+$/, '');
    const segments = hostedSegments(trimmed);
    if (!segments || segments.length !== 3 || segments.some(segment => !segment)) {
        return undefined;
    }
    const [login, owner, repo] = segments;
    return qaapWorktreesContainerSourceName(repo) ? undefined : { login, owner, repo };
}

/**
 * The login-independent form of a workspace path, used for comparisons and storage keys: an exact hosted clone becomes
 * `/{owner}/{repo}`, a path below one becomes `/{owner}/{repo}/rest`. Any other path is returned unchanged.
 */
export function toQaapWorkspaceUrlPath(path: string): string {
    const clone = qaapHostedCloneOfPath(path);
    if (clone) {
        return `/${clone.owner}/${clone.repo}`;
    }
    const segments = hostedSegments(path);
    if (!segments || segments.length < 4 || segments.slice(0, 3).some(segment => !segment)) {
        return path;
    }
    const [, owner, repo] = segments;
    if (qaapWorktreesContainerSourceName(repo)) {
        return path;
    }
    const cloneLength = HOSTED_USERS_ROOT_PREFIX.length + segments[0].length + 1 + owner.length + 1 + repo.length;
    return `/${owner}/${repo}${path.substring(cloneLength)}`;
}

/**
 * The owner and repository of a short address `/{owner}/{repo}`: exactly two non-empty segments after a single leading
 * slash (trailing slashes tolerated), neither of them `.` or `..`. Any other path (including `//host/…` UNC paths)
 * resolves to `undefined`.
 */
export function parseQaapShortUrlPath(path: string | undefined): { readonly owner: string; readonly repo: string } | undefined {
    if (!path || !path.startsWith('/') || path.startsWith('//')) {
        return undefined;
    }
    const segments = path.replace(/\/+$/, '').substring(1).split('/');
    if (segments.length !== 2) {
        return undefined;
    }
    const [owner, repo] = segments;
    if (!owner || !repo || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
        return undefined;
    }
    return { owner, repo };
}
