// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { findQaiqByokProvider } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-byok-provider-registry';
import type { QaapAgentTaskRunnerContext } from './qaap-agent-task-runner-context';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pinQaapAcpFlavorsNative } from './test/qaap-acp-native-test-env';
import {
    agentUsesPlainStdinPrompt,
    applyTemplate,
    applyTemplateForPromptTransport,
    applyTemplateWithoutPrompt,
    applyTemplateWithoutPromptFlag,
    applyTemplateWithStdinPrompt,
    buildPromptTransportCommand,
    AGENT_ARGV_PROMPT_LIMIT_POSIX_BYTES,
    planArgvPrompt,
    prependPathEntry,
    removeAgentPromptTempDir,
    resolveAgentPromptTransport,
    resolveExistingExecutablePath,
    resolveQaiqEnvFallbackModel,
    resolveQaiqProviderFlagsFromEnv,
    shellQuote,
} from './qaap-agent-task-runner-utils';
import { QAAP_BUILTIN_AGENT_DEFINITIONS } from '@theia/qaap-shared-core/lib/common/qaap-builtin-agents';
import { buildAgentCommandExtracted } from './qaap-agent-task-runner-streaming2';
import { captureWorktreeFingerprint, captureWorktreeStatus } from './qaap-agent-task-runner-utils2';
import {
    AGY_CLI_CONNECTION_PROBE_SCRIPT,
    QAAP_AGY_CONNECTION_PROBE_TIMEOUT_MS,
    QAAP_AGENT_CONNECTION_PROBE_TIMEOUT_MS,
    resolveAgentConnectionProbeTimeoutMs,
    CODEX_CONNECTION_PROBE_SCRIPT,
    classifyAgentConnectionProbe,
    GEMINI_CLI_CONNECTION_PROBE_SCRIPT,
    hasAgentSettingsCredentials,
    probeAgentConnectionState,
    QAAP_AGENT_CONNECTION_PROBE_SETTLE_GRACE_MS,
    resolveAgentConnectionProbe,
    resolveAgentConnectionProbeArgs,
    resolveTaskHarnessId,
    stripSignInOnlyAgentApiKeyEnv,
} from './qaap-agent-task-runner-utils3';

