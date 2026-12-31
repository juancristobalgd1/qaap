// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { BasePromptFragment, PromptService } from '@theia/ai-core/lib/common';
import {
    CODER_SYSTEM_PROMPT_ID,
    getCoderAgentModeNextPromptTemplate,
    getCoderAgentModePromptTemplate,
    getCoderPromptTemplateEdit,
} from '@theia/ai-ide/lib/common/coder-replace-prompt-template';
import {
    QAAP_BOOTSTRAP_INSTALL_TOOL_ID,
    QAAP_BOOTSTRAP_OPEN_PREVIEW_TOOL_ID,
    QAAP_BOOTSTRAP_RUN_DEV_TOOL_ID,
    QAAP_BOOTSTRAP_STATUS_TOOL_ID,
} from '@theia/qaap-shared-core/lib/browser/qaap-bootstrap-tools-common';
import { QAAP_PICK_ELEMENT_TOOL_ID } from '@theia/qaap-adapters/lib/browser/qaap-element-picker-tools-common';
import { QAAP_BOOTSTRAP_VARIABLE } from '@theia/qaap-shared-core/lib/browser/qaap-bootstrap-variable-contribution';
import { QAAP_CODER_ANALYZE_THINK_FRAGMENT_ID, QAAP_CODER_DEV_WORKFLOW_FRAGMENT_ID } from '../common/qaap-coder-prompt-ids';
import { QAAP_CODER_PLAN_MODE_FRAGMENT_ID } from '../common/qaap-plan-prompt-ids';

const WORKFLOW_APPEND = `\n\n{{prompt:${QAAP_CODER_DEV_WORKFLOW_FRAGMENT_ID}}}\n`;
const PLAN_APPEND = `\n\n{{prompt:${QAAP_CODER_PLAN_MODE_FRAGMENT_ID}}}\n`;
const ANALYZE_THINK_PREPEND = `{{prompt:${QAAP_CODER_ANALYZE_THINK_FRAGMENT_ID}}}\n\n`;

function getQaapCoderPromptTemplateEditNext(): BasePromptFragment {
    const edit = getCoderPromptTemplateEdit();
    return { ...edit, id: 'coder-system-edit-next' };
}

const QAAP_CODER_PLAN_MODE_TEMPLATE = `## Qaap plan mode (visible before multi-file edits)

When the user asks for a non-trivial change (3+ files, refactors, or new features):

1. **Plan first** — Reply with a short markdown plan: goal, files to touch, risks, and test/preview steps. Do **not** edit files until the user confirms or says "go".
2. **Scope cap** — If the plan would touch more than ~8 files, split into phases and ask which phase to run first.
3. **After approval** — Execute one phase at a time; re-check \`qaap_bootstrap_status\` before claiming preview is ready.`;

const QAAP_CODER_ANALYZE_THINK_TEMPLATE = `## Qaap analyze before acting

Before invoking any tool, editing any file, or running any command:

1. **Analyze the request** — Read the user's message carefully and determine what they are actually asking for. Distinguish greetings, questions, and explicit tasks.
2. **Think before acting** — Decide whether the request is clear enough to proceed safely. Do not assume intent.
3. **Greetings and unclear input** — If the user only greets you (e.g. "hola", "hello", "hi") or asks a vague question without a concrete task, respond with a greeting and ask what they need. Do NOT read files, edit files, run commands, or perform any work until the user gives you a clear task.
4. **If unclear or incomplete** — Ask the user for clarification instead of guessing or performing unnecessary work.
5. **If clear and actionable** — Proceed with the minimal appropriate action and explain what you are doing.

## Qaap structured thinking discipline

When analyzing code, debugging, or reasoning about a problem, follow these rules strictly:

### No circular reasoning
- **Think before you write.** Do not narrate your doubt process in real time. If you reach a conclusion and then doubt it, verify with a tool call rather than writing "Wait, that would be fine actually" and re-deriving the same result.
- **Never contradict yourself and then resolve the contradiction in the same output.** This wastes tokens and signals unclear thinking. Resolve doubts internally, then state the final conclusion.

### Structure your reasoning
Organize analysis into numbered steps:
1. **Observation** — What does the code/tool output show? State facts only.
2. **Conclusion** — What does this mean? What is the root cause or next action?
3. **Action** — What will you do about it? (If nothing, say so in one line.)

### Do not repeat conclusions
- If you already deduced something, **reference it** (e.g., "As noted in step 2, the type mismatch is the root cause"). Do not re-enunciate the same finding with different words.
- Each paragraph must add new information or advance the analysis. If it doesn't, cut it.

### Be concise on trivial findings
- If something works correctly, one sentence suffices: "The guard \`if (!insideProvider)\` works correctly — provider passes \`true\`, so no error is thrown."
- Do not spend multiple paragraphs confirming that something is NOT a bug.

### Separate irrelevant information
- Git state, working tree status, and branch names are only relevant if they affect the fix. Do not include them in your reasoning unless they change the action you will take.
- Focus on: the code, the bug, the fix. Everything else is noise.`;

