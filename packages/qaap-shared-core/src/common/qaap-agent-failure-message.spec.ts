// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    describeAgentTurnFailure,
    parseProviderErrorEnvelope,
    detectAgentFailureKind,
    extractRetiredModelId,
    detectAgentFailureProviderLabel,
    extractAgentLogFailureHint,
    formatProviderPreflightNote,
    extractLastFailedToolFromMessage,
    formatStoredAgentFailureMessage,
    isQaiqProviderKeyMissingFailure as isStoredProviderKeyMissingFailure,
    localizeProviderKeyUnreadableMessage,
    isPiSignInRejectedFailure,
    isPiProviderSignInRefusal,
    isGeminiIneligibleTierText,
    isAgentLimitFailureText,
    isAgentLimitNoticeReply,
    localizeAgentFailureMessage,
    localizeAgentFailureShortReason,
    localizeGenericAgentFailureMessage,
    localizeMissingCodingAgentMessage,
    localizeRetiredModelMessage,
    resolveAgentTurnFailureMessage,
    resolveAgentTurnFailureTechnicalContent,
    summarizeCollapsedAgentFailure,
} from './qaap-agent-failure-message';
import { rememberQaapHostedRuntime } from './qaap-hosted-agent-auth-policy';
import {
    CODEX_MODEL_NOT_SUPPORTED_LOG,
    CODEX_USAGE_LIMIT_LOG,
    NVIDIA_MODEL_END_OF_LIFE_LOG,
    PROVIDER_ENDPOINT_404_LOG,
} from './test/qaap-agent-failure-log-fixtures';

