// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { applyTemplate, applyTemplateWithoutPrompt } from './qaap-agent-task-runner-utils';
import { buildAgentCommandExtracted } from './qaap-agent-task-runner-streaming2';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { isTaskPullRequestEnvEnabled, isTaskPullRequestFlowActive } from './qaap-task-pull-request-flow';

const FLOW_SENTENCE = 'Qaap commits and pushes your changes to the task\'s pull request';
const UNCOMMITTED_SENTENCE = 'leave your changes uncommitted in the working tree';

const TASK_PR = {
    owner: 'acme', repo: 'demo', number: 7, branch: 'qaap/task/c1', state: 'open' as const, updatedAt: 1,
};

function conversation(overrides: Partial<QaapAgentConversation>): Pick<QaapAgentConversation, 'taskPullRequestEnabled' | 'taskPullRequest'> {
    return { ...overrides };
}

describe('qaap task pull request flow', () => {

    it('reads QAAP_TASK_PR the way the task pull request service always did', () => {
        expect(isTaskPullRequestEnvEnabled({})).to.equal(true);
        expect(isTaskPullRequestEnvEnabled({ QAAP_TASK_PR: '1' })).to.equal(true);
        for (const value of ['0', 'off', 'false', 'no', ' OFF ', 'False']) {
            expect(isTaskPullRequestEnvEnabled({ QAAP_TASK_PR: value })).to.equal(false);
        }
    });

    it('is active for a conversation with a task pull request or an explicit enable, unless turned off or the switch is off', () => {
        const on = {};
        expect(isTaskPullRequestFlowActive(conversation({ taskPullRequest: TASK_PR }), on)).to.equal(true);
        expect(isTaskPullRequestFlowActive(conversation({ taskPullRequestEnabled: true }), on)).to.equal(true);
        // A finished pull request still counts: the next change opens a new one.
        expect(isTaskPullRequestFlowActive(conversation({ taskPullRequest: { ...TASK_PR, state: 'merged' } }), on)).to.equal(true);
        // A fresh conversation (default on, nothing proposed yet) is not treated as a flow.
        expect(isTaskPullRequestFlowActive(conversation({}), on)).to.equal(false);
        expect(isTaskPullRequestFlowActive(conversation({ taskPullRequest: TASK_PR, taskPullRequestEnabled: false }), on)).to.equal(false);
        expect(isTaskPullRequestFlowActive(conversation({ taskPullRequest: TASK_PR }), { QAAP_TASK_PR: 'off' })).to.equal(false);
        expect(isTaskPullRequestFlowActive(undefined, on)).to.equal(false);
    });

    it('reaches the agent prompt of a conversation with a task pull request, and only that prompt wording changes', () => {
        const ctx = buildContext();
        const withFlow = promptFor(ctx, isTaskPullRequestFlowActive(conversation({ taskPullRequest: TASK_PR }), {}));
        expect(withFlow).to.include(FLOW_SENTENCE);
        expect(withFlow).to.not.include(UNCOMMITTED_SENTENCE);

        const withoutFlow = promptFor(ctx, isTaskPullRequestFlowActive(conversation({}), {}));
        expect(withoutFlow).to.include(UNCOMMITTED_SENTENCE);
        expect(withoutFlow).to.not.include(FLOW_SENTENCE);
    });
});

/** The prompt a claude turn would send (stdin or argv) for the given task pull request flow flag. */
function promptFor(ctx: QaapAgentTaskRunnerContext, taskPullRequestFlow: boolean): string {
    const built = buildAgentCommandExtracted(
        ctx,
        'Fix the sidebar',
        'claude',
        true,
        undefined, // agentModel
        undefined, // cwd
        undefined, // contextPreamble
        undefined, // interactionModeId
        'full-access', // approvalPolicyId
        undefined, // toolApprovalRules
        undefined, // userQuery
        undefined, // readOnlyWorkspace
        undefined, // ownerLogin
        undefined, // effort
        undefined, // interactiveQuestions
        undefined, // precomputedGitStatus
        undefined, // toolPlan
        taskPullRequestFlow,
    );
    return built.stdinPrompt ?? built.command;
}

/** Just enough runner context for `buildAgentCommandExtracted` (same shape as the prespawn spec's double). */
function buildContext(): QaapAgentTaskRunnerContext {
    return ({
        resolveAgentId: () => 'claude',
        stripLeadingAgentMention: (value: string) => value,
        readAgentInstructions: () => undefined,
        readRepoMap: () => undefined,
        readRelevantFiles: () => undefined,
        readGitStatusSnapshot: () => undefined,
        readRepoMemory: () => undefined,
        readResearchLedger: () => undefined,
        readProjectInfo: () => undefined,
        assertQaiqConfigured: () => undefined,
        assertAgentModelAccess: () => undefined,
        isProjectFolderTrusted: () => false,
        applyTemplate,
        applyTemplateWithoutPrompt,
        resolveAgentSpawnIdentity: () => ({}),
        detectedAgents: new Map([['claude', {
            id: 'claude',
            label: 'claude',
            bin: 'claude',
            template: 'claude --print --output-format stream-json --verbose --include-partial-messages {trust_flags} {model_flags} -p {prompt}',
        }]]),
        buildTemplateVars: () => ({ model_flags: '', trust_flags: '' }),
    }) as unknown as QaapAgentTaskRunnerContext;
}
