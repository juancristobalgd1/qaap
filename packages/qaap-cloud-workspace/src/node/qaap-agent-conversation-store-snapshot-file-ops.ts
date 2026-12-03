// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapTreeSnapshotFileOps } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import { runMutatingCommandExtracted } from './qaap-agent-conversation-store-render2';

/**
 * File operations for the store's throwaway snapshot index when git runs as another identity than this process.
 *
 * In a per-tenant backend this process is root without CAP_DAC_OVERRIDE while a task worktree's git directory
 * belongs to the agent uid, so copying the seed index or removing the temporary files with plain `fs` fails:
 * the snapshot would fall back to a cold `read-tree HEAD` + `add -A` (seconds on a large repository) and leak
 * a throwaway index per snapshot. The copy and the removal therefore go through the same tenant wrapper as
 * `mutatingGit`, so they run as the identity that runs git.
 *
 * Returns `undefined` (the default `fs` operations) when git runs as this process.
 */
export function tenantSnapshotFileOps(ctx: QaapAgentConversationStoreContext, cwd: string): QaapTreeSnapshotFileOps | undefined {
    if (!ctx.tenantSpawn.runsAsAnotherIdentity(cwd)) {
        return undefined;
    }
    return {
        // `cp -p` keeps the timestamps the racy-git check relies on, like the default copy does.
        copyIndex: async (source, target) => {
            const result = await runMutatingCommandExtracted(ctx, cwd, 'cp', ['-p', '--', source, target]);
            if (result.status !== 0) {
                throw new Error(`cp failed (${result.status ?? 'no status'}): ${result.stderr.trim()}`);
            }
        },
        remove: async files => {
            await runMutatingCommandExtracted(ctx, cwd, 'rm', ['-f', '--', ...files]);
        },
    };
}