describe('qaap-agent-failure-message', () => {
    it('asks a sign-in harness to sign in when its provider rejects an API key, QAIQ included (no API-key CTA)', () => {
        const codexLog = 'unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-***dUA';
        const codex = resolveAgentTurnFailureMessage(codexLog, { state: 'failed', agentId: 'codex' });
        expect(codex).to.match(/needs you to sign in/i);
        expect(codex).not.to.match(/401|sk-proj|API key/i);
        expect(resolveAgentTurnFailureMessage(codexLog, { state: 'failed', agentId: 'qaiq' })).to.match(/needs you to sign in/i);
    });

    afterEach(() => {
        rememberQaapHostedRuntime(false);
    });

    it('detectAgentFailureKind recognizes quota and credit exhaustion', () => {
        expect(detectAgentFailureKind('{"error":{"type":"invalid_request","message":"quota exceeded"}}'))
            .to.equal('quota');
        expect(detectAgentFailureKind('Free credits for Kimi K2.6 are exhausted.'))
            .to.equal('quota');
    });

    it('does not classify an ordinary invalid request as exhausted quota', () => {
        expect(detectAgentFailureKind('{"error":{"type":"invalid_request","message":"malformed input"}}'))
            .to.equal(undefined);
    });

    it('detectAgentFailureKind recognizes rate limits', () => {
        expect(detectAgentFailureKind('HTTP 429: rate_limit_exceeded'))
            .to.equal('rate_limit');
        expect(detectAgentFailureKind('Too many requests — try again later'))
            .to.equal('rate_limit');
    });

    it('detectAgentFailureKind recognizes model unavailable messages', () => {
        expect(detectAgentFailureKind('There was an issue with the selected model.'))
            .to.equal('model_unavailable');
        expect(detectAgentFailureKind('model_not_found: kimi-k2.6'))
            .to.equal('model_unavailable');
    });

    it('detectAgentFailureKind recognizes tool-support errors before model availability', () => {
        // OpenRouter's 404 when `tools` is sent to a model without a tool-capable endpoint.
        expect(detectAgentFailureKind('404 No endpoints found that support tool use.'))
            .to.equal('tool_unsupported');
        expect(detectAgentFailureKind('The model tencent/hy3:free does not support tools.'))
            .to.equal('tool_unsupported');
        expect(detectAgentFailureKind('Error: function calling is not supported by this model'))
            .to.equal('tool_unsupported');
        // Must win over model_unavailable when both could plausibly match the sentence.
        expect(detectAgentFailureKind('The selected model does not support tool use.'))
            .to.equal('tool_unsupported');
    });

    it('detectAgentFailureKind recognizes a missing agent CLI as setup, not a crash', () => {
        expect(detectAgentFailureKind('stderr\nError: command not found: qaiq\n'))
            .to.equal('cli_missing');
        expect(detectAgentFailureKind('openclaude: command not found'))
            .to.equal('cli_missing');
        expect(detectAgentFailureKind('spawn qaiq ENOENT'))
            .to.equal('cli_missing');
        expect(detectAgentFailureKind('\'qaiq\' is not recognized as an internal or external command'))
            .to.equal('cli_missing');
        expect(detectAgentFailureKind('command not found: cursor-agent'))
            .to.equal('cli_missing');
        expect(detectAgentFailureKind('bash: /usr/local/bin/openclaude: No such file or directory'))
            .to.equal('cli_missing');
        expect(detectAgentFailureKind('Cannot find the qaiq executable'))
            .to.equal('cli_missing');
    });

    it('classifies the Codex ChatGPT-plan usage limit as quota and keeps its retry time', () => {
        const line = 'You\'ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at Nov 19th, 2026 12:56 AM.';
        expect(detectAgentFailureKind(line)).to.equal('quota');
        expect(detectAgentFailureKind(CODEX_USAGE_LIMIT_LOG)).to.equal('quota');
        expect(resolveAgentTurnFailureMessage(CODEX_USAGE_LIMIT_LOG, { state: 'failed', agentId: 'codex' }))
            .to.match(/try again at Nov 19th, 2026 12:56 AM/);
    });

    it('classifies the Codex unsupported-model 404 as model_unavailable', () => {
        const line = '{"error":{"message":"The \'gpt-5.6-sol\' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found"}}';
        expect(detectAgentFailureKind(line)).to.equal('model_unavailable');
        expect(detectAgentFailureKind(CODEX_MODEL_NOT_SUPPORTED_LOG)).to.equal('model_unavailable');
    });

    it('detectAgentFailureKind classifies the OpenCode free usage limit as quota', () => {
        expect(detectAgentFailureKind(
            'ERROR 2026-10-24T10:00:00 service=session.processor level=ERROR message="stream error" small=false error.error="AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go"',
        )).to.equal('quota');
        expect(detectAgentFailureKind('[qaap] OpenCode reported: AI_APICallError: Free usage limit reached.'))
            .to.equal('quota');
    });

    it('classifies OpenCode\'s ProviderModelNotFoundError as model_unavailable, however the message is split', () => {
        expect(detectAgentFailureKind('ProviderModelNotFoundError: Model not found: opencode/beam-free')).to.equal('model_unavailable');
        expect(detectAgentFailureKind('ERROR message="stream error" error.name="ProviderModelNotFoundError"')).to.equal('model_unavailable');
    });

    it('does not classify prose that merely mentions a quota or billing as quota', () => {
        // Successful replies and tool output from this repo: the bare words are not a provider limit.
        expect(detectAgentFailureKind('Hola. Te explico cómo funciona el quota del plan de facturación (billing) en Airwallex.'))
            .to.equal(undefined);
        expect(detectAgentFailureKind('expect(quota).to.equal(3); billing total = 42')).to.equal(undefined);
        expect(detectAgentFailureKind('Free credits are included in the starter plan.')).to.equal(undefined);
        expect(detectAgentFailureKind('Added a billing page and a quota badge to the settings.')).to.equal(undefined);
    });

    it('still classifies real provider quota messages as quota', () => {
        expect(detectAgentFailureKind('Individual quota reached. Please upgrade your subscription. Resets in 54h16m14s.'))
            .to.equal('quota');
        expect(detectAgentFailureKind('Quota exceeded for quota metric generate requests')).to.equal('quota');
        expect(detectAgentFailureKind('You exceeded your current quota, please check your plan and billing details.'))
            .to.equal('quota');
        expect(detectAgentFailureKind('This model has reached its quota. Switch model or effort in the composer.'))
            .to.equal('quota');
        expect(detectAgentFailureKind('Error: 429 insufficient_quota')).to.equal('quota');
        expect(detectAgentFailureKind('Your billing hard limit has been reached.')).to.equal('quota');
        expect(detectAgentFailureKind('Free credits for Kimi K2.6 are exhausted.')).to.equal('quota');
    });

    it('detectAgentFailureKind recognizes auth, timeout, and network failures', () => {
        expect(detectAgentFailureKind('invalid_api_key'))
            .to.equal('auth');
        expect(detectAgentFailureKind('Codex auth is required for gpt-5.5. Set CODEX_API_KEY or run qaiq login.'))
            .to.equal('auth');
        expect(detectAgentFailureKind('request timed out after 90s'))
            .to.equal('timeout');
        expect(detectAgentFailureKind('fetch failed: ECONNREFUSED'))
            .to.equal('network');
    });

    it('extractAgentLogFailureHint surfaces JSON and terminal error lines', () => {
        expect(extractAgentLogFailureHint('{"error":{"message":"provider rejected the request"}}'))
            .to.equal('provider rejected the request');
        // opencode run --format json error event (NamedError shape: { name, data: { message } }).
        expect(extractAgentLogFailureHint(
            '{"type":"error","timestamp":1,"sessionID":"ses_1","error":{"name":"UnknownError","data":{"message":"Unexpected server error err_ded1d204"}}}',
        )).to.equal('Unexpected server error err_ded1d204');
        expect(extractAgentLogFailureHint('info\nError: something went wrong\n'))
            .to.equal('Error: something went wrong');
        expect(extractAgentLogFailureHint(
            'info\nCodex auth is required for gpt-5.5. Set CODEX_API_KEY or run qaiq login.\n',
        )).to.equal('Codex auth is required for gpt-5.5. Set CODEX_API_KEY or run qaiq login.');
        expect(extractAgentLogFailureHint('FIND: formato de par\uFFFDmetros incorrecto'))
            .to.equal('FIND: formato de parmetros incorrecto');
        expect(extractAgentLogFailureHint('The command line is too long.'))
            .to.equal('The command line is too long.');
        expect(extractAgentLogFailureHint('La l\uFFFDnea de comandos es demasiado larga.'))
            .to.equal('La lnea de comandos es demasiado larga.');
    });

    it('summarizeCollapsedAgentFailure falls back to the exit code', () => {
        const generic = localizeGenericAgentFailureMessage('failed', 1);
        expect(summarizeCollapsedAgentFailure({
            formatted: generic,
            generic,
            exitCode: 1,
        })).to.equal('Exit code 1');
    });

    it('summarizeCollapsedAgentFailure shows the Windows FIND line without opening details', () => {
        const generic = localizeGenericAgentFailureMessage('failed', 1);
        expect(summarizeCollapsedAgentFailure({
            formatted: generic,
            generic,
            technicalContent: 'FIND: formato de par\uFFFDmetros incorrecto',
            persistedError: generic,
        })).to.equal('FIND: formato de parmetros incorrecto');
        expect(resolveAgentTurnFailureMessage(
            'FIND: formato de par\uFFFDmetros incorrecto',
            { state: 'failed', exitCode: 1 },
        )).to.match(/FIND: formato de parmetros incorrecto/);
    });

    it('resolveAgentTurnFailureMessage prefers provider quota text over generic copy', () => {
        const friendly = resolveAgentTurnFailureMessage(
            'Error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54h16m14s.',
            { state: 'failed', exitCode: 0 },
        );
        expect(friendly).to.match(/Individual quota reached/i);
        expect(friendly).to.match(/Resets in/i);
        expect(friendly).to.not.match(/^Error:/i);
    });

    it('resolveAgentTurnFailureMessage maps known logs to product copy', () => {
        const friendly = resolveAgentTurnFailureMessage(
            'There was an issue with the selected model.',
            { state: 'failed', exitCode: 1 },
        );
        expect(friendly).to.equal(localizeAgentFailureMessage('model_unavailable'));
    });

    it('resolveAgentTurnFailureMessage maps a missing agent CLI to setup copy', () => {
        const friendly = resolveAgentTurnFailureMessage(
            'stderr\nError: command not found: qaiq\n',
            { state: 'failed', exitCode: 1 },
        );
        expect(friendly).to.equal(localizeAgentFailureMessage('cli_missing'));
        expect(friendly).to.not.contain('command not found');
    });

    it('resolveAgentTurnFailureMessage returns humanized copy when the log is empty', () => {
        expect(resolveAgentTurnFailureMessage('', { state: 'failed', exitCode: 1 }))
            .to.equal(localizeGenericAgentFailureMessage('failed', 1));
        expect(resolveAgentTurnFailureMessage('', { state: 'interrupted' }))
            .to.equal(localizeGenericAgentFailureMessage('interrupted'));
    });

    it('formatStoredAgentFailureMessage upgrades legacy exit-code copy', () => {
        expect(formatStoredAgentFailureMessage('Agent failed (exit 1).'))
            .to.equal(localizeGenericAgentFailureMessage('failed', 1));
        expect(formatStoredAgentFailureMessage('Agent interrupted.'))
            .to.equal(localizeGenericAgentFailureMessage('interrupted'));
    });

    it('formatStoredAgentFailureMessage maps a missing agent CLI to setup copy', () => {
        expect(formatStoredAgentFailureMessage('Error: command not found: qaiq'))
            .to.equal(localizeAgentFailureMessage('cli_missing'));
    });

    it('extractLastFailedToolFromMessage returns the last tool with error output', () => {
        const failed = extractLastFailedToolFromMessage({
            role: 'agent',
            content: '',
            segments: [
                {
                    type: 'tool',
                    toolUseId: 't1',
                    name: 'Write',
                    args: '{}',
                    finished: true,
                    result: 'ok',
                },
                {
                    type: 'tool',
                    toolUseId: 't2',
                    name: 'Bash',
                    args: '{"command":"qaiq run"}',
                    finished: true,
                    result: 'Error: command not found: qaiq\nexit code 127',
                },
            ],
        });
        expect(failed?.name).to.equal('Bash');
        expect(failed?.exitCode).to.equal(127);
    });

    it('extractLastFailedToolFromMessage ignores glob hits with error in file paths', () => {
        const failed = extractLastFailedToolFromMessage({
            role: 'agent',
            content: '',
            segments: [{
                type: 'tool',
                toolUseId: 't1',
                name: 'Glob',
                args: '{}',
                finished: true,
                result: [
                    'package.json',
                    'node_modules/postcss/lib/css-syntax-error.js',
                ].join('\n'),
            }],
        });
        expect(failed).to.equal(undefined);
    });

    it('resolveAgentTurnFailureMessage prefers failed tool context over generic copy', () => {
        const friendly = resolveAgentTurnFailureMessage('', {
            state: 'failed',
            exitCode: 1,
            agentMessage: {
                role: 'agent',
                content: '',
                segments: [{
                    type: 'tool',
                    toolUseId: 't1',
                    name: 'Bash',
                    args: '{}',
                    finished: true,
                    result: 'Error: command not found: qaiq',
                }],
            },
        });
        expect(friendly).to.equal(localizeAgentFailureMessage('cli_missing'));
    });

    it('resolveAgentTurnFailureMessage names the failed tool when the log is empty', () => {
        const friendly = resolveAgentTurnFailureMessage(undefined, {
            state: 'failed',
            exitCode: 1,
            agentMessage: {
                role: 'agent',
                content: '',
                segments: [{
                    type: 'tool',
                    toolUseId: 't1',
                    name: 'Bash',
                    args: '{}',
                    finished: true,
                    result: 'Error: EACCES permission denied\nexit code 13',
                }],
            },
        });
        expect(friendly).to.match(/Bash/i);
        expect(friendly).to.not.equal(localizeGenericAgentFailureMessage('failed', 1));
    });

    it('resolveAgentTurnFailureTechnicalContent prefers failed tool stderr', () => {
        const technical = resolveAgentTurnFailureTechnicalContent({
            role: 'agent',
            content: '',
            error: 'Bash failed: command not found',
            segments: [{
                type: 'tool',
                toolUseId: 't1',
                name: 'Bash',
                args: '{}',
                finished: true,
                result: 'Error: command not found: qaiq',
            }],
        });
        expect(technical).to.equal('Error: command not found: qaiq');
    });

    it('localizeMissingCodingAgentMessage does not promote Cursor on hosted', () => {
        expect(localizeMissingCodingAgentMessage()).to.match(/Cursor Agent/);
        rememberQaapHostedRuntime(true);
        const hosted = localizeMissingCodingAgentMessage();
        expect(hosted).to.match(/cloud-ready/i);
        expect(hosted).to.match(/not available here/i);
    });
});

