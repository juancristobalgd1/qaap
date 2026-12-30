// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isQaapTaskWorktreeCwd } from '@theia/qaap-shared-core/lib/common/qaap-worktree-workspace';
import { toQaapWorkspaceUrlPath } from '@theia/qaap-adapters/lib/common/qaap-workspace-url-path';

/**
 * The workspace path in the URL fragment (`#/workspace/repos/…`) picks the Work Hub project.
 *
 * Theia's WorkspaceService reads the fragment only at boot and rewrites it to the open workspace on every load, so
 * a plain F5 always carries a fragment too. To tell "the user typed or followed a URL to another project" from
 * "the same tab reloaded", the last fragment this tab saw is kept in `sessionStorage` (this tab only, like the
 * conversation tab strip it arbitrates; never the surface choice, which stays with the reload-default rule).
 */

/** sessionStorage key: decoded workspace path of the last URL fragment this browser tab saw. */
export const QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY = 'qaap.workHub.lastUrlWorkspacePath';

/** Theia's "open an empty window" fragment (`DEFAULT_WINDOW_HASH`). */
const EMPTY_WINDOW_FRAGMENT = '!empty';

/** Decoded, trailing-slash-free workspace path of a `location.hash`, or undefined when it names none. */
export function parseQaapUrlWorkspacePath(hash: string | undefined): string | undefined {
    if (!hash || hash.length <= 1) {
        return undefined;
    }
    let path = hash.startsWith('#') ? hash.substring(1) : hash;
    if (path === EMPTY_WINDOW_FRAGMENT) {
        return undefined;
    }
    try {
        path = decodeURI(path);
    } catch {
        return undefined;
    }
    return normalizeQaapWorkspacePath(path);
}

/** Absolute path without trailing slashes; undefined for empty or relative values. */
export function normalizeQaapWorkspacePath(path: string | undefined): string | undefined {
    const trimmed = path?.trim();
    if (!trimmed || !trimmed.startsWith('/')) {
        return undefined;
    }
    const normalized = trimmed.replace(/\/+$/, '');
    return normalized || '/';
}

/**
 * Whether two workspace paths name the same folder. Compared in their login-independent form, so the short address of
 * a hosted clone (`/{owner}/{repo}`) and its long one, or a long last-seen value stored before the short form, match.
 */
function isSameQaapWorkspacePath(first: string | undefined, second: string | undefined): boolean {
    return first !== undefined && second !== undefined && toQaapWorkspaceUrlPath(first) === toQaapWorkspaceUrlPath(second);
}

/** True when `cwd` is `root` or lies inside it. */
export function isQaapPathInsideWorkspace(root: string, cwd: string | undefined): boolean {
    const normalized = normalizeQaapWorkspacePath(cwd);
    if (!normalized) {
        return false;
    }
    const canonicalRoot = toQaapWorkspaceUrlPath(root);
    const canonicalCwd = toQaapWorkspaceUrlPath(normalized);
    return canonicalCwd === canonicalRoot || canonicalCwd.startsWith(canonicalRoot === '/' ? '/' : `${canonicalRoot}/`);
}

/**
 * The workspace path a page load was explicitly sent to: the fragment, unless this tab already saw that same
 * fragment (a plain reload, where the restored tab strip keeps priority).
 */
export function resolveQaapExplicitUrlWorkspacePath(fragmentPath: string | undefined, lastSeenPath: string | undefined): string | undefined {
    // A task worktree fragment is written by "Open IDE", not typed to pick a project: it has no card.
    return fragmentPath && !isSameQaapWorkspacePath(fragmentPath, lastSeenPath) && !isQaapTaskWorktreeCwd(fragmentPath) ? fragmentPath : undefined;
}

/** The project whose folder is exactly `workspacePath` (short or long address of the same folder). */
export function findQaapProjectForUrlWorkspace<T>(
    projects: readonly T[],
    workspacePath: string,
    cwdOf: (project: T) => string | undefined,
): T | undefined {
    return projects.find(project => isSameQaapWorkspacePath(normalizeQaapWorkspacePath(cwdOf(project)), workspacePath));
}

/**
 * Whether the reload restore may reopen a conversation: always without an explicit URL workspace; with one, only a
 * conversation of that workspace (an unknown cwd loses to the URL).
 */
