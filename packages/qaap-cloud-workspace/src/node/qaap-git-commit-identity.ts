// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapGitPreferences } from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';

/** The author and committer identity of a commit Qaap creates. */
export interface QaapGitCommitIdentity {
    readonly name: string;
    readonly email: string;
}

/**
 * `-c` arguments that give a commit its author and committer (`user.name` / `user.email` cover both, for `commit`,
 * `merge` and `commit-tree`). Passed as execFile arguments, never through a shell.
 */
export function qaapGitCommitIdentityArgs(identity: QaapGitCommitIdentity): string[] {
    return ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`];
}

/**
 * The user's own identity when both of their fields are set (precedence: user preference, then `fallback`, which is the
 * env value where one exists today, else the built-in default).
 */
export function resolveQaapGitCommitIdentity(
    preferences: QaapGitPreferences | undefined,
    fallback: QaapGitCommitIdentity,
): QaapGitCommitIdentity {
    const name = preferences?.commitAuthorName;
    const email = preferences?.commitAuthorEmail;
    return name && email ? { name, email } : fallback;
}
