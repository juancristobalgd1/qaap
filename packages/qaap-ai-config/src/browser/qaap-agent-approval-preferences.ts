// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { PreferenceContribution, PreferenceSchema } from '@theia/core/lib/common/preferences';
import { injectable } from '@theia/core/shared/inversify';
import { QAAP_AGENT_HELPERS_PREF } from '@theia/qaap-shared-core/lib/common/qaap-agent-helpers-preference';
import { QAAP_CONTINUE_AFTER_LIMIT_PREF } from '@theia/qaap-shared-core/lib/common/qaap-limit-resume';
import { QAAP_MEMORY_LEARN_PREF, QAAP_MEMORY_USE_PREF, QAAP_PERSONAL_INSTRUCTIONS_PREF } from '@theia/qaap-shared-core/lib/common/qaap-project-memory-protocol';
import {
    QAAP_AUTO_APPROVE_READONLY_SHELL_DEFAULT,
    QAAP_AUTO_APPROVE_READONLY_SHELL_PREF,
} from '@theia/qaap-shared-core/lib/common/qaap-bash-readonly-classifier';

export const qaapAgentApprovalPreferenceSchema: PreferenceSchema = {
    defaultRestricted: true,
    properties: {
        [QAAP_AUTO_APPROVE_READONLY_SHELL_PREF]: {
            type: 'boolean',
            default: QAAP_AUTO_APPROVE_READONLY_SHELL_DEFAULT,
            markdownDescription: nls.localize(
                'qaap/preferences/autoApproveReadOnlyShell',
                'Auto-approve read-only shell commands: let agents run shell commands that only read (for example `ls`, `cat`, `grep`, `find` without '
                + '`-exec`, `git status`/`log`/`diff`) without asking for approval, even under **Request approval**. '
                + 'Commands with redirections, substitutions, or any write/exec are still asked for, and destructive '
                + 'commands are never auto-approved. Off by default: the check is lexical and best-effort, not a sandbox.',
            ),
        },
        [QAAP_AGENT_HELPERS_PREF]: {
            type: 'boolean',
            default: true,
            description: nls.localize(
                'qaap/preferences/agentHelpers',
                'Let agents start helpers: other agents that work on parts of a large task at the same time. Each helper uses the quota of its own agent.',
            ),
        },
        [QAAP_CONTINUE_AFTER_LIMIT_PREF]: {
            type: 'boolean',
            default: true,
            description: nls.localize('qaap/preferences/continueAfterLimit', 'Continue a task by itself when the usage limit that stopped it resets, within 24 hours.'),
        },
        [QAAP_MEMORY_USE_PREF]: {
            type: 'boolean',
            default: true,
            description: nls.localize('qaap/preferences/memoryUse', 'Give agents the notes that earlier tasks left about the project.'),
        },
        [QAAP_MEMORY_LEARN_PREF]: {
            type: 'boolean',
            default: true,
            description: nls.localize('qaap/preferences/memoryLearn', 'Let agents add notes about your decisions and corrections for later tasks of the project.'),
        },
        [QAAP_PERSONAL_INSTRUCTIONS_PREF]: {
            type: 'string',
            default: '',
            description: nls.localize('qaap/preferences/personalInstructions', 'Your instructions for every agent, in all your projects.'),
        },
    },
};

@injectable()
export class QaapAgentApprovalPreferenceContribution implements PreferenceContribution {
    readonly schema = qaapAgentApprovalPreferenceSchema;
}
