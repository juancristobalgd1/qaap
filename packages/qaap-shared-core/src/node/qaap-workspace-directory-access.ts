// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Lets the backend hand a directory it created under a hosted user's workspace tree to the agent uid.
 *
 * The tenant agent access is prepared once per tenant root (a recursive sweep at backend start). A directory created
 * later, such as a new local project, is not covered by that sweep, so the agent could not open it. Implementations
 * live in a higher layer (`qaap-cloud-workspace`) and are optional: without a binding the directory keeps the
 * permissions the backend gave it.
 */
export const QaapWorkspaceDirectoryAccess = Symbol('QaapWorkspaceDirectoryAccess');
export interface QaapWorkspaceDirectoryAccess {
    /**
     * Grants the agent uid of `ownerLogin` access to `directories`, which must lie strictly inside that user's own
     * workspace root. Rejects when a directory is outside it, cannot be read, or the grant fails.
     */
    grantAgentAccess(ownerLogin: string, directories: readonly string[]): Promise<void>;
}