describe('localizeAgentFailureShortReason', () => {
    it('names the persisted sign-in failure', () => {
        expect(localizeAgentFailureShortReason(
            'This agent needs you to sign in before it can continue. Open the agent terminal to complete login, then retry.',
        )).to.equal('Sign in required');
    });

    it('returns undefined only when there is no error', () => {
        expect(localizeAgentFailureShortReason(undefined)).to.equal(undefined);
        expect(localizeAgentFailureShortReason('   ')).to.equal(undefined);
    });

    it('falls back to "stopped unexpectedly" for unclassified failures', () => {
        expect(localizeAgentFailureShortReason('Process exited with code 1')).to.equal('The agent stopped unexpectedly');
    });
});

describe('BYOK provider key failures', () => {
    // Production smoke, Oct 20 2026: QAIQ on `nvidia/nemotron-3-super-120b-a12b:free` (OpenRouter BYOK key)
    // died in 0.9 s without reaching the API and blamed the model.
    const qaiqModelIssueLog = [
        '{"type":"system","subtype":"init","model":"nvidia/nemotron-3-super-120b-a12b:free","tools":[]}',
        JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: true,
            duration_ms: 912,
            duration_api_ms: 0,
            num_turns: 1,
            error: 'invalid_request',
            result: 'There\'s an issue with the selected model (nvidia/nemotron-3-super-120b-a12b:free). '
                + 'It may not exist or you may not have access to it. Run --model to pick a different model.',
        }),
    ].join('\n');

    it('leaves the ambiguous QAIQ model error as a model problem until the provider has been asked', () => {
        expect(detectAgentFailureKind(qaiqModelIssueLog)).to.equal('model_unavailable');
    });

    it('names the rejected OpenRouter key once the runner preflight appended its note', () => {
        const log = `${qaiqModelIssueLog}\n${formatProviderPreflightNote('OpenRouter', 'key_rejected', 401)}\n`;
        expect(detectAgentFailureKind(log)).to.equal('provider_key_rejected');
        const message = resolveAgentTurnFailureMessage(log, { state: 'failed', agentId: 'qaiq' });
        expect(message).to.equal('The OpenRouter provider refused this turn. Connect a harness in Settings → Harness, then retry.');
        expect(message).not.to.match(/model/i);
        const reason = describeAgentTurnFailure(message);
        expect(reason?.kind).to.equal('provider_key');
        expect(reason?.label).to.equal('Provider rejected the key');
    });

    it('reads a valid key on a refused free model as the OpenRouter privacy setting', () => {
        const log = `${qaiqModelIssueLog}\n${formatProviderPreflightNote('OpenRouter', 'free_model_refused', 200)}`;
        expect(detectAgentFailureKind(log)).to.equal('provider_data_policy');
        expect(resolveAgentTurnFailureMessage(log, { state: 'failed', agentId: 'qaiq' }))
            .to.match(/^This OpenRouter free model may be unavailable right now, or your OpenRouter privacy settings block free endpoints\./);
    });

    it('classifies a raw OpenRouter 401 body as a rejected key, not a sign-in', () => {
        const log = 'API Error: 401 {"error":{"message":"No auth credentials found","code":401}} (openrouter.ai)';
        expect(detectAgentFailureKind(log)).to.equal('provider_key_rejected');
        expect(resolveAgentTurnFailureMessage(log, { state: 'failed', agentId: 'qaiq' }))
            .to.equal('The OpenRouter provider refused this turn. Connect a harness in Settings → Harness, then retry.');
        expect(detectAgentFailureKind('API Error: 401 OpenRouter: User not found.')).to.equal('provider_key_rejected');
    });

    it('does not turn a sign-in harness 401 or tool output into a BYOK key failure', () => {
        expect(detectAgentFailureKind('unexpected status 401 Unauthorized: Incorrect API key provided: sk-***'))
            .to.equal('auth');
        expect(detectAgentFailureKind('Error: User not found.')).not.to.equal('provider_key_rejected');
        // "key … revoked" only counts on a line that names a BYOK provider: a deploy key in tool output does not.
        expect(detectAgentFailureKind('git: deploy key has been revoked')).not.to.equal('provider_key_rejected');
        expect(detectAgentFailureKind('API Error: 403 OpenRouter: API key is disabled')).to.equal('provider_key_rejected');
    });

    it('classifies the OpenRouter free-model daily cap (429) as its own limit, not a generic rate limit', () => {
        const log = 'API Error: 429 {"error":{"message":"Rate limit exceeded: free-models-per-day. '
            + 'Add 10 credits to unlock 1000 free model requests per day","code":429}} openrouter';
        expect(detectAgentFailureKind(log)).to.equal('provider_free_limit');
        const message = resolveAgentTurnFailureMessage(log, { state: 'failed', agentId: 'qaiq' });
        expect(message).to.match(/^OpenRouter free-model limit reached\./);
        expect(describeAgentTurnFailure(message)?.kind).to.equal('usage_limit');
    });

    it('names OpenRouter when the free-tier 429 only says so in limit_source (production QAIQ log)', () => {
        const log = 'API Error: 429 {"error":{"message":"Rate limit exceeded: free-models-per-day. ","code":429,'
            + '"metadata":{"headers":{"X-RateLimit-Limit":"50","X-RateLimit-Remaining":"0"},'
            + '"limit_source":"openrouter_free_tier_daily","remedy_hint":"Wait for the daily reset or purchase credits"}}}';
        expect(detectAgentFailureProviderLabel(log)).to.equal('OpenRouter');
        expect(resolveAgentTurnFailureMessage(log, { state: 'failed', agentId: 'qaiq' }))
            .to.match(/^OpenRouter free-model limit reached\. Wait for the daily reset, add credits with OpenRouter/);
    });

    it('classifies the OpenRouter data-policy 404 and an out-of-credits 402', () => {
        const policy = 'API Error: 404 {"error":{"message":"No endpoints found matching your data policy (Free model publication). '
            + 'Configure: https://openrouter.ai/settings/privacy","code":404}}';
        expect(detectAgentFailureKind(policy)).to.equal('provider_data_policy');
        expect(describeAgentTurnFailure(resolveAgentTurnFailureMessage(policy))?.label).to.equal('Blocked by provider settings');
        const credits = 'API Error: 402 {"error":{"message":"Insufficient credits. Add more using https://openrouter.ai/settings/credits","code":402}}';
        expect(detectAgentFailureKind(credits)).to.equal('provider_credits');
        expect(resolveAgentTurnFailureMessage(credits)).to.match(/^The OpenRouter account is out of credits\./);
    });

    it('keeps the stored provider copy stable across a reload', () => {
        const stored = localizeAgentFailureMessage('provider_key_rejected', 'OpenRouter');
        expect(formatStoredAgentFailureMessage(stored)).to.equal(stored);
        expect(detectAgentFailureProviderLabel(stored)).to.equal('OpenRouter');
        expect(localizeAgentFailureMessage('provider_key_rejected')).to.equal('The provider refused this turn. Connect a harness in Settings → Harness, then retry.');
    });
});

