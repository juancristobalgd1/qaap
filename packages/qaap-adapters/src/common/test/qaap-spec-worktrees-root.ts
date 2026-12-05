// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as os from 'os';
import * as path from 'path';

/**
 * Mocha `require` for the packages whose specs create task worktrees (see their package.json `mocha` field).
 * Specs model the Linux servers, whose worktrees live in `{tmpdir}/qaap-worktrees`; pinning the root keeps a spec
 * run on macOS or Windows out of the developer's real `~/.qaap/qaap-worktrees` (`resolveQaapWorktreesRoot`).
 */
if (!process.env.QAAP_WORKTREES_ROOT?.trim()) {
    process.env.QAAP_WORKTREES_ROOT = path.join(os.tmpdir(), 'qaap-worktrees');
}
