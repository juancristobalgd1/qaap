// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_BUILTIN_AGENT_DEFINITIONS,
    QAAP_HARNESS_DEFINITIONS,
    QAAP_RETIRED_AGENT_DEFINITIONS,
    isUiHiddenVpsAgent,
    resolveQaapBuiltinAgentMentionId,
    resolveQaapCodexTemplate,
} from './qaap-builtin-agents';

describe('Qaap built-in agent command templates', () => {
    it('sends OpenCode CLI errors to stderr so a quota stop reaches the task log', () => {
        const opencode = QAAP_BUILTIN_AGENT_DEFINITIONS.find(agent => agent.id === 'opencode');
        expect(opencode?.template).to.equal(
            'opencode run --format json --print-logs --log-level ERROR --dangerously-skip-permissions {model_flags} {prompt}',
        );
    });

    it('suppresses Codex update checks for detected modern and legacy CLIs', () => {
        expect(resolveQaapCodexTemplate('codex exec [OPTIONS]')).to.contain('-c check_for_update_on_startup=false');
        expect(resolveQaapCodexTemplate('codex -q [OPTIONS]')).to.contain('-c check_for_update_on_startup=false');
        expect(QAAP_BUILTIN_AGENT_DEFINITIONS.find(agent => agent.id === 'codex')?.template)
            .to.contain('-c check_for_update_on_startup=false');
    });

    it('defaults Codex to the exec template unless help positively shows the legacy -q flag', () => {
        const execTemplate = 'codex exec --json --skip-git-repo-check -c check_for_update_on_startup=false {model_flags} {prompt}';
        const legacyTemplate = 'codex -q --json -c check_for_update_on_startup=false {model_flags} {prompt}';
        // Empty help (e.g. a timed-out `codex --help`) must not select the legacy template.
        expect(resolveQaapCodexTemplate('')).to.equal(execTemplate);
        // Real modern help lists exec as a command.
        expect(resolveQaapCodexTemplate('Commands:\n  exec            Run Codex non-interactively\n  login           Manage login')).to.equal(execTemplate);
        // Legacy help shows -q and no exec command.
        expect(resolveQaapCodexTemplate('Options:\n  -q, --quiet    Non-interactive mode\n  -h, --help     Print help')).to.equal(legacyTemplate);
        // Unrelated output without a positive legacy flag falls back to exec.
        expect(resolveQaapCodexTemplate('WARNING: proceeding, even though we could not update PATH')).to.equal(execTemplate);
    });

    it('registers the builtin CLIs as harnesses; retired qaiq is hidden', () => {
        expect(QAAP_HARNESS_DEFINITIONS.map(harness => harness.id).sort())
            .to.deep.equal(['antigravity', 'claude', 'codex', 'copilot', 'cursor', 'grok', 'opencode', 'pi']);
        expect(isUiHiddenVpsAgent('qaiq')).to.equal(true);
    });

    it('runs Pi non-interactively in JSON mode behind the gate extension, with folder trust from {trust_flags}', () => {
        const pi = QAAP_BUILTIN_AGENT_DEFINITIONS.find(agent => agent.id === 'pi');
        expect(pi?.bin).to.equal('pi');
        expect(pi?.label).to.equal('Pi');
        expect(pi?.template).to.equal('pi --mode json -p --no-session -ne -e {gate_ext} {trust_flags} {model_flags} {prompt}');
    });

    it('keeps retired CLIs out of the registry and the mention resolver', () => {
        const retired = QAAP_RETIRED_AGENT_DEFINITIONS.map(agent => agent.id).sort();
        expect(retired).to.deep.equal(['hermes', 'kimi', 'openclaude', 'openclaw', 'qwen']);
        for (const id of retired) {
            expect(resolveQaapBuiltinAgentMentionId(id), id).to.equal(undefined);
        }
        expect(resolveQaapBuiltinAgentMentionId('cursor-agent')).to.equal('cursor');
        expect(resolveQaapBuiltinAgentMentionId('gemini')).to.equal('antigravity');
        expect(resolveQaapBuiltinAgentMentionId('grok-build')).to.equal('grok');
        expect(resolveQaapBuiltinAgentMentionId('PI')).to.equal('pi');
    });
});
