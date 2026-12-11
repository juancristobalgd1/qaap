// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { normalizeQaapPluginRef, parseGithubRepositoryReference } from './qaap-plugin-manifest';

/** A marketplace source as the owner typed it, classified. `ref` is the optional branch, tag or commit. */
export type QaapMarketplaceSourceInput =
    | { readonly kind: 'github'; readonly repo: string; readonly ref?: string }
    | { readonly kind: 'directory'; readonly path: string };

/**
 * Why a typed source is refused before any request is made:
 * - `invalid-input`: empty, or not enough to tell what it is (a bare word, a half-typed ref).
 * - `relative-path`: a path that is not absolute; only absolute local paths are accepted.
 * - `unsupported-host`: a git host other than GitHub (GitLab, Bitbucket, `git@…` addresses).
 */
export type QaapMarketplaceSourceRejection = 'invalid-input' | 'relative-path' | 'unsupported-host';

/**
 * Classifies what the owner typed in the Add marketplace dialog. GitHub accepts `owner/repo`, `https://github.com/owner/repo`,
 * the `.git` form, and an optional `#ref` or `@ref` suffix. An absolute path is a local source (desktop only; the caller
 * decides whether local sources are allowed). Everything else is a rejection with a stable reason.
 */
export function classifyQaapMarketplaceSource(value: string): QaapMarketplaceSourceInput | QaapMarketplaceSourceRejection {
    const text = value.trim();
    if (!text || text.includes('\0')) {
        return 'invalid-input';
    }
    if (isAbsoluteLocalPath(text)) {
        return { kind: 'directory', path: text };
    }
    if (text.startsWith('.') || text.startsWith('~')) {
        return 'relative-path';
    }
    let base: string;
    let rawRef: string | undefined;
    const bare = /^github\.com\//i.test(text) ? `https://${text}` : text;
    if (bare.includes('://')) {
        const hash = bare.indexOf('#');
        base = hash >= 0 ? bare.slice(0, hash) : bare;
        rawRef = hash >= 0 ? bare.slice(hash + 1) : undefined;
    } else if (text.startsWith('git@')) {
        return 'unsupported-host';
    } else {
        const short = /^([^/\s@#]+\/[^/\s@#]+)(?:[@#](.+))?$/.exec(text);
        if (!short) {
            return text.includes('/') ? 'unsupported-host' : 'invalid-input';
        }
        base = short[1];
        rawRef = short[2];
    }
    const ref = rawRef === undefined ? undefined : normalizeQaapPluginRef(rawRef);
    if (rawRef !== undefined && ref === undefined) {
        return 'invalid-input';
    }
    const reference = parseGithubRepositoryReference(base);
    if (!reference) {
        return 'unsupported-host';
    }
    return ref === undefined ? { kind: 'github', repo: reference.repo } : { kind: 'github', repo: reference.repo, ref };
}

/** POSIX absolute, Windows drive (`C:\` or `C:/`) or UNC (`\\server\share`). */
export function isAbsoluteLocalPath(value: string): boolean {
    return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}