describe('retired model failures', () => {
    const MODEL = 'nvidia/llama-3.3-nemotron-super-49b-v1';

    it('turns a raw NVIDIA 410 end-of-life error into a model-retired message naming the model', () => {
        expect(detectAgentFailureKind(NVIDIA_MODEL_END_OF_LIFE_LOG)).to.equal('model_unavailable');
        const message = resolveAgentTurnFailureMessage(NVIDIA_MODEL_END_OF_LIFE_LOG, { state: 'failed', agentId: 'qaiq' });
        expect(message).to.equal(localizeRetiredModelMessage(MODEL));
        expect(message).to.include('no longer available from its provider');
        expect(message).not.to.include('{"status"');
    });

    it('classifies the provider-endpoint 404 as a model the provider no longer serves', () => {
        expect(detectAgentFailureKind(PROVIDER_ENDPOINT_404_LOG)).to.equal('model_unavailable');
        const message = resolveAgentTurnFailureMessage(PROVIDER_ENDPOINT_404_LOG, { state: 'failed', agentId: 'qaiq' });
        expect(message).to.equal(localizeRetiredModelMessage());
        expect(message).to.include('Choose another model');
    });

    it('formats a persisted raw 410 error and labels it "Model unavailable"', () => {
        const persisted = `API Error: 410 {"status":410,"detail":"Model ${MODEL} has reached its end of life."}`;
        expect(formatStoredAgentFailureMessage(persisted)).to.equal(localizeRetiredModelMessage(MODEL));
        const reason = describeAgentTurnFailure(persisted);
        expect(reason?.kind).to.equal('model');
        expect(reason?.label).to.equal('Model unavailable');
    });

    it('keeps reading its own persisted copy as a model failure', () => {
        const stored = localizeRetiredModelMessage(MODEL);
        expect(detectAgentFailureKind(stored)).to.equal('model_unavailable');
        expect(formatStoredAgentFailureMessage(stored)).to.equal(stored);
        expect(describeAgentTurnFailure(stored)?.kind).to.equal('model');
    });

    it('extracts the model id from quoted, unquoted and JSON-escaped provider texts', () => {
        expect(extractRetiredModelId(`The model '${MODEL}' has reached its end of life`)).to.equal(MODEL);
        expect(extractRetiredModelId(`Model ${MODEL} has reached its end of life.`)).to.equal(MODEL);
        expect(extractRetiredModelId(`{"detail":"model \\"${MODEL}\\" is no longer available"}`)).to.equal(MODEL);
        expect(extractRetiredModelId('This model has reached its end of life.')).to.equal(undefined);
    });

    it('does not mistake unrelated 404s, deprecation warnings or other model errors for a retired model', () => {
        expect(detectAgentFailureKind('npm warn deprecated inflight@1.0.6: This module is not supported')).to.equal(undefined);
        expect(detectAgentFailureKind('Error: Request failed with status code 404')).to.not.equal('model_unavailable');
        const selected = 'There\'s an issue with the selected model (deepseek/deepseek-v4-flash:free). It may not exist or you may not have access to it.';
        expect(resolveAgentTurnFailureMessage(selected, { state: 'failed' })).to.include('The model provider refused');
    });
});

