// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * An agent that works on Qaap inside Qaap runs these specs with the settings of the server around it (its database, its
 * tenant, its switches) and its real folders, and hundreds fail for that alone. They get none of the settings, and folders
 * of their own. Every server image sets the build; nobody else does.
 */
if (process.env.QAAP_BUILD_SHA) {
    for (const key of Object.keys(process.env)) {
        // The lower-case proxy names win over the ones that a spec sets.
        if (key.startsWith('QAAP_') || /^(https?|no)_proxy$/.test(key)) {
            delete process.env[key];
        }
    }
    // Agents share what they write with their group, and specs check who may write a file.
    process.umask(0o022);
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-specs-'));
    process.env.TMPDIR = own;
    process.env.HOME = own;
    process.on('exit', () => fs.rmSync(own, { recursive: true, force: true, maxRetries: 3 }));
}

/**
 * Mocha `require` for the packages whose specs create task worktrees (see their package.json `mocha` field).
 * Specs model the Linux servers, whose worktrees live in `{tmpdir}/qaap-worktrees`; pinning the root keeps a spec
 * run on macOS or Windows out of the developer's real `~/.qaap/qaap-worktrees` (`resolveQaapWorktreesRoot`).
 */
if (!process.env.QAAP_WORKTREES_ROOT?.trim()) {
    process.env.QAAP_WORKTREES_ROOT = path.join(os.tmpdir(), 'qaap-worktrees');
}