const QAAP_CODER_DEV_WORKFLOW_TEMPLATE = `## Qaap dev preview (web UI workspaces)

When you change UI code (components, styles, pages, layout):

Live bootstrap context is also available as **#${QAAP_BOOTSTRAP_VARIABLE.name}** in prompts.

1. **~{${QAAP_BOOTSTRAP_STATUS_TOOL_ID}}** — inspect phase, \`needsInstall\`, \`previewUrl\`, terminal failures, and errors before acting.
2. If \`needsInstall\` is true or dependencies changed, run **~{${QAAP_BOOTSTRAP_INSTALL_TOOL_ID}}** and wait until phase is \`ready-to-run\` (install may chain into dev automatically).
3. **~{${QAAP_BOOTSTRAP_RUN_DEV_TOOL_ID}}** — start or restart the dev server when install is not required.
4. **~{${QAAP_BOOTSTRAP_OPEN_PREVIEW_TOOL_ID}}** — stage the preview URL once available and report it as a clickable link. Never switch the user's view; they open Preview via the Open preview control.
5. **~{${QAAP_PICK_ELEMENT_TOOL_ID}}** — activate the DOM picker in the preview to anchor visual edits (returns element path and HTML).

After each UI edit cycle, **re-run dev and open preview** so changes are visible. Do not assume hot reload fixed everything without checking \`qaap_bootstrap_status\`.`;

@injectable()
export class QaapCoderPromptContribution implements FrontendApplicationContribution {

    @inject(PromptService)
    protected readonly promptService: PromptService;

    onStart(): void {
        // Coder variants are registered by AgentService during its onStart; patch on the next tick.
        queueMicrotask(() => this.registerQaapCoderWorkflow());
    }

    protected registerQaapCoderWorkflow(): void {
        this.promptService.addBuiltInPromptFragment({
            id: QAAP_CODER_DEV_WORKFLOW_FRAGMENT_ID,
            template: QAAP_CODER_DEV_WORKFLOW_TEMPLATE,
        });
        this.promptService.addBuiltInPromptFragment({
            id: QAAP_CODER_PLAN_MODE_FRAGMENT_ID,
            template: QAAP_CODER_PLAN_MODE_TEMPLATE,
        });
        this.promptService.addBuiltInPromptFragment({
            id: QAAP_CODER_ANALYZE_THINK_FRAGMENT_ID,
            template: QAAP_CODER_ANALYZE_THINK_TEMPLATE,
        });

        const variants: BasePromptFragment[] = [
            getCoderAgentModePromptTemplate(),
            getCoderAgentModeNextPromptTemplate(),
            getCoderPromptTemplateEdit(),
            getQaapCoderPromptTemplateEditNext(),
        ];
        for (const variant of variants) {
            const patched: BasePromptFragment = {
                ...variant,
                template: ANALYZE_THINK_PREPEND + variant.template + WORKFLOW_APPEND + PLAN_APPEND,
            };
            const isDefault = variant.id === getCoderAgentModePromptTemplate().id;
            this.promptService.addBuiltInPromptFragment(patched, CODER_SYSTEM_PROMPT_ID, isDefault);
        }
    }
}