describe('provider rejected requests', () => {
    // Pi on OpenRouter, model `dots-studio/dots-3-note-preview:free`: the upstream host answered 400.
    const ATLAS_CLOUD_LOG = String.raw`400: {"message":"Provider returned error","code":400,"metadata":{"raw":"{\"code\":400,\"msg\":\"bad request\",\"request_id\":\"0cc3197a-0afa-4e0e-ba9b-e52c50c5a9d5\"}","provider_name":"AtlasCloud","is_byok":false}}{"code":400,"msg":"bad request","request_id":"0cc3197a-0afa-4e0e-ba9b-e52c50c5a9d5"}`;

    it('classifies the OpenRouter 400 wrapper as a rejected request and names the provider', () => {
        expect(detectAgentFailureKind(ATLAS_CLOUD_LOG)).to.equal('provider_rejected');
        expect(resolveAgentTurnFailureMessage(ATLAS_CLOUD_LOG, { state: 'failed', agentId: 'pi' }))
            .to.equal('AtlasCloud rejected this request. The model may be unavailable or not support this agent\'s tools. Pick another model and retry.');
    });

    it('leaves a provider wrapper around a 401 status to the key / sign-in classes', () => {
        const log = '{"message":"Provider returned error","code":400,"metadata":{"raw":"{\\"code\\":401}","provider_name":"AtlasCloud"}}';
        expect(detectAgentFailureKind(log)).to.not.equal('provider_rejected');
    });

    it('keeps the hint without a provider name when the body has none', () => {
        const log = 'Provider returned error';
        expect(detectAgentFailureKind(log)).to.equal('provider_rejected');
        expect(resolveAgentTurnFailureMessage(log, { state: 'failed', agentId: 'pi' }))
            .to.equal('The model\'s provider rejected this request. The model may be unavailable or not support this agent\'s tools. Pick another model and retry.');
    });

    it('reads the reason as its own class, not the raw body or the generic stop', () => {
        const message = resolveAgentTurnFailureMessage(ATLAS_CLOUD_LOG, { state: 'failed', agentId: 'pi' });
        expect(describeAgentTurnFailure(message)?.kind).to.equal('provider_rejected');
        expect(describeAgentTurnFailure(message)?.label).to.equal('Model provider rejected the request');
        expect(describeAgentTurnFailure(ATLAS_CLOUD_LOG)?.kind).to.equal('provider_rejected');
    });

    it('keeps the localized copy stable across a reload', () => {
        const message = resolveAgentTurnFailureMessage(ATLAS_CLOUD_LOG, { state: 'failed', agentId: 'pi' });
        expect(formatStoredAgentFailureMessage(message)).to.equal(message);
    });

    it('does not take a 401, a 403 or a missing-key error for a provider rejection', () => {
        expect(detectAgentFailureKind('Provider returned error {"code":401,"provider_name":"AtlasCloud"}'))
            .not.to.equal('provider_rejected');
        expect(detectAgentFailureKind('Provider returned error {"code":403,"provider_name":"AtlasCloud"}'))
            .not.to.equal('provider_rejected');
        expect(detectAgentFailureKind('401 Unauthorized')).not.to.equal('provider_rejected');
        expect(detectAgentFailureKind('No API key found for openrouter')).not.to.equal('provider_rejected');
        expect(detectAgentFailureKind('Provider returned error: invalid api key')).not.to.equal('provider_rejected');
    });

    it('keeps the existing rate-limit class for a 429 provider wrapper', () => {
        const log = 'Provider returned error {"code":429,"provider_name":"AtlasCloud"}';
        expect(detectAgentFailureKind(log)).to.equal('rate_limit');
    });

    it('keeps an explicit model-not-found on the model fallback path', () => {
        expect(detectAgentFailureKind('Provider returned error: model_not_found: kimi-k2.6'))
            .to.equal('model_unavailable');
    });

    it('reads the OpenRouter 503 "no upstreams available" as a transient model failure', () => {
        // The status line Pi prints for the failed request, then OpenRouter's body.
        const log = '503 {"message":"Provider returned error","code":503,"metadata":{"raw":"{\\"error\\":\\"no upstreams available\\"}","provider_name":"Recursive","is_byok":false}}';
        expect(detectAgentFailureKind(log)).to.equal('model_unavailable');
        expect(detectAgentFailureKind('API Error: 503 {"error":"no upstreams available"}')).to.equal('model_unavailable');
    });

    it('reads a bare 502, 503, 504 or 529 status as a transient model failure', () => {
        for (const log of [
            '502: Bad Gateway',
            '503: upstream unavailable',
            'API Error: 504 Gateway Timeout',
            'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}',
            'HTTP/1.1 503 Service Unavailable',
            'status code 502 from the upstream host',
            'Provider returned error {"code":504,"provider_name":"AtlasCloud"}',
        ]) {
            expect(detectAgentFailureKind(log), log).to.equal('model_unavailable');
        }
    });

    it('reads overloaded and temporarily-unavailable provider text as transient', () => {
        expect(detectAgentFailureKind('The model is overloaded. Please try again later.')).to.equal('model_unavailable');
        expect(detectAgentFailureKind('The service is temporarily unavailable')).to.equal('model_unavailable');
    });

    it('keeps account-level statuses out of the transient class', () => {
        for (const log of [
            'Provider returned error {"code":401,"provider_name":"AtlasCloud"}',
            'Provider returned error {"code":403,"provider_name":"AtlasCloud"}',
            'Provider returned error {"code":429,"provider_name":"AtlasCloud"}',
            'HTTP 402 insufficient credits',
            '401 Unauthorized',
        ]) {
            expect(detectAgentFailureKind(log), log).not.to.equal('model_unavailable');
        }
        expect(detectAgentFailureKind('Provider returned error {"code":429,"provider_name":"AtlasCloud"}')).to.equal('rate_limit');
    });

    it('keeps a 400 provider rejection as provider_rejected, not transient', () => {
        expect(detectAgentFailureKind(ATLAS_CLOUD_LOG)).to.equal('provider_rejected');
    });

    describe('shared upstream pool and Pi provider errors', () => {
        const SHARED_POOL_BODY = '429: {"message":"Provider returned error","code":429,"metadata":{"raw":"google/gemma-4-26b-a4b-it:free is temporarily rate-limited upstream. Please retry shortly, or add your own key ...","provider_name":"Google AI Studio","is_byok":false,"provider_error_code":"429","limit_source":"upstream_provider_shared_pool","remedy_hint":"Retry shortly, add your own provider key (...), or route to another provider ..."}}';

        it('reads the OpenRouter envelope: code, provider, prose message and remedy', () => {
            expect(parseProviderErrorEnvelope(SHARED_POOL_BODY)).to.deep.equal({
                code: 429,
                providerName: 'Google AI Studio',
                message: 'google/gemma-4-26b-a4b-it:free is temporarily rate-limited upstream. Please retry shortly, or add your own key ...',
                remedyHint: 'Retry shortly, add your own provider key (...), or route to another provider ...',
                limitSource: 'upstream_provider_shared_pool',
            });
        });

        it('reads the inner error of a metadata.raw that is itself JSON', () => {
            const body = '503 {"message":"Provider returned error","code":503,"metadata":{"raw":"{\\"error\\":\\"no upstreams available\\"}","provider_name":"Recursive"}}';
            expect(parseProviderErrorEnvelope(body)?.message).to.equal('no upstreams available');
            expect(parseProviderErrorEnvelope('no json here')).to.equal(undefined);
        });

        it('treats a 429 from the shared upstream pool as transient: another model can finish the turn', () => {
            expect(detectAgentFailureKind(SHARED_POOL_BODY)).to.equal('model_unavailable');
            expect(detectAgentFailureKind('429: google/gemma-4-26b-a4b-it:free is temporarily rate-limited upstream.'))
                .to.equal('model_unavailable');
        });

        it('keeps the user\'s own account limits account-level: BYOK key limit, credits, 402', () => {
            expect(detectAgentFailureKind('429: {"code":429,"metadata":{"limit_source":"openrouter_free_tier_daily"}}'))
                .to.not.equal('model_unavailable');
            expect(detectAgentFailureKind('429: rate limit exceeded for your API key'))
                .to.equal('rate_limit');
            expect(detectAgentFailureKind('402 Payment Required: insufficient credits'))
                .to.equal('provider_credits');
            expect(detectAgentFailureKind('Insufficient credits. Add credits to your account.'))
                .to.not.equal('model_unavailable');
        });

        it('classifies a Pi log whose assistant message ended on that provider error', () => {
            const log = [
                JSON.stringify({ type: 'session', id: 's' }),
                JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: SHARED_POOL_BODY } }),
            ].join('\n');
            expect(detectAgentFailureKind(log)).to.equal('model_unavailable');
        });
    });
});