describe('harness connection state', () => {
    const settingsHarnesses: ReadonlyArray<{ readonly id: string; readonly key: string }> = [
        { id: 'qaiq', key: 'ai-features.openAiOfficial.openAiApiKey' },
    ];

    it('Pi receives its prompt on stdin and reports sign-in from its auth.json', () => {
        expect(resolveAgentPromptTransport('pi', { bin: 'pi' })).to.deep.equal({ kind: 'plain-stdin', placeholder: 'omit' });
        const probe = resolveAgentConnectionProbe('pi', '/usr/local/bin/pi');
        expect(probe?.file).to.equal('sh');
        const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-pi-auth-'));
        try {
            const run = (): string => execFileSync(probe!.file, [...probe!.args], {
                encoding: 'utf8',
                env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
            });
            expect(classifyAgentConnectionProbe('pi', 0, run(), false)).to.equal('disconnected');
            fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
            expect(classifyAgentConnectionProbe('pi', 0, run(), false)).to.equal('disconnected');
            fs.writeFileSync(path.join(agentDir, 'auth.json'), '{"openrouter":{"type":"oauth"}}');
            expect(classifyAgentConnectionProbe('pi', 0, run(), false)).to.equal('connected');
        } finally {
            fs.rmSync(agentDir, { recursive: true, force: true });
        }
    });

    it('never reports a sign-in harness connected because of a Settings API key', () => {
        for (const id of ['openclaude', 'hermes', 'antigravity', 'gemini']) {
            expect(hasAgentSettingsCredentials(id, () => 'tenant-api-key'), id).to.equal(undefined);
        }
    });

    it('asks Codex for a ChatGPT sign-in when it is logged in with an API key', () => {
        // Real `codex login status` output for each auth mode.
        expect(classifyAgentConnectionProbe('codex', 0, 'Logged in using an API key - sk-proj-***dUA', false)).to.equal('disconnected');
        expect(classifyAgentConnectionProbe('codex', 0, 'Logged in using ChatGPT', false)).to.equal('connected');
        expect(classifyAgentConnectionProbe('codex', 1, 'Not logged in', false)).to.equal('disconnected');
    });

    it('reads codex-cli 0.16x "API key configured" as an API-key login that needs the ChatGPT sign-in', () => {
        expect(classifyAgentConnectionProbe('codex', 0, 'API key configured - ***\nAuthentication is checked when you send a request.', false)).to.equal('disconnected');
    });

    it('does not trust a Codex auth.json without ChatGPT tokens, even when `codex login status` says logged in', function (): void {
        if (process.platform === 'win32') {
            this.skip();
        }
        const probe = resolveAgentConnectionProbe('codex', '/opt/codex');
        expect(probe).to.deep.equal({ file: 'sh', args: ['-c', CODEX_CONNECTION_PROBE_SCRIPT, 'codex-probe', '/opt/codex'] });
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-codex-probe-'));
        // codex-cli 0.169 answers "Logged in using ChatGPT" for `{"OPENAI_API_KEY":null,"tokens":null}`.
        const fakeCodex = path.join(dir, 'codex');
        fs.writeFileSync(fakeCodex, '#!/bin/sh\necho "Logged in using ChatGPT"\n', { mode: 0o755 });
        const codexHome = path.join(dir, 'home');
        fs.mkdirSync(codexHome);
        const run = (): string => {
            const command = resolveAgentConnectionProbe('codex', fakeCodex)!;
            return execFileSync(command.file, [...command.args], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: codexHome } });
        };
        try {
            // No auth.json (keyring storage): the CLI answers alone.
            expect(classifyAgentConnectionProbe('codex', 0, run(), false)).to.equal('connected');
            fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"OPENAI_API_KEY":null,"tokens":null}');
            expect(classifyAgentConnectionProbe('codex', 0, run(), false)).to.equal('disconnected');
            fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"tokens":{"id_token":"","access_token":"","refresh_token":""}}');
            expect(classifyAgentConnectionProbe('codex', 0, run(), false)).to.equal('disconnected');
            fs.writeFileSync(path.join(codexHome, 'auth.json'), '{\n  "auth_mode": "chatgpt",\n  "tokens": {\n    "access_token": "eyJ.x",\n    "refresh_token": "rt_1"\n  }\n}\n');
            expect(classifyAgentConnectionProbe('codex', 0, run(), false)).to.equal('connected');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('counts Cursor "Login successful" / "Logged in" as connected even with "unable to fetch user details"', () => {
        expect(classifyAgentConnectionProbe('cursor', 0, '✓ Login successful!\nLogged in (unable to fetch user details)', false)).to.equal('connected');
        expect(classifyAgentConnectionProbe('cursor', 0, 'Logged in (unable to fetch user details)', false)).to.equal('connected');
        // A "not logged in" line stays disconnected even though it contains "logged in".
        expect(classifyAgentConnectionProbe('cursor', 0, 'Not logged in (unable to fetch user details)', false)).to.equal('disconnected');
        // No success line: still inconclusive.
        expect(classifyAgentConnectionProbe('cursor', 0, 'Unable to fetch user details', false)).to.equal('unknown');
    });

    it('keeps Cursor plain status lines classified: not logged in is disconnected, a logged-in account is connected', () => {
        expect(classifyAgentConnectionProbe('cursor', 0, 'Not logged in', false)).to.equal('disconnected');
        expect(classifyAgentConnectionProbe('cursor', 0, '✓ Logged in as dev@example.com', false)).to.equal('connected');
    });

    it('treats OpenCode with zero saved credentials as signed out, even though it exits 0', () => {
        // Real `opencode auth list` output with an empty auth store (exit 0).
        expect(classifyAgentConnectionProbe('opencode', 0, '┌  Credentials ~/.local/share/opencode/auth.json\n│\n└  0 credentials', false)).to.equal('disconnected');
        expect(classifyAgentConnectionProbe('opencode', 0, '┌  Credentials\n│\n●  OpenCode api\n│\n└  1 credentials', false)).to.equal('connected');
    });

    it('withholds API keys from Codex (and its auth probe) but not from QAIQ', () => {
        const env = { OPENAI_API_KEY: 'sk-proj', codex_api_key: 'k', OPENAI_BASE_URL: 'https://x', PATH: '/usr/bin' };
        expect(stripSignInOnlyAgentApiKeyEnv({ ...env }, 'codex')).to.deep.equal({ PATH: '/usr/bin' });
        expect(stripSignInOnlyAgentApiKeyEnv({ ...env }, 'qaiq')).to.deep.equal(env);
        expect(resolveTaskHarnessId(undefined, 'codex exec --json hola')).to.equal('codex');
        expect(resolveTaskHarnessId(undefined, '/usr/local/bin/codex exec')).to.equal('codex');
        expect(resolveTaskHarnessId(undefined, 'qaiq -p "use codex"')).to.equal(undefined);
        expect(resolveTaskHarnessId('Codex', 'anything')).to.equal('codex');
    });

    it('probes Copilot from the account its login records, and never reads a missing account as a sign-out', function (): void {
        if (process.platform === 'win32') {
            this.skip();
        }
        const probe = resolveAgentConnectionProbe('copilot', 'copilot');
        expect(probe?.file).to.equal('sh');
        expect(probe?.args.join(' ')).to.contain('loggedInUsers');
        expect(classifyAgentConnectionProbe('copilot', 0, 'logged in', false)).to.equal('connected');
        expect(classifyAgentConnectionProbe('copilot', 0, 'no copilot account recorded', false)).to.equal('unknown');
    });

    it('withholds inherited Anthropic keys and tokens from Claude, so its own sign-out holds', () => {
        const env = { ANTHROPIC_API_KEY: 'sk-ant', ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_BASE_URL: 'https://x', PATH: '/usr/bin' };
        expect(stripSignInOnlyAgentApiKeyEnv({ ...env }, 'claude')).to.deep.equal({ PATH: '/usr/bin' });
        expect(stripSignInOnlyAgentApiKeyEnv({ ...env }, 'qaiq')).to.deep.equal(env);
    });

    it('probes OpenClaude, Hermes and Gemini CLI with their own sign-in state', () => {
        expect(resolveAgentConnectionProbe('openclaude', 'openclaude')).to.deep.equal({ file: 'openclaude', args: ['auth', 'status'] });
        // Real `openclaude auth status` output of a signed-out 0.31.0.
        expect(classifyAgentConnectionProbe('openclaude', 0, '{\n  "loggedIn": false,\n  "authMethod": "none"\n}', false)).to.equal('disconnected');
        expect(resolveAgentConnectionProbe('hermes', 'hermes')).to.deep.equal({ file: 'hermes', args: ['auth', 'status', 'nous'] });
        expect(classifyAgentConnectionProbe('hermes', 0, 'nous: logged out', false)).to.equal('disconnected');
        expect(classifyAgentConnectionProbe('hermes', 0, 'nous: logged in', false)).to.equal('connected');
        expect(resolveAgentConnectionProbe('antigravity', '/usr/local/bin/gemini')).to.deep.equal({
            file: 'sh',
            args: ['-c', GEMINI_CLI_CONNECTION_PROBE_SCRIPT],
        });
        // The community `ag`/`antigravity` CLI has no sign-in of its own.
        expect(resolveAgentConnectionProbe('antigravity', 'antigravity')).to.equal(undefined);
    });

    it('reads agy sign-in from `agy models`: a listing is connected, the sign-in message is not, anything else is unknown', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agy-probe-'));
        // The probe keys on the executable's basename, so each fake `agy` lives in its own folder.
        const fakeAgy = (name: string, body: string): string => {
            const file = path.join(dir, name, 'agy');
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
            return file;
        };
        const probe = (bin: string): { status: number | null; output: string } => {
            const probeCommand = resolveAgentConnectionProbe('antigravity', bin);
            expect(probeCommand).to.deep.equal({ file: 'sh', args: ['-c', AGY_CLI_CONNECTION_PROBE_SCRIPT, 'agy-probe', bin] });
            const result = spawnSync(probeCommand!.file, [...probeCommand!.args], { encoding: 'utf8' });
            return { status: result.status, output: result.stdout };
        };
        try {
            const signedIn = probe(fakeAgy('agy-in', 'echo "gemini-3.8-flash-high\tGemini 3.8 Flash (High)"'));
            expect(classifyAgentConnectionProbe('antigravity', signedIn.status, signedIn.output, false)).to.equal('connected');
            const signedOut = probe(fakeAgy('agy-out', 'echo "Error: Please sign in to view available models. Launch the CLI without arguments to sign in." >&2; exit 1'));
            expect(classifyAgentConnectionProbe('antigravity', signedOut.status, signedOut.output, false)).to.equal('disconnected');
            const broken = probe(fakeAgy('agy-broken', 'exit 2'));
            expect(classifyAgentConnectionProbe('antigravity', broken.status, broken.output, false)).to.equal('unknown');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('the agy probe returns at once even when agy leaves a helper holding its output open', function (): void {
        if (process.platform === 'win32') {
            this.skip();
        }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agy-helper-'));
        const file = path.join(dir, 'agy');
        // Prints the catalog, then leaves a background helper with agy's stdout/stderr (as agy's language
        // server does). With a `$(…)` pipe the probe waited for that helper's EOF: "Checking sign-in…" forever.
        fs.writeFileSync(file, '#!/bin/sh\necho "gemini-3.8-flash-high"\nsleep 8 &\nexit 0\n', { mode: 0o755 });
        try {
            const started = Date.now();
            const result = spawnSync('sh', ['-c', AGY_CLI_CONNECTION_PROBE_SCRIPT, 'agy-probe', file], { encoding: 'utf8', timeout: 20_000 });
            expect(Date.now() - started).to.be.lessThan(5_000);
            expect(classifyAgentConnectionProbe('antigravity', result.status, result.stdout, false)).to.equal('connected');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('gives agy a longer probe budget than the other harnesses (a slow language-server start is not a sign-out)', () => {
        expect(resolveAgentConnectionProbeTimeoutMs('antigravity')).to.equal(QAAP_AGY_CONNECTION_PROBE_TIMEOUT_MS);
        expect(resolveAgentConnectionProbeTimeoutMs(' Gemini ')).to.equal(QAAP_AGY_CONNECTION_PROBE_TIMEOUT_MS);
        expect(resolveAgentConnectionProbeTimeoutMs('codex')).to.equal(QAAP_AGENT_CONNECTION_PROBE_TIMEOUT_MS);
        expect(QAAP_AGY_CONNECTION_PROBE_TIMEOUT_MS).to.be.greaterThan(20_000);
        expect(AGY_CLI_CONNECTION_PROBE_SCRIPT).to.contain('timeout -k 2 20');
    });

    it('the agy probe still answers signed-in when agy takes longer than the old 8 s limit', function (): void {
        if (process.platform === 'win32') {
            this.skip();
        }
        this.timeout(25_000);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agy-slow-'));
        const file = path.join(dir, 'agy');
        const timeoutBin = path.join(dir, 'timeout');
        const recorded = path.join(dir, 'timeout-args');
        fs.writeFileSync(file, '#!/bin/sh\necho "gemini-3.8-flash-high"\nexit 0\n', { mode: 0o755 });
        fs.writeFileSync(
            timeoutBin,
            '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$(dirname "$0")/timeout-args"\nshift 3\nexec "$@"\n',
            { mode: 0o755 },
        );
        try {
            const result = spawnSync('sh', ['-c', AGY_CLI_CONNECTION_PROBE_SCRIPT, 'agy-probe', file], {
                encoding: 'utf8',
                timeout: 22_000,
                env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH ?? ''}` },
            });
            expect(fs.readFileSync(recorded, 'utf8').trim().split('\n')).to.deep.equal(['-k', '2', '20', file, 'models']);
            expect(classifyAgentConnectionProbe('antigravity', result.status, result.stdout, false)).to.equal('connected');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('settles a probe as unknown when its pipes stay open past the timeout', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip();
        }
        this.timeout(10_000);
        const started = Date.now();
        // `sleep` inherits the probe's stdout and outlives the killed shell: execFile alone never calls back.
        const state = await probeAgentConnectionState('codex', 'sh', {
            file: 'sh',
            args: ['-c', 'sleep 8 & sleep 8'],
            timeoutMs: 300,
        });
        expect(state).to.equal('unknown');
        expect(Date.now() - started).to.be.lessThan(300 + QAAP_AGENT_CONNECTION_PROBE_SETTLE_GRACE_MS + 2_000);
    });

    it('reads Gemini CLI sign-in from the credential file in HOME', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-gemini-probe-'));
        const run = (): string => execFileSync('sh', ['-c', GEMINI_CLI_CONNECTION_PROBE_SCRIPT], { env: { ...process.env, HOME: home } }).toString();
        try {
            expect(classifyAgentConnectionProbe('antigravity', 0, run(), false)).to.equal('disconnected');
            fs.mkdirSync(path.join(home, '.gemini'));
            fs.writeFileSync(path.join(home, '.gemini', 'oauth_creds.json'), '{"refresh_token":"x"}');
            expect(classifyAgentConnectionProbe('antigravity', 0, run(), false)).to.equal('connected');
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });

    for (const harness of settingsHarnesses) {
        it(`reports ${harness.id} disconnected until its tenant API key is saved`, () => {
            const preferences: Record<string, unknown> = {};
            const readPreference = (key: string): unknown => preferences[key];
            expect(hasAgentSettingsCredentials(harness.id, readPreference)).to.equal(false);
            preferences[harness.key] = 'tenant-api-key';
            expect(hasAgentSettingsCredentials(harness.id, readPreference)).to.equal(true);
        });
    }

    it('checks OpenCode credentials with its provider credential list command', () => {
        expect(resolveAgentConnectionProbeArgs('opencode')).to.deep.equal(['auth', 'list']);
        expect(classifyAgentConnectionProbe('opencode', 0, 'anthropic · api key', false)).to.equal('connected');
        expect(classifyAgentConnectionProbe('opencode', 0, 'No credentials configured', false)).to.equal('disconnected');
    });

    it('checks Codex, Claude, and Cursor using their own status commands', () => {
        expect(resolveAgentConnectionProbeArgs('codex')).to.deep.equal(['login', 'status']);
        expect(resolveAgentConnectionProbeArgs('claude')).to.deep.equal(['auth', 'status']);
        expect(resolveAgentConnectionProbeArgs('cursor')).to.deep.equal(['status']);
        expect(classifyAgentConnectionProbe('codex', 0, 'Logged in using ChatGPT', false)).to.equal('connected');
        expect(classifyAgentConnectionProbe('claude', 1, 'Not logged in', false)).to.equal('disconnected');
        expect(classifyAgentConnectionProbe('cursor', 0, 'Authenticated as alice', false)).to.equal('connected');
        expect(classifyAgentConnectionProbe('cursor', 0, '{"authenticated":false}', false)).to.equal('disconnected');
    });

    it('keeps unverified or unsupported authentication state unknown', () => {
        expect(resolveAgentConnectionProbeArgs('copilot')).to.equal(undefined);
        expect(resolveAgentConnectionProbeArgs('qwen')).to.equal(undefined);
        expect(classifyAgentConnectionProbe('codex', 1, 'invalid command', false)).to.equal('unknown');
        expect(classifyAgentConnectionProbe('codex', null, '', true)).to.equal('unknown');
        expect(hasAgentSettingsCredentials('opencode', () => 'api-key')).to.equal(undefined);
    });
});

function getCodexDefinition(): typeof QAAP_BUILTIN_AGENT_DEFINITIONS[number] {
    const codex = QAAP_BUILTIN_AGENT_DEFINITIONS.find(agent => agent.id === 'codex');
    if (!codex) {
        throw new Error('The Codex built-in agent definition is missing.');
    }
    return codex;
}

function getCodexTemplate(): string {
    return getCodexDefinition().template;
}

describe('resolveQaiqEnvFallbackModel', () => {

    it('prefers Gemini, then OpenRouter, then NVIDIA, then Ollama', () => {
        expect(resolveQaiqEnvFallbackModel({ GEMINI_API_KEY: 'g' })?.provider).to.equal('gemini');
        expect(resolveQaiqEnvFallbackModel({ OPENROUTER_API_KEY: 'or' })?.vendor).to.equal('openrouter');
        expect(resolveQaiqEnvFallbackModel({ NVIDIA_API_KEY: 'nv' })?.vendor).to.equal('nvidia');
        expect(resolveQaiqEnvFallbackModel({ OLLAMA_HOST: 'http://127.0.0.1:11434' }))
            .to.deep.equal({ provider: 'ollama', vendor: 'ollama', modelId: 'qwen2.5-coder:7b' });
    });

    it('defaults an env-only OpenRouter key to the live head of the curated free list', () => {
        // Oct 21 2026: the hardcoded `nvidia/nemotron-3-super-120b-a12b:free` went dead (404) and
        // every default turn burnt a failed attempt. The default now follows the curated list.
        const model = resolveQaiqEnvFallbackModel({ OPENROUTER_API_KEY: 'or' });
        expect(model).to.deep.equal({ provider: 'openai', vendor: 'openrouter', modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free' });
        expect(model?.modelId).to.equal(findQaiqByokProvider('openrouter')?.fallbackModels?.[0]);
        expect(resolveQaiqProviderFlagsFromEnv({ OPENROUTER_API_KEY: 'or' }))
            .to.equal('--provider openai --model nvidia/nemotron-3-ultra-550b-a55b:free');
    });

    it('keeps OPENAI_API_KEY-only as flags without inventing a model id', () => {
        expect(resolveQaiqEnvFallbackModel({ OPENAI_API_KEY: 'sk' })).to.equal(undefined);
        expect(resolveQaiqProviderFlagsFromEnv({ OPENAI_API_KEY: 'sk' })).to.equal('--provider openai');
        expect(resolveQaiqProviderFlagsFromEnv({ OLLAMA_HOST: 'http://127.0.0.1:11434' }))
            .to.equal('--provider ollama --model qwen2.5-coder:7b');
    });
});

describe('Codex prompt transport', () => {

    it('keeps prompt improvement text out of the Codex subcommand position', () => {
        const template = getCodexTemplate();
        const result = buildPromptTransportCommand(
            template,
            'Rewrite the user prompt below so it is clearer.',
            'codex',
            { id: 'codex', bin: 'codex', template },
            { model_flags: '-m gpt-5.6-luna' },
        );

        expect(result.command).to.equal('codex exec --json --skip-git-repo-check -c check_for_update_on_startup=false -m gpt-5.6-luna -');
        expect(result.stdinPrompt).to.contain('Rewrite the user prompt');
        expect(result.command).not.to.contain('the user prompt');
    });

    it('uses the stdin marker without putting the prompt into argv', () => {
        const prompt = 'A'.repeat(12_000);
        const result = applyTemplateWithStdinPrompt(
            getCodexTemplate(),
            { model_flags: '-m gpt-5.6-luna' },
        );

        expect(result).to.equal('codex exec --json --skip-git-repo-check -c check_for_update_on_startup=false -m gpt-5.6-luna -');
        expect(result).not.to.contain(prompt);
    });

    it('returns long Codex task context separately from the command', () => {
        const prompt = 'A'.repeat(12_000);
        const ctx = {
            resolveAgentId: () => 'codex',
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
            detectedAgents: new Map([['codex', {
                id: 'codex',
                label: 'Codex',
                bin: 'codex',
                template: getCodexTemplate(),
            }]]),
            buildTemplateVars: () => ({ model_flags: '-m gpt-5.6-luna' }),
        };

        const result = buildAgentCommandExtracted(
            ctx as unknown as QaapAgentTaskRunnerContext,
            prompt,
            'codex',
            true,
            undefined,
            process.cwd(),
            undefined,
            undefined,
            'full-access',
        );

        expect(result.agentId).to.equal('codex');
        expect(result.stdinPromptMode).to.equal('plain');
        expect(result.stdinPrompt).to.contain(prompt);
        expect(result.command).to.match(/\s-$/);
        expect(result.command.length).to.be.lessThan(1_000);
    });
});

describe('agentUsesPlainStdinPrompt', () => {

    it('covers stdin harnesses and leaves shell on argv', () => {
        expect(agentUsesPlainStdinPrompt('cursor', { bin: 'cursor-agent' })).to.equal(true);
        expect(agentUsesPlainStdinPrompt('cursor', { bin: 'agent' })).to.equal(true);
        expect(agentUsesPlainStdinPrompt('codex', getCodexDefinition())).to.equal(true);
        expect(agentUsesPlainStdinPrompt('claude', { bin: 'claude' })).to.equal(true);
        expect(agentUsesPlainStdinPrompt('qaiq', { bin: 'qaiq' })).to.equal(true);
        expect(agentUsesPlainStdinPrompt('shell')).to.equal(false);
        expect(resolveAgentPromptTransport('grok', { bin: 'grok' })).to.deep.equal({
            kind: 'prompt-file',
            flag: '--prompt-file',
        });
    });
});

describe('Windows-safe prompt transport', () => {

    // The native one-shot argv contract: ACP is on by default for these harnesses, so their kill switches are off here.
    let restoreAcpEnv: () => void = () => undefined;
    beforeEach(() => { restoreAcpEnv = pinQaapAcpFlavorsNative(['copilot', 'grok', 'antigravity']); });
    afterEach(() => restoreAcpEnv());

    it('strips prompt-taking -p flags without leaving a dangling -p', () => {
        expect(applyTemplateWithoutPromptFlag(
            'copilot --autopilot --yolo --max-autopilot-continues 20 -p {prompt}',
        )).to.equal('copilot --autopilot --yolo --max-autopilot-continues 20');
        expect(applyTemplateWithoutPromptFlag(
            'gemini --approval-mode=yolo -p {prompt}',
        )).to.equal('gemini --approval-mode=yolo');
        expect(applyTemplateWithoutPromptFlag(
            'grok --always-approve {model_flags} -p {prompt}',
            { model_flags: '-m grok-4.5' },
        )).to.equal('grok --always-approve -m grok-4.5');
    });

    it('keeps Claude/Cursor -p print flags when only the prompt token is omitted', () => {
        expect(applyTemplateForPromptTransport(
            'claude --print --output-format stream-json -p {prompt}',
            { kind: 'plain-stdin', placeholder: 'omit' },
        )).to.equal('claude --print --output-format stream-json -p');
        expect(applyTemplateForPromptTransport(
            'cursor-agent -p --force --trust --approve-mcps {model_flags} {prompt}',
            { kind: 'plain-stdin', placeholder: 'omit' },
            { model_flags: '' },
        )).to.equal('cursor-agent -p --force --trust --approve-mcps');
    });

    it('uses - as the Codex / flag-value stdin marker', () => {
        expect(applyTemplateForPromptTransport(
            getCodexTemplate(),
            { kind: 'plain-stdin', placeholder: 'dash' },
            { model_flags: '-m gpt-5.6-luna' },
        )).to.equal('codex exec --json --skip-git-repo-check -c check_for_update_on_startup=false -m gpt-5.6-luna -');
        expect(applyTemplateForPromptTransport(
            'hermes --yolo chat -Q -q {prompt}',
            { kind: 'plain-stdin', placeholder: 'dash' },
        )).to.equal('hermes --yolo chat -Q -q -');
    });

    it('routes every shipped harness off argv, except agy (documented exception)', () => {
        for (const definition of QAAP_BUILTIN_AGENT_DEFINITIONS) {
            const transport = resolveAgentPromptTransport(definition.id, definition);
            // agy 1.5.9 ignores stdin in text mode (verified: `printf ... | agy -p -` never sees the prompt) and has
            // no prompt-file flag, so its prompt travels in argv under the size guard in planArgvPrompt. Every other
            // harness must stay off argv: a single argv argument is bounded (Linux 128 KiB, Windows cmd.exe ~8 KiB).
            if (definition.bin === 'agy') {
                expect(transport, definition.id).to.deep.equal({ kind: 'argv-prompt' });
                continue;
            }
            expect(transport.kind, definition.id).to.not.equal('argv');
            expect(transport.kind, definition.id).to.not.equal('argv-prompt');
            const command = applyTemplateForPromptTransport(
                definition.template,
                transport,
                { model_flags: '-m test-model', qaiq_flags: '--provider test' },
            );
            expect(command, definition.id).not.to.match(/A{20}/);
            expect(command.length, definition.id).to.be.lessThan(400);
        }
        expect(resolveAgentPromptTransport('qaiq', {
            id: 'qaiq',
            bin: 'qaiq',
            template: 'qaiq --print {qaiq_flags} {prompt}',
        }).kind).to.equal('plain-stdin');
    });
});

describe('agy argv prompt transport', () => {

    let restoreAcpEnv: () => void = () => undefined;
    beforeEach(() => { restoreAcpEnv = pinQaapAcpFlavorsNative(['copilot', 'grok', 'antigravity']); });
    afterEach(() => restoreAcpEnv());

    const agyDetected = { id: 'antigravity', bin: 'agy', template: 'agy -p {prompt}' };

    /** Minimal runner context: buildAgentCommand only needs the template, identity and repo-context readers. */
    function agyContext(): QaapAgentTaskRunnerContext {
        return {
            resolveAgentId: () => 'antigravity',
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
            resolveAgentSpawnIdentity: () => ({}),
            applyTemplate,
            applyTemplateWithoutPrompt,
            detectedAgents: new Map([['antigravity', agyDetected]]),
            buildTemplateVars: () => ({}),
        } as unknown as QaapAgentTaskRunnerContext;
    }

    it('classifies agy as the argv-prompt harness, never a stdin one', () => {
        expect(resolveAgentPromptTransport('antigravity', agyDetected)).to.deep.equal({ kind: 'argv-prompt' });
        expect(agentUsesPlainStdinPrompt('antigravity', agyDetected)).to.equal(false);
        expect(resolveAgentPromptTransport('antigravity', { id: 'antigravity', bin: 'gemini', template: 'gemini -p {prompt}' }))
            .to.deep.equal({ kind: 'plain-stdin', placeholder: 'omit-flag' });
    });

    it('passes the real prompt in argv instead of a `-` stdin marker', () => {
        const prompt = 'Preview feedback: quiero que no salga este boton. Selector: button.primary ZETA-42';
        const result = buildAgentCommandExtracted(agyContext(), prompt, 'antigravity', true, undefined, process.cwd(), undefined, undefined, 'full-access');
        expect(result.command).to.contain('ZETA-42');
        expect(result.command).to.contain('quiero que no salga este boton');
        expect(result.command).to.contain('button.primary');
        expect(result.command).not.to.match(/-p -(\s|$)/);
        expect(result.stdinPrompt).to.equal(undefined);
        expect(result.promptTempDir).to.equal(undefined);
    });

    it('builds the argv command for a short prompt without a temp file', () => {
        const built = buildPromptTransportCommand('agy -p {prompt}', 'hello there', 'antigravity', agyDetected);
        expect(built.command).to.equal(`agy -p ${shellQuote('hello there')}`);
        expect(built.stdinPrompt).to.equal(undefined);
        expect(built.promptTempDir).to.equal(undefined);
    });

    it('moves an oversized prompt to a private file and points argv at it, without truncating', function () {
        const tail = 'TAIL-MARKER-7731';
        const prompt = `${'x'.repeat(AGENT_ARGV_PROMPT_LIMIT_POSIX_BYTES + 1024)}\n${tail}`;
        const built = buildPromptTransportCommand('agy -p {prompt}', prompt, 'antigravity', agyDetected);
        expect(built.promptTempDir).to.be.a('string');
        const dir = built.promptTempDir!;
        try {
            expect(built.command).to.contain('Read the file at ');
            expect(built.command).to.contain('follow the instructions it contains exactly');
            expect(built.command).not.to.contain(tail);
            const file = path.join(dir, 'prompt.txt');
            expect(path.isAbsolute(file)).to.equal(true);
            expect(fs.readFileSync(file, 'utf8')).to.equal(prompt);
            if (process.platform !== 'win32') {
                expect(fs.statSync(file).mode & 0o777).to.equal(0o600);
            }
        } finally {
            removeAgentPromptTempDir(dir);
        }
        expect(fs.existsSync(dir)).to.equal(false);
    });

    it('keeps a prompt at the limit inline, and moves one byte over it to the file', () => {
        const atLimit = 'y'.repeat(AGENT_ARGV_PROMPT_LIMIT_POSIX_BYTES);
        if (process.platform !== 'win32') {
            const inline = planArgvPrompt(atLimit);
            expect(inline.prompt).to.equal(atLimit);
            expect(inline.promptTempDir).to.equal(undefined);
            const spilled = planArgvPrompt(`${atLimit}z`);
            expect(spilled.prompt).to.contain('Read the file at ');
            removeAgentPromptTempDir(spilled.promptTempDir);
        }
    });
});

describe('applyTemplate', () => {

    it('normalises template whitespace but keeps the quoted prompt byte-for-byte', () => {
        const prompt = "fix --yolo  now\n\n  it's  done";
        expect(applyTemplate('codex   exec {flags}  {prompt}', prompt, { flags: '' }))
            .to.equal(`codex exec ${shellQuote(prompt)}`);
        expect(applyTemplate('claude  --print -p', prompt))
            .to.equal(`claude --print -p ${shellQuote(prompt)}`);
    });
});

describe('Cursor Agent prompt transport', () => {

    it('sends a long prompt on stdin so Windows cmd.exe is not overflowed', () => {
        const prompt = 'A'.repeat(12_000);
        const ctx = {
            resolveAgentId: () => 'cursor',
            stripLeadingAgentMention: (value: string) => value,
            readAgentInstructions: () => 'INSTRUCTIONS'.repeat(200),
            readRepoMap: () => 'MAP'.repeat(200),
            readRelevantFiles: () => undefined,
            readGitStatusSnapshot: () => undefined,
            readRepoMemory: () => undefined,
            readResearchLedger: () => undefined,
            readProjectInfo: () => undefined,
            assertQaiqConfigured: () => undefined,
            assertAgentModelAccess: () => undefined,
            applyTemplateWithoutPrompt,
            detectedAgents: new Map([['cursor', {
                id: 'cursor',
                label: 'Cursor Agent',
                bin: 'cursor-agent',
                template: 'cursor-agent -p --force --trust --approve-mcps {model_flags} {prompt}',
            }]]),
            buildTemplateVars: () => ({ model_flags: '' }),
        };

        const result = buildAgentCommandExtracted(
            ctx as unknown as QaapAgentTaskRunnerContext,
            prompt,
            'cursor',
            true,
            undefined,
            process.cwd(),
            undefined,
            undefined,
            'full-access',
        );

        expect(result.agentId).to.equal('cursor');
        expect(result.stdinPromptMode).to.equal('plain');
        expect(result.stdinPrompt).to.contain(prompt);
        expect(result.command).to.match(/^cursor-agent\b/);
        expect(result.command).not.to.contain(prompt);
        expect(result.command.length).to.be.lessThan(200);
    });

    it('uses the official `agent` binary the same way', () => {
        const prompt = 'B'.repeat(9_000);
        const result = buildAgentCommandExtracted(
            {
                resolveAgentId: () => 'cursor',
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
                applyTemplateWithoutPrompt,
                detectedAgents: new Map([['cursor', {
                    id: 'cursor',
                    label: 'Cursor Agent',
                    bin: 'agent',
                    template: 'agent -p --force {prompt}',
                }]]),
                buildTemplateVars: () => ({}),
            } as unknown as QaapAgentTaskRunnerContext,
            prompt,
            'cursor',
            true,
            undefined,
            process.cwd(),
            undefined,
            undefined,
            'full-access',
        );

        expect(result.command).to.match(/^agent\b/);
        expect(result.command).not.to.contain(prompt);
        expect(result.stdinPromptMode).to.equal('plain');
        expect(result.stdinPrompt).to.contain(prompt);
        expect(result.command.length).to.be.lessThan(200);
    });
});

function commandCtx(id: string, template: string, bin = id): {
    resolveAgentId: () => string;
    stripLeadingAgentMention: (value: string) => string;
    readAgentInstructions: () => undefined;
    readRepoMap: () => undefined;
    readRelevantFiles: () => undefined;
    readGitStatusSnapshot: () => undefined;
    readRepoMemory: () => undefined;
    readResearchLedger: () => undefined;
    readProjectInfo: () => undefined;
    assertQaiqConfigured: () => undefined;
    assertAgentModelAccess: () => undefined;
    applyTemplateWithoutPrompt: typeof applyTemplateWithoutPrompt;
    detectedAgents: Map<string, { id: string; label: string; bin: string; template: string }>;
    buildTemplateVars: () => Record<string, string>;
    resolveAgentSpawnIdentity: () => { uid?: number; gid?: number };
} {
    return {
        resolveAgentId: () => id,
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
        applyTemplateWithoutPrompt,
        detectedAgents: new Map([[id, { id, label: id, bin, template }]]),
        buildTemplateVars: () => ({}),
        resolveAgentSpawnIdentity: () => ({}),
    };
}

describe('other harness prompt transport', () => {

    const longPrompt = 'C'.repeat(10_000);

    it('adds Plan instructions to the agent context while preserving the user request', () => {
        const userPrompt = 'Explain the authentication flow';
        const ctx = commandCtx('opencode', 'opencode run --format json --dangerously-skip-permissions {prompt}');
        const result = buildAgentCommandExtracted(
            ctx as unknown as QaapAgentTaskRunnerContext,
            userPrompt,
            'opencode',
            true,
            undefined,
            process.cwd(),
            undefined,
            'plan',
            'full-access',
            undefined,
            undefined,
            true,
        );

        expect(result.command).not.to.include('--dangerously-skip-permissions');
        expect(result.stdinPrompt).to.contain('[Qaap interaction-mode system instruction]');
        expect(result.stdinPrompt).to.contain('The user selected Plan mode.');
        expect(result.stdinPrompt).to.contain(userPrompt);
        expect(result.stdinPrompt).not.to.contain('[QAIQ Plan mode]');
    });

    it('sends Claude, OpenCode, Copilot, and QAIQ prompts on stdin', () => {
        const cases: Array<{ id: string; template: string; leading: RegExp }> = [
            { id: 'claude', template: 'claude --print -p {prompt}', leading: /^claude\b/ },
            { id: 'opencode', template: 'opencode run --format json --dangerously-skip-permissions {prompt}', leading: /^opencode\b/ },
            { id: 'copilot', template: 'copilot --autopilot --yolo --max-autopilot-continues 20 -p {prompt}', leading: /^copilot\b/ },
            { id: 'qaiq', template: 'qaiq --print --output-format stream-json {prompt}', leading: /^qaiq\b/ },
        ];
        for (const entry of cases) {
            const result = buildAgentCommandExtracted(
                commandCtx(entry.id, entry.template) as unknown as QaapAgentTaskRunnerContext,
                longPrompt,
                entry.id,
                true,
                undefined,
                process.cwd(),
                undefined,
                undefined,
                'full-access',
            );
            expect(result.stdinPromptMode, entry.id).to.equal('plain');
            expect(result.stdinPrompt, entry.id).to.contain(longPrompt);
            expect(result.command, entry.id).to.match(entry.leading);
            expect(result.command, entry.id).not.to.contain(longPrompt);
            expect(result.command.length, entry.id).to.be.lessThan(1_000);
        }
    });

    it('writes a Grok prompt file instead of overflowing argv', () => {
        const result = buildAgentCommandExtracted(
            commandCtx('grok', 'grok --always-approve -p {prompt}') as unknown as QaapAgentTaskRunnerContext,
            longPrompt,
            'grok',
            true,
            undefined,
            process.cwd(),
            undefined,
            undefined,
            'full-access',
        );
        // The path is shell-quoted (single quotes on POSIX, double quotes on Windows) or bare.
        const match = /--prompt-file\s+(?:'([^']+)'|"([^"]+)"|(\S+))/.exec(result.command);
        expect(result.stdinPromptMode).to.equal(undefined);
        expect(result.command).not.to.contain(longPrompt);
        expect(match, result.command).to.not.equal(null);
        const file = match![1] ?? match![2] ?? match![3];
        try {
            expect(fs.readFileSync(file, 'utf8')).to.contain(longPrompt);
        } finally {
            fs.rmSync(path.dirname(file), { recursive: true, force: true });
        }
    });
});

describe('resolveExistingExecutablePath', () => {

    it('resolves a Windows .cmd shim when where prints the extensionless name', () => {
        const files = new Set(['C:\\npm\\cursor-agent.cmd']);
        expect(resolveExistingExecutablePath(['C:\\npm\\cursor-agent'], {
            platform: 'win32',
            pathExt: '.COM;.EXE;.BAT;.CMD',
            stat: filePath => files.has(filePath) ? { isFile: () => true } : undefined,
        })).to.equal('C:\\npm\\cursor-agent.cmd');
    });

    it('uses the first existing where line', () => {
        const files = new Set(['C:\\bin\\claude.exe']);
        expect(resolveExistingExecutablePath([
            'INFO: Could not find files',
            'C:\\missing\\claude',
            'C:\\bin\\claude.exe',
        ], {
            platform: 'win32',
            pathExt: '.EXE',
            stat: filePath => files.has(filePath) ? { isFile: () => true } : undefined,
        })).to.equal('C:\\bin\\claude.exe');
    });
});

describe('prependPathEntry', () => {

    it('preserves Windows Path casing instead of creating a shadow PATH entry', () => {
        const env: NodeJS.ProcessEnv = { Path: 'C:\\existing' };

        prependPathEntry(env, 'C:\\helper-bin');

        expect(env.Path).to.equal(`C:\\helper-bin${path.delimiter}C:\\existing`);
        expect(env.PATH).to.equal(undefined);
    });
});

describe('captureWorktreeStatus isolation', () => {

    it('does not report a parent repository when cwd has no .git', () => {
        const nested = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-worktree-nongit-'));
        try {
            expect(captureWorktreeStatus(nested)).to.equal(undefined);
            expect(captureWorktreeFingerprint(nested)).to.equal(undefined);
        } finally {
            fs.rmSync(nested, { recursive: true, force: true });
        }
    });
});
