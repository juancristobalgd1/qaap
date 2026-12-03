// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    applyAgentApprovalPolicyToCommand,
    codexHelpListsApprovalPolicy,
    resolveEffectiveToolApprovalRules,
    resolveOpencodePermissionEnv,
    shouldUseInteractiveAgentApprovals,
    shouldUseQaiqStdioApprovals,
} from './qaap-agent-approval-flags';

describe('qaap-agent-approval-flags', () => {

    it('resolveEffectiveToolApprovalRules maps presets to scopes', () => {
        expect(resolveEffectiveToolApprovalRules('request-approval', { shell: true, network: true }))
            .to.deep.equal({ shell: false, network: false });
        expect(resolveEffectiveToolApprovalRules('full-access', { shell: false, network: false }))
            .to.deep.equal({ shell: true, network: true });
        expect(resolveEffectiveToolApprovalRules('approve-for-me', { shell: true, network: false }))
            .to.deep.equal({ shell: true, network: false });
    });

    it('approve-for-me keeps QAIQ on stdio-controlled permissions', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "qaiq --print -p 'hi'",
            { agentId: 'qaiq', approvalPolicyId: 'approve-for-me', autoApprove: true },
        );
        expect(command).to.include('--permission-mode default');
        expect(command).not.to.include('--dangerously-skip-permissions');
        expect(command).to.include('--tools Read,Write,Edit,Bash,Grep,Glob,NotebookEdit,TodoWrite,Agent');
        expect(command).to.include('--disallowed-tools');
        expect(command).to.include('Task');
        expect(command).to.include('Skill');
        expect(command).to.include('--allowed-tools');
        expect(command).not.to.match(/--allowed-tools\s+[^\s]*\bBash\b/);
    });

    it('approve-for-me strips template acceptEdits before injecting controlled permissions', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "qaiq --permission-mode acceptEdits --print -p 'hi'",
            { agentId: 'qaiq', approvalPolicyId: 'approve-for-me', autoApprove: true },
        );
        expect(command).to.include('--permission-mode default');
        expect(command).not.to.include('--dangerously-skip-permissions');
        expect(command).not.to.include('acceptEdits');
    });

    it('approve-for-me blocks QAIQ headless tools under controlled permissions', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "qaiq --print -p 'hi'",
            { agentId: 'qaiq', approvalPolicyId: 'approve-for-me', autoApprove: true },
        );
        expect(command).to.include('--disallowed-tools');
        expect(command).to.include('AskUserQuestion');
    });

    it('full-access includes network tools in the QAIQ core allowlist', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "qaiq --print -p 'hi'",
            { agentId: 'qaiq', approvalPolicyId: 'full-access', autoApprove: true },
        );
        expect(command).to.include('--tools Read,Write,Edit,Bash,Grep,Glob,NotebookEdit,TodoWrite,Agent,WebFetch,WebSearch');
    });

    it('full-access still blocks headless tools on QAIQ', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "qaiq --print -p 'hi'",
            { agentId: 'qaiq', approvalPolicyId: 'full-access', autoApprove: true },
        );
        expect(command).to.include('--disallowed-tools');
    });

    it('approve-for-me uses acceptEdits for Claude when shell is disabled', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "claude --print -p 'hi'",
            {
                agentId: 'claude',
                approvalPolicyId: 'approve-for-me',
                autoApprove: true,
                toolApprovalRules: { shell: false, network: false },
            },
        );
        expect(command).to.include('--permission-mode acceptEdits');
        expect(command).not.to.include('--dangerously-skip-permissions');
    });

    it('approve-for-me enables Bash for Claude by default', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "claude --print -p 'hi'",
            { agentId: 'claude', approvalPolicyId: 'approve-for-me', autoApprove: true },
        );
        expect(command).to.include('--allowed-tools');
        expect(command).to.include('Bash');
        expect(command).not.to.include('--dangerously-skip-permissions');
    });

    it('approve-for-me with shell enables Bash for Claude', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "claude --print -p 'hi'",
            {
                agentId: 'claude',
                approvalPolicyId: 'approve-for-me',
                autoApprove: true,
                toolApprovalRules: { shell: true, network: false },
            },
        );
        expect(command).to.include('--allowed-tools');
        expect(command).to.include('Bash');
    });

    it('full-access bypasses Claude permissions', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "claude --print -p 'hi'",
            { agentId: 'claude', approvalPolicyId: 'full-access', autoApprove: true },
        );
        expect(command).to.include('--dangerously-skip-permissions');
    });

    it('approve-for-me uses workspace-write sandbox for Codex when shell is enabled', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "codex exec --json 'hi'",
            { agentId: 'codex', approvalPolicyId: 'approve-for-me', autoApprove: true },
        );
        expect(command).to.include('--sandbox workspace-write');
        expect(command).not.to.include('--dangerously-bypass-approvals-and-sandbox');
    });

    it('uses the modern Codex approve-for-me flag when the CLI advertises it', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "codex exec --json 'hi'",
            {
                agentId: 'codex',
                approvalPolicyId: 'approve-for-me',
                autoApprove: true,
                codexSupportsApproveForMe: true,
            },
        );
        expect(command).to.include('--approve-for-me');
        expect(command).not.to.include('--ask-for-approval untrusted');
    });

    it('approve-for-me uses full-auto for Codex when shell is explicitly disabled', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "codex exec --json 'hi'",
            {
                agentId: 'codex',
                approvalPolicyId: 'approve-for-me',
                autoApprove: true,
                toolApprovalRules: { shell: false, network: false },
            },
        );
        expect(command).to.include('--full-auto');
        expect(command).not.to.include('--dangerously-bypass-approvals-and-sandbox');
    });

    describe('Codex inside the per-task sandbox container', () => {
        const codex = (extra: Record<string, unknown>): string => applyAgentApprovalPolicyToCommand(
            "codex exec --json 'hi'",
            { agentId: 'codex', approvalPolicyId: 'approve-for-me', autoApprove: true, ...extra },
        );

        it('shell approve-for-me drops workspace-write for danger-full-access', () => {
            const command = codex({ codexOwnSandboxOff: true, codexAcceptsUntrustedApproval: true });
            expect(command).to.include('--sandbox danger-full-access --ask-for-approval untrusted');
            expect(command).not.to.include('workspace-write');
            expect(command).not.to.include('--full-auto');
        });

        it('a Codex CLI without untrusted (0.163+) gets on-request instead, and never a bypass', () => {
            const command = codex({ codexOwnSandboxOff: true, codexAcceptsUntrustedApproval: false });
            expect(command).to.include('--sandbox danger-full-access --ask-for-approval on-request');
            expect(command).not.to.include('untrusted');
            expect(command).not.to.include('--ask-for-approval never');
            expect(command).not.to.include('--dangerously-bypass-approvals-and-sandbox');
        });

        it('an undetected Codex CLI gets on-request too, so the flag is never one a CLI may reject', () => {
            expect(codex({ codexOwnSandboxOff: true })).to.include('--ask-for-approval on-request');
            expect(codex({ codexOwnSandboxOff: true })).not.to.include('untrusted');
        });

        it('does not use --approve-for-me (it reviews inside workspace-write)', () => {
            const command = codex({ codexOwnSandboxOff: true, codexSupportsApproveForMe: true });
            expect(command).not.to.include('--approve-for-me');
            expect(command).to.include('--sandbox danger-full-access');
        });

        it('replaces --full-auto with danger-full-access and the same on-request policy', () => {
            const command = codex({ codexOwnSandboxOff: true, toolApprovalRules: { shell: false, network: false } });
            expect(command).to.include('--sandbox danger-full-access --ask-for-approval on-request');
            expect(command).not.to.include('--full-auto');
            expect(command).not.to.include('workspace-write');
        });

        it('outside the container the legacy CLI keeps untrusted and the newer CLI gets on-request', () => {
            expect(codex({ codexOwnSandboxOff: false, codexAcceptsUntrustedApproval: true }))
                .to.include('--sandbox workspace-write --ask-for-approval untrusted');
            expect(codex({ codexOwnSandboxOff: false, codexAcceptsUntrustedApproval: false }))
                .to.include('--sandbox workspace-write --ask-for-approval on-request');
            expect(codex({ codexOwnSandboxOff: false, codexAcceptsUntrustedApproval: false }))
                .not.to.include('untrusted');
            expect(codex({ toolApprovalRules: { shell: false, network: false } })).to.include('--full-auto');
            expect(codex({ codexSupportsApproveForMe: true })).to.include('--approve-for-me');
        });

        it('full-access is the same inside and outside', () => {
            const outside = codex({ approvalPolicyId: 'full-access' });
            expect(codex({ approvalPolicyId: 'full-access', codexOwnSandboxOff: true })).to.equal(outside);
            expect(outside).to.include('--dangerously-bypass-approvals-and-sandbox');
        });
    });

    describe('codexHelpListsApprovalPolicy', () => {
        // Copied from `codex --help` of codex-cli 0.172.0: the option lists only on-request and never.
        const HELP_0172 = [
            '  --add-dir <DIR>',
            '          Additional directories that should be writable alongside the primary workspace',
            '',
            '  -a, --ask-for-approval <APPROVAL_POLICY>',
            '          Configure when the model requires human approval before executing a command',
            '',
            '          Possible values:',
            '          - on-request: The model decides when to ask the user for approval',
            '          - never:      Never ask for user approval Execution failures are immediately returned to',
            '            the model',
            '',
            '      --search',
            '          Enable live web search. When enabled, the native Responses `web_search` tool is available',
            '',
            '      --approve-for-me',
            '          Route approval requests through automatic review using the workspace-write sandbox',
        ].join('\n');

        it('a 0.172-style help does not list untrusted, so the flag becomes on-request', () => {
            expect(codexHelpListsApprovalPolicy(HELP_0172, 'untrusted')).to.equal(false);
            expect(codexHelpListsApprovalPolicy(HELP_0172, 'on-request')).to.equal(true);
            expect(codexHelpListsApprovalPolicy(HELP_0172, 'never')).to.equal(true);
        });

        it('an older help listing untrusted as an item is detected', () => {
            // Assumed clap layout of the pre-0.163 CLI (not captured locally): one `- value:` item per value.
            const legacy = [
                '  -a, --ask-for-approval <APPROVAL_POLICY>',
                '          Possible values:',
                '          - untrusted: Only run trusted commands without asking',
                '          - on-failure: Ask only after a sandboxed command fails',
                '          - on-request: The model decides when to ask',
                '          - never: Never ask',
                '',
                '      --search',
            ].join('\n');
            expect(codexHelpListsApprovalPolicy(legacy, 'untrusted')).to.equal(true);
        });

        it('a single-line clap listing of the values is detected', () => {
            const inline = '  -a, --ask-for-approval <APPROVAL_POLICY>  [possible values: untrusted, on-request, never]';
            expect(codexHelpListsApprovalPolicy(inline, 'untrusted')).to.equal(true);
        });

        it('a description that only mentions the word, or another option, does not match', () => {
            const mention = [
                '  -a, --ask-for-approval <APPROVAL_POLICY>',
                '          Configure when the model asks before running untrusted code',
                '',
                '      --search',
                '          Some other option says - untrusted: here',
            ].join('\n');
            expect(codexHelpListsApprovalPolicy(mention, 'untrusted')).to.equal(false);
        });

        it('empty or unrecognized help is not a detection', () => {
            expect(codexHelpListsApprovalPolicy('', 'untrusted')).to.equal(false);
            expect(codexHelpListsApprovalPolicy('Usage: codex [OPTIONS]', 'untrusted')).to.equal(false);
        });
    });

    it('request-approval keeps Codex interactive', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "codex exec --json 'hi'",
            { agentId: 'codex', approvalPolicyId: 'request-approval', autoApprove: false },
        );
        expect(command).not.to.include('--full-auto');
    });

    it('default approve-for-me uses QAIQ stdio without stripping CLI approval flags', () => {
        // CLI "interactive" (stripNonInteractiveApprovalFlags) is only for request-approval.
        // Approve-for-me keeps stdio control flags; the Allow/Deny card is mounted by the
        // mobile-shell usesInteractiveAgentApprovals helper when control requests are queued.
        expect(shouldUseQaiqStdioApprovals({
            agentId: 'qaiq',
            approvalPolicyId: 'approve-for-me',
            autoApprove: true,
        })).to.equal(true);
        expect(shouldUseQaiqStdioApprovals({
            agentId: 'qaiq',
            approvalPolicyId: 'request-approval',
            autoApprove: false,
        })).to.equal(true);
        expect(shouldUseInteractiveAgentApprovals({
            agentId: 'qaiq',
            approvalPolicyId: 'approve-for-me',
            autoApprove: true,
        })).to.equal(false);
        expect(shouldUseInteractiveAgentApprovals({
            agentId: 'qaiq',
            approvalPolicyId: 'request-approval',
            autoApprove: false,
        })).to.equal(true);
    });

    it('request-approval strips OpenCode YOLO so the policy is not silently full-access', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "opencode run --format json --dangerously-skip-permissions 'hi'",
            { agentId: 'opencode', approvalPolicyId: 'request-approval', autoApprove: false },
        );
        expect(command).not.to.include('--dangerously-skip-permissions');
        expect(command).not.to.include('--auto');
        expect(command).to.include('opencode run');
    });

    it('request-approval gates OpenCode shell/edit via OPENCODE_PERMISSION (its default ruleset allows all)', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "opencode run --format json --dangerously-skip-permissions 'run npm run lint'",
            { agentId: 'opencode', approvalPolicyId: 'request-approval', autoApprove: false },
        );
        const env = resolveOpencodePermissionEnv({ command, agentId: 'opencode', autoApprove: false });
        expect(env).to.not.equal(undefined);
        expect(JSON.parse(env!)).to.deep.equal({ edit: 'ask', bash: 'ask', webfetch: 'ask', websearch: 'ask' });
    });

    it('Plan mode denies OpenCode shell, writes, delegation, and unknown tools while keeping read tools', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "opencode run --format json --dangerously-skip-permissions 'draft a plan'",
            { agentId: 'opencode', interactionModeId: 'plan', readOnlyWorkspace: true },
        );
        expect(command).not.to.include('--dangerously-skip-permissions');
        const env = resolveOpencodePermissionEnv({
            command,
            agentId: 'opencode',
            autoApprove: true,
            readOnlyWorkspace: true,
        });
        expect(JSON.parse(env!)).to.deep.equal({
            '*': 'deny',
            read: 'allow',
            glob: 'allow',
            grep: 'allow',
            list: 'allow',
            webfetch: 'allow',
            websearch: 'allow',
            lsp: 'allow',
            question: 'allow',
        });
    });

    it('approve-for-me without shell/network rules lets OpenCode run shell and gates only network', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "opencode run --format json 'hi'",
            {
                agentId: 'opencode',
                approvalPolicyId: 'approve-for-me',
                autoApprove: true,
                toolApprovalRules: { shell: false, network: false },
            },
        );
        const env = resolveOpencodePermissionEnv({ command, agentId: 'opencode', autoApprove: true });
        expect(JSON.parse(env!)).to.deep.equal({ webfetch: 'ask', websearch: 'ask' });
        expect(JSON.parse(env!)).to.not.have.property('bash');
    });

    it('a prompt mentioning --yolo/--auto never ungates an approve-for-me OpenCode run', () => {
        for (const prompt of ["'fix it --yolo please'", "'it'\\'' --auto '\\''ok'", '"say --yolo"']) {
            const command = applyAgentApprovalPolicyToCommand(
                `opencode run --format json ${prompt}`,
                {
                    agentId: 'opencode',
                    approvalPolicyId: 'approve-for-me',
                    autoApprove: true,
                    toolApprovalRules: { shell: false, network: false },
                },
            );
            const env = resolveOpencodePermissionEnv({ command, agentId: 'opencode', autoApprove: true });
            expect(JSON.parse(env!)).to.deep.equal({ webfetch: 'ask', websearch: 'ask' });
        }
    });

    it('full-access OpenCode and non-OpenCode agents get no OPENCODE_PERMISSION', () => {
        const fullAccess = applyAgentApprovalPolicyToCommand(
            "opencode run --format json 'hi'",
            { agentId: 'opencode', approvalPolicyId: 'full-access', autoApprove: true },
        );
        expect(resolveOpencodePermissionEnv({ command: fullAccess, agentId: 'opencode', autoApprove: true })).to.equal(undefined);
        expect(resolveOpencodePermissionEnv({ command: "qaiq --print 'hi'", agentId: 'qaiq', autoApprove: false })).to.equal(undefined);
    });

    it('approve-for-me with shell disabled omits Bash from the QAIQ tool allowlist', () => {
        const command = applyAgentApprovalPolicyToCommand(
            "qaiq --print -p 'hi'",
            {
                agentId: 'qaiq',
                approvalPolicyId: 'approve-for-me',
                autoApprove: true,
                toolApprovalRules: { shell: false, network: false },
            },
        );
        expect(command).to.include('--tools Read,Write,Edit,Grep,Glob,NotebookEdit,TodoWrite,Agent');
        expect(command).not.to.include(',Bash');
        expect(shouldUseQaiqStdioApprovals({
            agentId: 'qaiq',
            approvalPolicyId: 'approve-for-me',
            autoApprove: true,
            toolApprovalRules: { shell: false, network: false },
        })).to.equal(true);
    });

    describe('dispatch is by agentId, not by scanning the whole command for another agent\'s name', () => {

        it('a real codex command whose prompt mentions "claude" still gets Codex flags, not Claude\'s', () => {
            // Regression: the default qaap workflow prompt tells subagents never to call
            // `Agent` with subagent_type 'claude --permission-mode default --allowed-tools ...' —
            // that literal text used to make an unanchored /\bclaude\b/ regex match the whole
            // command and misroute it to applyClaudeApprovalFlags, which no-ops (no `claude`
            // executable present at the start of the command) and leaves a real Codex run with
            // no sandbox flags at all, i.e. Codex falls back to its default read-only sandbox
            // in production.
            const command = "codex exec --json -m gpt-5.6-sol 'Never call Agent with any other subagent_type "
                + '(web-dev, react-debug, explore, claude --permission-mode default --allowed-tools Edit Write '
                + "NotebookEdit Bash-command). Do the task.'";
            const result = applyAgentApprovalPolicyToCommand(command, { agentId: 'codex', autoApprove: true });
            // Codex-specific flags must be injected right after the `codex` executable.
            expect(result).to.match(/^codex --sandbox workspace-write --ask-for-approval on-request\s+exec\s/);
            expect(result).to.include('--sandbox workspace-write');
            expect(result).to.include('--ask-for-approval on-request');
            // The prompt text is left untouched — it still literally contains the word "claude",
            // which is exactly why the unanchored regex used to misfire.
            expect(result).to.include('claude --permission-mode default --allowed-tools Edit Write NotebookEdit Bash-command');
        });

        it('a real claude command whose prompt mentions "codex" still gets Claude flags, not Codex\'s', () => {
            const command = "claude --print -p 'This task may delegate work to codex when appropriate.'";
            const result = applyAgentApprovalPolicyToCommand(command, { agentId: 'claude', autoApprove: true });
            expect(result).to.include('--allowed-tools');
            expect(result).to.include('Bash');
            expect(result).not.to.include('--sandbox');
            expect(result).not.to.include('--ask-for-approval');
        });

        it('falls back to command-text sniffing only when agentId is not supplied (legacy tasks)', () => {
            const command = "codex exec --json 'hi'";
            const result = applyAgentApprovalPolicyToCommand(command, { agentId: undefined, autoApprove: true });
            expect(result).to.include('--sandbox workspace-write');
        });

        it('the fallback sniffing is anchored to the start of the command, not the prompt body', () => {
            // Same idea as the codex/claude case above, but with no agentId at all: the command
            // itself still begins with `codex`, so the fallback inference must not be fooled by
            // the word "claude" appearing later in the quoted prompt.
            const command = "codex exec --json 'please act like claude and be careful'";
            const result = applyAgentApprovalPolicyToCommand(command, { agentId: undefined, autoApprove: true });
            expect(result).to.include('--sandbox workspace-write');
            expect(result).not.to.include('--permission-mode');
        });

        it('opencode and qaiq dispatch remain intact when agentId is known', () => {
            const opencode = applyAgentApprovalPolicyToCommand(
                "opencode run 'mentions claude and codex in passing'",
                { agentId: 'opencode', autoApprove: true },
            );
            expect(opencode).to.include('--dangerously-skip-permissions');

            const qaiq = applyAgentApprovalPolicyToCommand(
                "qaiq --print -p 'mentions claude and codex in passing'",
                { agentId: 'qaiq', approvalPolicyId: 'approve-for-me', autoApprove: true },
            );
            expect(qaiq).to.include('--permission-mode default');
            expect(qaiq).not.to.include('--dangerously-skip-permissions');
            expect(qaiq).to.include('--tools');
        });

        it('custom QAIQ provider ids inherit the QAIQ safety policy from their executable', () => {
            const result = applyAgentApprovalPolicyToCommand(
                'OPENAI_API_KEY=$OPENROUTER_API_KEY OPENAI_BASE_URL=https://openrouter.ai/api/v1 '
                    + "qaiq --print --dangerously-skip-permissions --provider openai --model free-model 'hi'",
                { agentId: 'qaiq-openrouter-free', approvalPolicyId: 'approve-for-me', autoApprove: true },
            );
            expect(result).to.include('--permission-mode default');
            expect(result).not.to.include('--dangerously-skip-permissions');
            expect(result).to.include('--tools Read,Write,Edit,Bash,Grep,Glob,NotebookEdit,TodoWrite,Agent');
            expect(result).not.to.match(/--allowed-tools\s+[^\s]*\bBash\b/);
        });

        it('explicit shell tasks remain raw even when their command starts with an agent executable', () => {
            const result = applyAgentApprovalPolicyToCommand(
                "qaiq --print --dangerously-skip-permissions 'diagnostic'",
                { agentId: 'shell', approvalPolicyId: 'approve-for-me', autoApprove: true },
            );
            expect(result).to.include('--dangerously-skip-permissions');
            expect(result).not.to.include('--permission-mode default');
        });
    });

    describe('flag stripping never touches the shell-quoted prompt', () => {

        const PROMPT = "'fix --yolo  now\n\n  keep --dangerously-skip-permissions --full-auto   spacing'";

        it('Codex request-approval strips its own --yolo but keeps the prompt byte-for-byte', () => {
            const command = applyAgentApprovalPolicyToCommand(
                `codex exec --yolo --full-auto ${PROMPT}`,
                { agentId: 'codex', approvalPolicyId: 'request-approval', autoApprove: false },
            );
            expect(command).to.equal(`codex exec ${PROMPT}`);
        });

        it('OpenCode request-approval keeps --yolo, --auto and whitespace inside the prompt', () => {
            const prompt = "'it'\\''s --auto  and --yolo\n  ok'";
            const command = applyAgentApprovalPolicyToCommand(
                `opencode run --dangerously-skip-permissions ${prompt}`,
                { agentId: 'opencode', approvalPolicyId: 'request-approval', autoApprove: false },
            );
            expect(command).to.equal(`opencode run ${prompt}`);
        });

        it('Claude approve-for-me rewrites only the CLI flags', () => {
            const command = applyAgentApprovalPolicyToCommand(
                `claude --print --dangerously-skip-permissions -p ${PROMPT}`,
                {
                    agentId: 'claude',
                    approvalPolicyId: 'approve-for-me',
                    autoApprove: true,
                    toolApprovalRules: { shell: false, network: false },
                },
            );
            expect(command).to.equal(`claude --permission-mode acceptEdits --print -p ${PROMPT}`);
        });

        it('QAIQ approve-for-me neither rewrites nor trusts --tools / --disallowed-tools quoted in the prompt', () => {
            const prompt = "'run with --tools Bash  and --disallowed-tools Nothing\n--permission-mode bypassPermissions'";
            const command = applyAgentApprovalPolicyToCommand(
                `qaiq --print -p ${prompt}`,
                { agentId: 'qaiq', approvalPolicyId: 'approve-for-me', autoApprove: true },
            );
            expect(command.endsWith(`-p ${prompt}`)).to.equal(true);
            const flags = command.slice(0, command.length - prompt.length);
            expect(flags).to.include('--permission-mode default');
            expect(flags).to.match(/--tools Read,/);
            expect(flags).to.include('--disallowed-tools');
        });

        it('read-only workspace keeps the prompt intact while dropping the template bypass', () => {
            const command = applyAgentApprovalPolicyToCommand(
                `claude --print --dangerously-skip-permissions -p ${PROMPT}`,
                { agentId: 'claude', readOnlyWorkspace: true },
            );
            expect(command.endsWith(`-p ${PROMPT}`)).to.equal(true);
            expect(command.slice(0, command.length - PROMPT.length)).not.to.include('--dangerously-skip-permissions');
        });

        it('full-access is not short-circuited by a prompt that merely mentions --yolo', () => {
            const command = applyAgentApprovalPolicyToCommand(
                "codex exec 'please --yolo'",
                { agentId: 'codex', approvalPolicyId: 'full-access', autoApprove: true },
            );
            expect(command).to.equal("codex --dangerously-bypass-approvals-and-sandbox exec 'please --yolo'");
        });
    });
});