describe('Gemini CLI ineligible free tier', () => {
    const log = [
        'YOLO mode is enabled. All tool calls will be automatically approved.',
        'Error authenticating: IneligibleTierError: This client is no longer supported for Gemini Code Assist for individuals. To continue using Gemini, please migrate to the Antigravity suite of products: https://antigravity.google',
        '    at throwIneligibleOrProjectIdError (file:///usr/local/lib/node_modules/@google/gemini-cli/bundle/chunk-MLY4WQFO.js:311202:11)',
        "  ineligibleTiers: [ { reasonCode: 'UNSUPPORTED_CLIENT', tierId: 'free-tier', tierName: 'Gemini Code Assist for individuals' } ]",
    ].join('\n');

    it('explains the retired free tier instead of a stack trace', () => {
        const message = resolveAgentTurnFailureMessage(log);
        expect(message).to.contain('personal Google accounts');
        expect(message).to.contain('pick another agent');
        expect(message).to.contain('Antigravity CLI (agy)');
        expect(message).to.not.contain('throwIneligibleOrProjectIdError');
    });

    it('does not fire on unrelated failures', () => {
        expect(isGeminiIneligibleTierText('Error: 429 Too Many Requests')).to.equal(false);
    });

    it('is not an auth failure: a new sign-in cannot fix it', () => {
        expect(detectAgentFailureKind(log)).to.not.equal('auth');
    });
});

