// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapHarnessSpawnQuirks } from '../qaap-harness-adapter';
import { QaapClaudeFamilyHarnessAdapter } from './qaap-claude-family-harness-adapter';
import { QAAP_NO_HARNESS_SPAWN_QUIRKS } from './qaap-native-harness-adapter';

/** Claude Code: control protocol on stdio (`canUseTool` to the gate), `--mcp-config` 0600 file for delegation. */
export class QaapClaudeHarnessAdapter extends QaapClaudeFamilyHarnessAdapter {

    override readonly spawnQuirks: QaapHarnessSpawnQuirks = {
        ...QAAP_NO_HARNESS_SPAWN_QUIRKS,
        // Subagent tools are allowed for Claude Code only; the gate still restricts which subagent types run.
        allowsSubagentTools: true,
        emitsStreamJsonFinalResult: true,
    };

    constructor() {
        super('claude');
    }

    override applyChildEnv(env: NodeJS.ProcessEnv, task: Parameters<QaapClaudeFamilyHarnessAdapter['applyChildEnv']>[1]): void {
        super.applyChildEnv(env, task);
        if (task.agentId?.trim().toLowerCase() === this.agentId && env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS === undefined) {
            // Qaap ends the CLI after its final result, so a Bash `run_in_background` task cannot outlive the turn: it
            // is killed, and the agent's "I'll be re-invoked when it finishes" never happens. Background work goes
            // through Qaap's own `qaaq-bg` jobs instead. An operator override wins.
            env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
        }
    }
}