export function shouldRestoreConversationForUrlWorkspace(explicitPath: string | undefined, conversationCwd: string | undefined): boolean {
    return !explicitPath || isQaapPathInsideWorkspace(explicitPath, conversationCwd);
}

/**
 * Whether a `hashchange` in a loaded tab should move Work Hub to the fragment's project. Ignores fragments that
 * name no workspace and the one WorkspaceService writes for the workspace already open.
 */
export function shouldFollowQaapUrlWorkspaceChange(fragmentPath: string | undefined, currentWorkspacePath: string | undefined): fragmentPath is string {
    return !!fragmentPath && !isQaapTaskWorktreeCwd(fragmentPath) && !isSameQaapWorkspacePath(fragmentPath, normalizeQaapWorkspacePath(currentWorkspacePath));
}

/** The tab's sessionStorage, or undefined where it is unavailable. */
export function qaapUrlWorkspaceStorage(view: Window | undefined): Storage | undefined {
    try {
        return view?.sessionStorage;
    } catch {
        return undefined;
    }
}

function readLastSeenUrlWorkspacePath(storage: Storage | undefined): string | undefined {
    try {
        return storage?.getItem(QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY) ?? undefined;
    } catch {
        return undefined;
    }
}

/** Records the fragment path this tab saw, so the next reload of it is not taken for a navigation. */
export function rememberQaapUrlWorkspacePath(storage: Storage | undefined, path: string | undefined): void {
    try {
        if (path) {
            storage?.setItem(QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY, path);
        } else {
            storage?.removeItem(QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY);
        }
    } catch {
        /* sessionStorage unavailable: every load counts as a plain reload */
    }
}

/** What a `hashchange` to a workspace path does in a loaded Work Hub tab. */
export type QaapUrlWorkspaceHashChangeAction =
    /** The fragment names no workspace (message anchor, empty): nothing happens and nothing is remembered. */
    | 'ignore'
    /** WorkspaceService wrote the workspace already open: remember it as seen, change nothing. */
    | 'remember'
    /** Another workspace whose project the list does not know yet: keep it pending, remember nothing. */
    | 'pending'
    /** Select the project; the panel is not showing (or already shows it), so the next render paints it. */
    | 'select'
    /** Select the project and open a new chat in it, like the sidebar's New task. */
    | 'open';

export interface QaapUrlWorkspaceHashChangeInput {
    readonly fragmentPath: string | undefined;
    readonly currentWorkspacePath: string | undefined;
    readonly projectFound: boolean;
    /** Project the header (and composer chip) shows BEFORE the selection changes. */
    readonly shownProjectId: string | undefined;
    readonly targetProjectId: string | undefined;
    readonly panelShowing: boolean;
}

/**
 * Decides a fragment change. The shown project must be read before the URL project is selected: comparing after
 * the selection made the idle shell report the new project as already shown, so nothing repainted.
 */
export function resolveQaapUrlWorkspaceHashChange(input: QaapUrlWorkspaceHashChangeInput): QaapUrlWorkspaceHashChangeAction {
    if (!input.fragmentPath) {
        return 'ignore';
    }
    if (!shouldFollowQaapUrlWorkspaceChange(input.fragmentPath, input.currentWorkspacePath)) {
        return 'remember';
    }
    if (!input.projectFound) {
        return 'pending';
    }
    if (!input.panelShowing || input.shownProjectId === input.targetProjectId) {
        return 'select';
    }
    return 'open';
}

const bootPathByWindow = new WeakMap<Window, { readonly path: string | undefined }>();

/**
 * The explicit URL workspace of this page load, computed once per window (several Work Hub panels may ask). It is
 * NOT recorded as seen here: the panel records it once its project is selected, so a load that could not switch
 * does not turn the next F5 into a "plain reload".
 */
export function captureQaapExplicitUrlWorkspacePath(view: Window | undefined): string | undefined {
    if (!view) {
        return undefined;
    }
    const cached = bootPathByWindow.get(view);
    if (cached) {
        return cached.path;
    }
    const storage = qaapUrlWorkspaceStorage(view);
    const fragmentPath = parseQaapUrlWorkspacePath(view.location?.hash);
    const path = resolveQaapExplicitUrlWorkspacePath(fragmentPath, readLastSeenUrlWorkspacePath(storage));
    bootPathByWindow.set(view, { path });
    return path;
}