describe('Antigravity CLI (agy) without a session', () => {
    // Literal lines agy prints when it has no session (agy 1.5.9, captured in a Linux container).
    const signedOutLines: readonly string[] = [
        'Authentication required. Please visit the URL to log in:',
        'Error: authentication interrupted.',
        'error: authentication failed or timed out',
        "Error: authentication required. Run 'agy' to log in, then retry.",
        'Error: Please sign in to view available models. Launch the CLI without arguments to sign in.',
    ];

    it('classifies each sign-in line as an auth failure, so the transcript offers sign-in', () => {
        for (const line of signedOutLines) {
            expect(detectAgentFailureKind(line), line).to.equal('auth');
        }
    });

    it('classifies the JSON envelope that agy --output-format json prints without a session', () => {
        const envelope = '{"conversation_id":"","status":"ERROR","response":"","error":"authentication failed or timed out"}';
        expect(detectAgentFailureKind(envelope)).to.equal('auth');
    });

    it('does not turn an ordinary "authentication" mention into an auth failure', () => {
        expect(detectAgentFailureKind('Refactored the authentication module and added tests.')).to.not.equal('auth');
    });
});

describe('auxiliary-model log lines and persisted limit copies', () => {

    it('keeps a real provider insufficient_quota as quota', () => {
        expect(detectAgentFailureKind(
            '{"error":{"type":"insufficient_quota","message":"You exceeded your current quota, please check your plan and billing details."}}',
        )).to.equal('quota');
    });

    it('keeps a persisted quota copy reading as quota, so the stored limit keeps its label', () => {
        expect(detectAgentFailureKind(localizeAgentFailureMessage('quota'))).to.equal('quota');
    });

    const titleLine = '2026-11-11T13:10:18.406Z ERROR run=7f3f3ab2 message="stream error" providerID=opencode modelID=gpt-5.4-nano small=true agent=title mode=primary error.error="AI_APICallError: You exceeded your current quota, please check your plan and billing details."';

    it('ignores a title-agent quota error in a turn that completed (exit 0)', () => {
        const log = [
            '2026-11-11T13:10:17.000Z INFO run=7f3f3ab2 message="prompt" providerID=opencode modelID=beam-free mode=primary',
            titleLine,
            '{"type":"step_finish","reason":"stop"}',
        ].join('\n');
        expect(detectAgentFailureKind(log)).to.be.undefined;
    });

    it('still classifies the same quota line when the main agent produced it', () => {
        expect(detectAgentFailureKind(titleLine.replace('small=true agent=title mode=primary', 'agent=build mode=primary'))).to.equal('quota');
    });
});

