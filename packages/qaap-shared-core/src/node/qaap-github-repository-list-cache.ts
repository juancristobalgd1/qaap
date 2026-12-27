/********************************************************************************
 * Copyright (C) 2026 and others.
 *
 * This program and the accompanying materials are made available under the
 * terms of the Eclipse Public License v. 2.0 which is available at
 * http://www.eclipse.org/legal/epl-2.0.
 *
 * SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
 ********************************************************************************/

import { createHash } from 'crypto';
import type { QaapGithubRepositorySummary } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';

/** How long a repository listing is reused. Short: a repository created on github.com shows up after at most this. */
export const GITHUB_REPOSITORY_LIST_TTL_MS = 30_000;
const MAX_ENTRIES = 200;

interface Entry {
    readonly repositories: Promise<QaapGithubRepositorySummary[]>;
    expiresAt: number;
}

/**
 * Short cache of `GET /user/repos`, with in-flight sharing. Keyed by a hash of the access token (and API base),
 * so one user's listing can never answer another's, and a new sign-in or account switch starts empty.
 * Failures are never kept.
 */
export class QaapGithubRepositoryListCache {

    protected readonly entries = new Map<string, Entry>();

    get(
        scope: string,
        accessToken: string,
        load: () => Promise<QaapGithubRepositorySummary[]>,
    ): Promise<QaapGithubRepositorySummary[]> {
        const key = this.key(scope, accessToken);
        const cached = this.entries.get(key);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.repositories.then(repositories => repositories.slice());
        }
        const entry: Entry = { repositories: load(), expiresAt: Number.POSITIVE_INFINITY };
        this.entries.delete(key);
        this.entries.set(key, entry);
        while (this.entries.size > MAX_ENTRIES) {
            this.entries.delete(this.entries.keys().next().value!);
        }
        // An entry dropped while loading is no longer in the map: touching it then has no effect.
        entry.repositories.then(
            () => entry.expiresAt = Date.now() + GITHUB_REPOSITORY_LIST_TTL_MS,
            () => {
                if (this.entries.get(key) === entry) {
                    this.entries.delete(key);
                }
            });
        return entry.repositories.then(repositories => repositories.slice());
    }

    /** Forgets one token's listing (GitHub refused or did not find something for it). */
    drop(scope: string, accessToken: string): void {
        this.entries.delete(this.key(scope, accessToken));
    }

    /** Forgets everything: sign-in, sign-out, repository created, removed or cloned. */
    clear(): void {
        this.entries.clear();
    }

    protected key(scope: string, accessToken: string): string {
        return createHash('sha256').update(scope).update('\0').update(accessToken).digest('hex');
    }
}

export const githubRepositoryListCache = new QaapGithubRepositoryListCache();