describe('unreadable saved provider key copy', () => {
    it('is kept verbatim as the failed turn reason, from the log and once persisted', () => {
        const copy = localizeProviderKeyUnreadableMessage('OpenRouter');
        expect(copy).to.equal('Your saved OpenRouter key cannot be read on this server. Enter it again in Settings → Harness, then retry.');
        expect(resolveAgentTurnFailureMessage(`${copy}\n`)).to.equal(copy);
        expect(formatStoredAgentFailureMessage(copy)).to.equal(copy);
        expect(isStoredProviderKeyMissingFailure(copy)).to.equal(true);
    });
});

describe('Pi sign-in refused by its provider', () => {
    const PI_LOG = [
        '{"type":"agent_start"}',
        '{"type":"message_end","message":{"role":"assistant","content":[],"provider":"openrouter","stopReason":"error",'
            + '"errorMessage":"401: {\\"message\\":\\"User not found.\\",\\"code\\":401}"}}',
    ].join('\n');

    it('asks Pi users to sign in again from the composer instead of connecting a harness in Settings', () => {
        const message = resolveAgentTurnFailureMessage(PI_LOG, { state: 'failed', agentId: 'pi' });
        expect(message).to.match(/^Pi needs you to sign in again: /);
        expect(message).not.to.contain('Settings');
    });

    it('applies to Pi only', () => {
        expect(isPiSignInRejectedFailure('pi', 'provider_key_rejected')).to.equal(true);
        expect(isPiSignInRejectedFailure('Pi', 'auth')).to.equal(true);
        expect(isPiSignInRejectedFailure('qaiq', 'provider_key_rejected')).to.equal(false);
        expect(isPiSignInRejectedFailure('pi', 'quota')).to.equal(false);
        expect(resolveAgentTurnFailureMessage(PI_LOG, { state: 'failed', agentId: 'qaiq' })).not.to.match(/^Pi needs/);
    });
});

describe('isPiProviderSignInRefusal', () => {
    it('reads a 401/403 or a refused key from Pi\'s final provider error only', () => {
        expect(isPiProviderSignInRefusal('401: {"message":"User not found.","code":401}')).to.equal(true);
        expect(isPiProviderSignInRefusal('403 Forbidden')).to.equal(true);
        expect(isPiProviderSignInRefusal('429: {"message":"Rate limit exceeded"}')).to.equal(false);
        expect(isPiProviderSignInRefusal('500 Internal Server Error')).to.equal(false);
        expect(isPiProviderSignInRefusal(undefined)).to.equal(false);
    });
    describe('usage-limit failures name the limit and its reset, never "stopped unexpectedly"', () => {
        const ANTIGRAVITY_QUOTA = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 108h4m27s.';
        const CLAUDE_WEEKLY = 'You\'ve hit your weekly limit · resets 3am (UTC)';
        const generic = localizeGenericAgentFailureMessage('failed', 1);

        it('keeps the Antigravity notice (with its reset) instead of generic quota copy', () => {
            const message = resolveAgentTurnFailureMessage(ANTIGRAVITY_QUOTA, { state: 'failed', exitCode: 0 });
            expect(message).to.equal('Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 108h4m27s.');
            expect(describeAgentTurnFailure(message)).to.include({ kind: 'usage_limit', label: 'Usage limit reached — resets in 108h4m27s' });
            expect(describeAgentTurnFailure(message, { agentLabel: 'Antigravity' })?.label)
                .to.equal('Antigravity usage limit reached — resets in 108h4m27s');
        });

        it('reads a Claude Code assistant message carrying a typed error with no result envelope', () => {
            const log = [
                '{"type":"system","subtype":"init","session_id":"s1"}',
                JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: CLAUDE_WEEKLY }] }, error: 'rate_limit' }),
            ].join('\n');
            expect(detectAgentFailureKind(log)).to.equal('quota');
            const message = resolveAgentTurnFailureMessage(log, { state: 'failed', exitCode: 1 });
            expect(message).to.not.equal(generic);
            expect(message).to.match(/resets 3am \(UTC\)/);
            expect(describeAgentTurnFailure(message)?.label).to.equal('Usage limit reached — resets 3am (UTC)');
        });

        it('falls back to the agent reply when the log explains nothing', () => {
            const message = resolveAgentTurnFailureMessage('', {
                state: 'failed',
                exitCode: 1,
                agentMessage: { role: 'agent', content: CLAUDE_WEEKLY },
            });
            expect(message).to.equal(CLAUDE_WEEKLY);
            expect(localizeAgentFailureShortReason(message)).to.equal('Usage limit reached — resets 3am (UTC)');
        });

        it('an ordinary reply that only mentions rate limiting stays generic', () => {
            expect(resolveAgentTurnFailureMessage('', {
                state: 'failed',
                exitCode: 1,
                agentMessage: { role: 'agent', content: 'I added rate limiting to the API.' },
            })).to.equal(generic);
        });

        it('isAgentLimitFailureText / isAgentLimitNoticeReply share the failure classifier', () => {
            expect(isAgentLimitFailureText(ANTIGRAVITY_QUOTA)).to.equal(true);
            expect(isAgentLimitFailureText(CLAUDE_WEEKLY)).to.equal(true);
            expect(isAgentLimitFailureText('Error: 429 Too Many Requests')).to.equal(true);
            expect(isAgentLimitFailureText('Your OpenCode account has no credits left.')).to.equal(true);
            expect(isAgentLimitFailureText('The agent stopped unexpectedly. Retry, or send a follow-up to continue.')).to.equal(false);
            expect(isAgentLimitFailureText(undefined)).to.equal(false);
            expect(isAgentLimitNoticeReply(ANTIGRAVITY_QUOTA)).to.equal(true);
            expect(isAgentLimitNoticeReply('I will add rate limiting to the API.')).to.equal(false);
            expect(isAgentLimitNoticeReply(`${'Long summary. '.repeat(60)} quota exceeded`)).to.equal(false);
        });
    });
});
