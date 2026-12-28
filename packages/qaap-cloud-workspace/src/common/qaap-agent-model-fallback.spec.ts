// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { detectAgentFailureKind } from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import { QAIQ_AGENT_ID } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import {
    agentModelKey,
    agentTurnOpencodeSuggestedModelIds,
    agentTurnHasRetryableEmptyOutput,
    agentTurnHasRetryableModelFailure,
    agentTurnHasRetryableQuotaFailure,
    agentTurnHasRetryableServerError,
    agentTurnHasRetryableToolSupportFailure,
    agentTurnQualifiesForModelFallback,
    buildAgentModelFallbackChain,
    isOpencodeServerErrorText,
    opencodeSuggestedModelIds,
    resolveAgentModelFallbackReason,
    resolveNextFallbackAgentModel,
} from './qaap-agent-model-fallback';

describe('qaap-agent-model-fallback', () => {
    it('names the reason a turn was re-run: unavailable model vs. any other failed turn', () => {
        const unavailable = { content: "There's an issue with the selected model (x). It may not exist or you may not have access to it." };
        expect(resolveAgentModelFallbackReason(unavailable)).to.equal('model-unavailable');
        expect(resolveAgentModelFallbackReason({ content: '' })).to.equal('turn-failed');
        expect(resolveAgentModelFallbackReason(undefined)).to.equal('turn-failed');
    });

    it('builds an OpenRouter chain with the current model first', () => {
        const current = {
            provider: 'openai' as const,
            vendor: 'openrouter',
            modelId: 'moonshotai/kimi-k2.6:free',
        };
        const chain = buildAgentModelFallbackChain('qaiq', current);
        expect(chain.map(agentModelKey)).to.deep.equal([
            'openrouter/moonshotai/kimi-k2.6:free',
            'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
            'openrouter/google/gemma-4-31b-it:free',
            'openrouter/poolside/laguna-s-2.1:free',
        ]);
    });

    it('falls back from the default across different upstream providers', () => {
        // Oct 21 2026 incident: the old default's only (Nvidia) endpoint died. The default's
        // chain must not stay with one upstream provider, or one outage kills every retry.
        const current = {
            provider: 'openai' as const,
            vendor: 'openrouter',
            modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free',
        };
        const chain = buildAgentModelFallbackChain('qaiq', current);
        expect(chain.map(agentModelKey)).to.deep.equal([
            'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
            'openrouter/google/gemma-4-31b-it:free',
            'openrouter/poolside/laguna-s-2.1:free',
            'openrouter/cohere/north-mini-code:free',
        ]);
        const orgs = new Set(chain.map(model => model.modelId.split('/')[0]));
        expect(orgs.size).to.equal(chain.length);
    });

    it('moves a stored pick of the dead old default onto live models', () => {
        const current = {
            provider: 'openai' as const,
            vendor: 'openrouter',
            modelId: 'nvidia/nemotron-3-super-120b-a12b:free',
        };
        const next = resolveNextFallbackAgentModel('qaiq', current, new Set(['openrouter/nvidia/nemotron-3-super-120b-a12b:free']));
        expect(agentModelKey(next)).to.equal('openrouter/nvidia/nemotron-3-ultra-550b-a55b:free');
    });

    it('skips models already tried', () => {
        const current = {
            provider: 'openai' as const,
            vendor: 'openrouter',
            modelId: 'moonshotai/kimi-k2.6:free',
        };
        const tried = new Set([
            'openrouter/moonshotai/kimi-k2.6:free',
            'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
        ]);
        const next = resolveNextFallbackAgentModel('qaiq', current, tried);
        expect(agentModelKey(next)).to.equal('openrouter/google/gemma-4-31b-it:free');
    });

    it('treats empty agent output as retryable', () => {
        expect(agentTurnHasRetryableEmptyOutput(undefined)).to.be.true;
        expect(agentTurnHasRetryableEmptyOutput({ content: '' })).to.be.true;
        expect(agentTurnHasRetryableEmptyOutput({
            segments: [{ type: 'thinking', content: 'hmm' }],
        })).to.be.true;
        expect(agentTurnHasRetryableEmptyOutput({
            segments: [{ type: 'text', content: 'done' }],
        })).to.be.false;
    });

    it('treats a turn that only printed its provider error as having no output', () => {
        const providerError = '\n\n**Error:** {"message":"Provider returned error","code":503}';
        expect(agentTurnHasRetryableEmptyOutput({
            segments: [{ type: 'text', content: providerError }],
        })).to.be.true;
        expect(agentTurnHasRetryableEmptyOutput({ content: providerError })).to.be.true;
        expect(agentTurnHasRetryableEmptyOutput({
            segments: [{ type: 'text', content: `Partial answer${providerError}` }],
        })).to.be.false;
        expect(agentTurnQualifiesForModelFallback('pi', { state: 'failed' }, {
            segments: [{ type: 'text', content: providerError }],
        })).to.be.true;
    });

    it('builds the Pi chain from the owner discovered models, without the failed one, capped at four', () => {
        const failed = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'recursive/flint-v1.0:free' };
        const discovered = ['recursive/flint-v1.0:free', 'deepseek/a:free', 'qwen/b:free', 'z-ai/c:free', 'mistral/d:free']
            .map(modelId => ({ provider: 'openai' as const, vendor: 'openrouter', modelId }));
        const chain = buildAgentModelFallbackChain('pi', failed, discovered);
        expect(chain.map(agentModelKey)).to.deep.equal([
            'openrouter/recursive/flint-v1.0:free',
            'openrouter/deepseek/a:free',
            'openrouter/qwen/b:free',
            'openrouter/z-ai/c:free',
        ]);
        // The caller records the failed model as tried, so the next pick is the first untried discovered one.
        expect(resolveNextFallbackAgentModel('pi', failed, new Set(['openrouter/recursive/flint-v1.0:free', 'openrouter/deepseek/a:free']), discovered)?.modelId)
            .to.equal('qwen/b:free');
    });

    it('prioritizes curated multi-provider OpenRouter free models ahead of raw alphabetical Pi discoveries', () => {
        const failed = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openrouter/cohere/north-mini-code:free' };
        const discovered = [
            'openrouter/cohere/north-mini-code:free',
            'openrouter/dots-studio/dots-3-note-preview:free',
            'openrouter/google/gemma-4-26b-a4b-it:free',
            'openrouter/google/gemma-4-31b-it:free',
            'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
            'openrouter/poolside/laguna-s-2.1:free',
        ].map(modelId => ({ provider: 'openai' as const, vendor: 'openrouter', modelId }));
        const chain = buildAgentModelFallbackChain('pi', failed, discovered);
        expect(chain.map(agentModelKey)).to.deep.equal([
            'openrouter/cohere/north-mini-code:free',
            'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
            'openrouter/google/gemma-4-31b-it:free',
            'openrouter/poolside/laguna-s-2.1:free',
        ]);
    });

    it('never falls back from a paid model, and never picks a paid fallback target', () => {
        const paid = { provider: 'openai' as const, vendor: 'openrouter', modelId: '~anthropic/claude-fable-latest' };
        const discovered = [
            { provider: 'openai' as const, vendor: 'openrouter', modelId: '~anthropic/claude-sonnet-latest' },
            { provider: 'openai' as const, vendor: 'openrouter', modelId: 'google/gemma-4-26b-a4b-it:free' },
        ];
        expect(buildAgentModelFallbackChain('pi', paid, discovered).map(agentModelKey)).to.deep.equal([agentModelKey(paid)]);
        expect(resolveNextFallbackAgentModel('pi', paid, new Set([agentModelKey(paid)!]), discovered)).to.equal(undefined);
        expect(buildAgentModelFallbackChain('pi', paid).map(agentModelKey)).to.deep.equal([agentModelKey(paid)]);
    });

    it('a free model falls back to free discovered models only, never to a paid one', () => {
        const free = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'google/gemma-4-26b-a4b-it:free' };
        const discovered = [
            { provider: 'openai' as const, vendor: 'openrouter', modelId: '~anthropic/claude-fable-latest' },
            { provider: 'openai' as const, vendor: 'openrouter', modelId: 'poolside/laguna-s-2.1:free' },
            { provider: 'openai' as const, vendor: 'openrouter', modelId: 'cohere/north-mini-code:free' },
        ];
        const chain = buildAgentModelFallbackChain('pi', free, discovered).map(agentModelKey);
        expect(chain).to.deep.equal([
            'openrouter/google/gemma-4-26b-a4b-it:free',
            'openrouter/poolside/laguna-s-2.1:free',
            'openrouter/cohere/north-mini-code:free',
        ]);
    });

    it('a free model with only paid candidates has no fallback', () => {
        const free = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'google/gemma-4-26b-a4b-it:free' };
        const paidOnly = [{ provider: 'openai' as const, vendor: 'openrouter', modelId: '~anthropic/claude-sonnet-latest' }];
        expect(buildAgentModelFallbackChain('pi', free, paidOnly).map(agentModelKey)).to.deep.equal([agentModelKey(free)]);
        expect(resolveNextFallbackAgentModel('pi', free, new Set([agentModelKey(free)!]), paidOnly)).to.equal(undefined);
    });

    it('retries explicit credit exhaustion even when the provider returned text', () => {
        expect(agentTurnHasRetryableQuotaFailure({
            content: 'Free credits for this model are exhausted.',
        })).to.be.true;
        expect(agentTurnHasRetryableQuotaFailure({
            segments: [{ type: 'text', content: 'Error: insufficient_quota' }],
        })).to.be.true;
    });

    it('does not switch models for ordinary implementation errors', () => {
        expect(agentTurnHasRetryableQuotaFailure({ content: 'TypeError: build failed' })).to.be.false;
        expect(agentTurnHasRetryableQuotaFailure(undefined)).to.be.false;
    });

    it('retries when the model emitted its tool call as plain text on a clean exit', () => {
        // tencent/hy3:free (no native function calling): exit 0, no tool segments, JSON-as-text.
        expect(agentTurnHasRetryableToolSupportFailure({
            segments: [
                { type: 'text', content: '{ "command": "ls -la", "description": "List all files in the current directory" }' },
            ],
        })).to.be.true;
        expect(agentTurnHasRetryableToolSupportFailure({
            content: '{"command": "npm test"}',
        })).to.be.true;
    });

    it('retries when the provider says the model has no tool-capable endpoint', () => {
        expect(agentTurnHasRetryableToolSupportFailure({
            segments: [{ type: 'text', content: '404 No endpoints found that support tool use.' }],
        })).to.be.true;
    });

    it('does not switch models when a turn with real tool runs mentions JSON', () => {
        expect(agentTurnHasRetryableToolSupportFailure({
            segments: [
                { type: 'tool', content: undefined, result: 'ok' },
                { type: 'text', content: '{ "command": "ls -la", "description": "List all files in the current directory" }' },
            ],
        })).to.be.false;
        expect(agentTurnHasRetryableToolSupportFailure({
            content: 'Done. The build passes.',
        })).to.be.false;
        expect(agentTurnHasRetryableToolSupportFailure(undefined)).to.be.false;
    });

    it('never offers a confirmed tool-less model as a fallback candidate', () => {
        const current = {
            provider: 'openai' as const,
            vendor: 'openrouter',
            modelId: 'tencent/hy3:free',
        };
        const chain = buildAgentModelFallbackChain('qaiq', current);
        // The tool-less current pick stays first (it is the "tried" anchor), but every
        // fallback candidate after it must be tool-capable.
        expect(agentModelKey(chain[0])).to.equal('openrouter/tencent/hy3:free');
        for (const candidate of chain.slice(1)) {
            expect(candidate.modelId).to.not.match(/^tencent\/hy/i);
        }
        const next = resolveNextFallbackAgentModel('qaiq', current, new Set(['openrouter/tencent/hy3:free']));
        expect(next).to.not.be.undefined;
        expect(next!.modelId).to.not.match(/^tencent\/hy/i);
    });

    it('retries a decommissioned model even when the turn already produced work', () => {
        // Real OpenRouter case: tencent/hy3:free was pulled mid-turn after tools had run.
        expect(agentTurnHasRetryableModelFailure({
            content: 'La captura funcionó.',
            segments: [
                { type: 'tool', content: undefined, result: 'ok' },
                {
                    type: 'text',
                    content: "There's an issue with the selected model (tencent/hy3:free). "
                        + 'It may not exist or you may not have access to it. Run --model to pick a different model.',
                },
            ],
        })).to.be.true;
        expect(agentTurnHasRetryableModelFailure({ content: 'TypeError: build failed' })).to.be.false;
        expect(agentTurnHasRetryableModelFailure(undefined)).to.be.false;
    });

    it('falls back from a model its provider retired (410 end of life, endpoint 404)', () => {
        const endOfLife = 'API Error: 410 {"status":410,"title":"Gone","detail":"Model nvidia/llama-3.3-nemotron-super-49b-v1 has reached its end of life."}';
        const endpoint404 = 'Provider endpoint at integrate.api.nvidia.com returned 404. Verify OPENAI_BASE_URL is correct.';
        expect(agentTurnHasRetryableModelFailure({ content: endOfLife })).to.be.true;
        expect(agentTurnHasRetryableModelFailure({ content: endpoint404 })).to.be.true;
        expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed' }, { content: endOfLife })).to.be.true;
        // A NIM model without the free slug is paid by the policy: its retired-model failure has no fallback.
        const paidCurrent = { provider: 'openai' as const, vendor: 'nvidia', modelId: 'nvidia/llama-3.3-nemotron-super-49b-v1' };
        expect(resolveNextFallbackAgentModel('qaiq', paidCurrent, new Set([agentModelKey(paidCurrent)!]))).to.equal(undefined);
        const next = resolveNextFallbackAgentModel(
            'qaiq',
            { provider: 'openai', vendor: 'openrouter', modelId: 'nvidia/llama-3.3-nemotron-super-49b-v1:free' },
            new Set(['openrouter/nvidia/llama-3.3-nemotron-super-49b-v1:free']),
        );
        expect(next).to.not.equal(undefined);
        expect(next?.modelId.endsWith(':free')).to.equal(true);
    });

    describe('agentTurnQualifiesForModelFallback (shared by conversation turns and standalone tasks)', () => {
        const deadModel = { content: "There's an issue with the selected model (tencent/hy3:free). It may not exist or you may not have access to it." };

        it('qualifies a failed turn with no output or an unavailable model', () => {
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed' }, undefined)).to.be.true;
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed' }, deadModel)).to.be.true;
        });

        it('does not qualify a failure the turn explains, or an interrupted / cancelled turn', () => {
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed' }, { content: 'TypeError: build failed' })).to.be.false;
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'interrupted' }, undefined)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'cancelled' }, undefined)).to.be.false;
        });

        it('falls back on OpenCode\'s free-tier limit: it is read per model, and the next free model answered on staging', () => {
            const quotaTurn = { content: 'ERROR message="stream error" small=false error.error="AI_APICallError: Free usage limit reached."' };
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, undefined)).to.be.true;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, quotaTurn)).to.be.true;
            // A failed turn that kept partial output still moves on, and a settled turn that only carried the notice too.
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, { content: 'Working on it.\n**Error:** AI_APICallError: Free usage limit reached.' })).to.be.true;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'completed' }, { content: '**Error:** AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go.' })).to.be.true;
            // A stopped turn never swaps model.
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'cancelled' }, quotaTurn)).to.be.false;
        });

        it('keeps the free-tier limit account-level for the other agents', () => {
            const quotaTurn = { content: 'AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go to keep going.' };
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed' }, quotaTurn)).to.be.false;
        });

        it('does not fall back on an account-level limit: the free-model daily cap, out of credits, or the Codex plan usage cap', () => {
            const freeLimitTurn = { content: 'API Error: 429 {"error":{"message":"Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day","code":429}} openrouter' };
            const creditsTurn = { content: 'API Error: 402 {"error":{"message":"Insufficient credits. Add more using https://openrouter.ai/settings/credits","code":402}}' };
            const codexUsageTurn = { content: 'You\'ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at Nov 19th, 2026 12:56 AM.' };
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed' }, freeLimitTurn)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed' }, creditsTurn)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('codex', { state: 'failed' }, codexUsageTurn)).to.be.false;
        });

        it('still falls back when the model itself is unsupported by the account (Codex model_not_found)', () => {
            const codexModelTurn = { content: '{"error":{"message":"The \'gpt-5.6-sol\' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found"}}' };
            expect(agentTurnQualifiesForModelFallback('codex', { state: 'failed' }, codexModelTurn)).to.be.true;
        });

        it('never qualifies when the key every model shares stopped the turn, or the agent has no chain', () => {
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed', preflightFailure: 'provider_key_missing' }, undefined)).to.be.false;
            // A Pro model refused for a sign-in: another model of the same harness needs the same sign-in.
            expect(agentTurnQualifiesForModelFallback('codex', { state: 'failed', preflightFailure: 'sign_in_required' }, deadModel)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed', providerKeyVerdict: 'key_rejected' }, deadModel)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('qaiq', { state: 'failed', providerKeyVerdict: 'no_credits' }, deadModel)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('shell', { state: 'failed' }, undefined)).to.be.false;
        });
    });

    it('falls back to another model for a shared-pool 429, but not for the account credits or key limit', () => {
        const sharedPool = '429: {"message":"Provider returned error","code":429,"metadata":{"raw":"google/gemma-4-26b-a4b-it:free is temporarily rate-limited upstream.","limit_source":"upstream_provider_shared_pool"}}';
        expect(agentTurnQualifiesForModelFallback('pi', { state: 'failed' }, { segments: [{ type: 'text', content: sharedPool }] })).to.be.true;
        expect(agentTurnQualifiesForModelFallback('pi', { state: 'failed' }, { content: '402 Payment Required: insufficient credits' })).to.be.false;
        expect(agentTurnQualifiesForModelFallback('pi', { state: 'failed' }, { content: '429: rate limit exceeded for your API key' })).to.be.false;
    });

    describe('OpenCode server-side model errors (exit 0)', () => {
        const serverError = '\n\n**Error:** UnknownError: Unexpected server error err_ded1d204';
        const opencode = (id: string) => ({ provider: 'openai' as const, vendor: 'opencode', modelId: `opencode/${id}` });

        it('qualifies a turn that only carries the error, whether the exit code said failed or completed', () => {
            const evidence = { content: serverError, segments: [{ type: 'text', content: serverError }] };
            expect(agentTurnHasRetryableServerError(evidence)).to.be.true;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, evidence)).to.be.true;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'completed' }, evidence)).to.be.true;
        });

        it('qualifies a failed turn that kept partial output, but not a completed turn that answered', () => {
            const partial = { content: `Looking at the repo.${serverError}`, segments: [{ type: 'tool', content: '', finished: true }, { type: 'text', content: serverError }] };
            // The partial work is a finished tool: only a failed turn is re-run on it.
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, partial)).to.be.true;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'completed' }, partial)).to.be.false;
        });

        it('does not read the project\'s own output: a tool result with the same words is not the model failing', () => {
            const toolOutput = {
                segments: [
                    { type: 'tool', content: '', result: 'Unexpected server error from the app under test', finished: true },
                    { type: 'text', content: 'The app returns a 500; I fixed the handler.' },
                ],
            };
            expect(agentTurnHasRetryableServerError(toolOutput)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, toolOutput)).to.be.false;
        });

        it('never revives a stopped turn or a shared-account failure', () => {
            const evidence = { content: serverError };
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'cancelled' }, evidence)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'interrupted' }, evidence)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed', preflightFailure: 'sign_in_required' }, evidence)).to.be.false;
        });

        it('does not retry on another model when the error is the shared account (credits), even on a clean exit', () => {
            const credits = '**Error:** UnknownError: Insufficient balance. This request is pay-as-you-go, billed to OpenCode Models credits.';
            const evidence = { content: credits, segments: [{ type: 'text', content: credits }] };
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'completed' }, evidence)).to.be.false;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, evidence)).to.be.false;
        });

        it('keeps an answer the agent gave after recovering from the error: the turn does not move on', () => {
            const recovered = { segments: [{ type: 'text', content: serverError.trim() }, { type: 'text', content: 'Done: fixed the bug.' }] };
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'completed' }, recovered)).to.be.false;
        });

        it('moves on to big-pickle before the other free models, whatever order the CLI listed them in', () => {
            const discovered = [
                opencode('ling-3.0-flash-fin-free'),
                opencode('mimo-v2.5-free'),
                opencode('big-pickle'),
                opencode('nemotron-3.5-lightning-free'),
                opencode('claude-sonnet-5'),
            ];
            const chain = buildAgentModelFallbackChain('opencode', opencode('ling-3.0-flash-fin-free'), discovered);
            expect(chain.map(model => model.modelId)).to.deep.equal([
                'opencode/ling-3.0-flash-fin-free',
                'opencode/big-pickle',
                'opencode/mimo-v2.5-free',
                'opencode/nemotron-3.5-lightning-free',
            ]);
            const tried = new Set([agentModelKey(opencode('ling-3.0-flash-fin-free'))!]);
            expect(resolveNextFallbackAgentModel('opencode', opencode('ling-3.0-flash-fin-free'), tried, discovered)?.modelId)
                .to.equal('opencode/big-pickle');
        });
    });

    describe('OpenCode fallback: live catalog, models it no longer serves, the free-tier limit', () => {
        const opencode = (id: string) => ({ provider: 'openai' as const, vendor: 'opencode', modelId: `opencode/${id}` });

        it('with a live catalog, the chain only proposes free models that catalog lists', () => {
            const live = [
                opencode('nemotron-3.5-lightning-free'),
                opencode('claude-opus-5-5'),
                opencode('hy4-flash-free'),
                opencode('big-pickle'),
            ];
            const chain = buildAgentModelFallbackChain('opencode', opencode('nemotron-3.5-lightning-free'), live);
            expect(chain.map(model => model.modelId)).to.deep.equal([
                'opencode/nemotron-3.5-lightning-free',
                'opencode/big-pickle',
                'opencode/hy4-flash-free',
            ]);
            expect(chain.map(model => model.modelId)).to.not.include('opencode/beam-free');
        });

        it('without a live catalog, the chain uses the curated free list (no beam-free)', () => {
            const chain = buildAgentModelFallbackChain('opencode', opencode('big-pickle'));
            expect(chain.map(model => model.modelId)).to.deep.equal([
                'opencode/big-pickle',
                'opencode/deepseek-v4.1-flash-free',
                'opencode/flint-40b-free',
                'opencode/hy4-flash-free',
            ]);
        });

        describe('"Did you mean" suggestions of the CLI\'s own model-not-found error', () => {
            const DID_YOU_MEAN = 'ProviderModelNotFoundError: Model not found: opencode/mimo-v2.5-free. '
                + 'Did you mean: mimo-v2.6-flash-free, deepseek-v4.1-flash-free, flint-40b-free?';

            it('reads the suggested ids, in the CLI\'s order, as opencode/<id>', () => {
                expect(opencodeSuggestedModelIds(DID_YOU_MEAN)).to.deep.equal([
                    'opencode/mimo-v2.6-flash-free',
                    'opencode/deepseek-v4.1-flash-free',
                    'opencode/flint-40b-free',
                ]);
            });

            it('reads them out of a JSON-escaped log line and from the last error when there are several', () => {
                const json = '{"type":"error","error":{"name":"ProviderModelNotFoundError","message":"Model not found: opencode/a-free. Did you mean: x-free, y-free?"}}';
                expect(opencodeSuggestedModelIds(json)).to.deep.equal(['opencode/x-free', 'opencode/y-free']);
                const twice = `${DID_YOU_MEAN}\nretrying\nProviderModelNotFoundError: Model not found: opencode/x-free. Did you mean: z-free?`;
                expect(opencodeSuggestedModelIds(twice)).to.deep.equal(['opencode/z-free']);
            });

            it('keeps ids that already carry the opencode/ prefix once and drops other providers\' ids', () => {
                const text = 'ProviderModelNotFoundError: Model not found: opencode/a-free. Did you mean: opencode/b-free, b-free, anthropic/claude-x, c-free?';
                expect(opencodeSuggestedModelIds(text)).to.deep.equal(['opencode/b-free', 'opencode/c-free']);
            });

            it('is empty without the error, without suggestions, or for text that merely says "Did you mean"', () => {
                expect(opencodeSuggestedModelIds(undefined)).to.deep.equal([]);
                expect(opencodeSuggestedModelIds('ProviderModelNotFoundError: Model not found: opencode/a-free.')).to.deep.equal([]);
                expect(opencodeSuggestedModelIds('Did you mean: a-free, b-free?')).to.deep.equal([]);
                expect(opencodeSuggestedModelIds('Model not found: acme/widget. Did you mean: a-free?')).to.deep.equal([]);
            });

            it('reads them from a conversation turn\'s text and tool-less evidence alike', () => {
                expect(agentTurnOpencodeSuggestedModelIds({ content: `**Error:** ${DID_YOU_MEAN}` })).to.have.length(3);
                expect(agentTurnOpencodeSuggestedModelIds({ segments: [{ type: 'text', content: DID_YOU_MEAN }] })).to.have.length(3);
                expect(agentTurnOpencodeSuggestedModelIds(undefined)).to.deep.equal([]);
            });

            it('tries the first suggested free model before the chain, whatever the catalog says', () => {
                const stale = [opencode('big-pickle'), opencode('ling-3.0-flash-fin-free'), opencode('mimo-v2.5-free')];
                const tried = new Set([agentModelKey(opencode('big-pickle'))!, agentModelKey(opencode('mimo-v2.5-free'))!]);
                const next = resolveNextFallbackAgentModel('opencode', opencode('mimo-v2.5-free'), tried, stale, opencodeSuggestedModelIds(DID_YOU_MEAN));
                expect(next?.modelId).to.equal('opencode/mimo-v2.6-flash-free');
                expect(next?.vendor).to.equal('opencode');
            });

            it('skips suggestions that were already tried, are paid, or are not OpenCode ids, then follows the next one', () => {
                const tried = new Set([agentModelKey(opencode('a-free'))!, agentModelKey(opencode('b-free'))!]);
                const next = resolveNextFallbackAgentModel('opencode', opencode('a-free'), tried, undefined,
                    ['opencode/b-free', 'opencode/claude-opus-5-5', 'opencode/c-free', 'opencode/d-free']);
                expect(next?.modelId).to.equal('opencode/c-free');
            });

            it('falls back to the chain when every suggestion is tried or paid', () => {
                const tried = new Set([agentModelKey(opencode('big-pickle'))!, agentModelKey(opencode('a-free'))!]);
                const live = [opencode('big-pickle'), opencode('hy4-flash-free')];
                const next = resolveNextFallbackAgentModel('opencode', opencode('big-pickle'), tried, live, ['opencode/a-free', 'opencode/gpt-5']);
                expect(next?.modelId).to.equal('opencode/hy4-flash-free');
            });

            it('without a suggestion the next model is the chain\'s, as before', () => {
                const tried = new Set([agentModelKey(opencode('big-pickle'))!]);
                const live = [opencode('big-pickle'), opencode('hy4-flash-free'), opencode('iceman-free')];
                const withNone = resolveNextFallbackAgentModel('opencode', opencode('big-pickle'), tried, live, []);
                const omitted = resolveNextFallbackAgentModel('opencode', opencode('big-pickle'), tried, live);
                expect(withNone?.modelId).to.equal('opencode/hy4-flash-free');
                expect(omitted).to.deep.equal(withNone);
            });

            it('never moves a paid pick to a suggestion, and never applies to another agent', () => {
                const tried = new Set([agentModelKey(opencode('gpt-5'))!]);
                expect(resolveNextFallbackAgentModel('opencode', opencode('gpt-5'), tried, undefined, ['opencode/a-free'])).to.equal(undefined);
                const other = resolveNextFallbackAgentModel('codex', undefined, new Set(), undefined, ['opencode/a-free']);
                expect(other?.modelId).to.not.equal('opencode/a-free');
            });
        });

        it('moves on from a model OpenCode does not serve, whether the turn failed or exited cleanly', () => {
            const notFound = 'ProviderModelNotFoundError: Model not found: opencode/beam-free';
            expect(detectAgentFailureKind(notFound)).to.equal('model_unavailable');
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'failed' }, { content: notFound })).to.be.true;
            expect(agentTurnQualifiesForModelFallback('opencode', { state: 'completed' }, { content: `**Error:** ${notFound}` })).to.be.true;
            expect(isOpencodeServerErrorText(notFound)).to.be.true;
            // A project's own output that mentions a missing model is not OpenCode's error.
            expect(isOpencodeServerErrorText('Model not found: acme/widget in the test fixture')).to.be.false;
        });
    });

    describe('model identity and Stop', () => {
        it('treats the same slug as one model across the openrouter prefix and the ~ alias', () => {
            expect(agentModelKey({ provider: 'openai', vendor: 'openrouter', modelId: 'openrouter/cohere/north-mini-code:free' }))
                .to.equal(agentModelKey({ provider: 'openai', vendor: 'cohere', modelId: 'cohere/north-mini-code:free' }));
            expect(agentModelKey({ provider: 'openai', vendor: 'openrouter', modelId: '~cohere/north-mini-code:free' }))
                .to.equal(agentModelKey({ provider: 'openai', vendor: 'openrouter', modelId: 'cohere/north-mini-code:free' }));
        });

        it('never chooses the model that just failed as the fallback, even when its vendor tag differs', () => {
            const failed = { provider: 'openai' as const, vendor: 'cohere', modelId: 'cohere/north-mini-code:free' };
            const tried = new Set<string>([agentModelKey(failed)!]);
            const next = resolveNextFallbackAgentModel(QAIQ_AGENT_ID, { provider: 'openai', vendor: 'openrouter', modelId: 'openrouter/cohere/north-mini-code:free' }, tried);
            expect(next && agentModelKey(next)).to.not.equal(agentModelKey(failed));
        });

        it('a stopped turn never qualifies for a model fallback, even with tool-call-shaped partial output', () => {
            const toolShaped = { content: '{"name":"read_file","arguments":{"path":"a"}}' };
            expect(agentTurnQualifiesForModelFallback(QAIQ_AGENT_ID, { state: 'cancelled', providerKeyVerdict: undefined, preflightFailure: undefined }, toolShaped)).to.be.false;
            expect(agentTurnQualifiesForModelFallback(QAIQ_AGENT_ID, { state: 'interrupted', providerKeyVerdict: undefined, preflightFailure: undefined }, toolShaped)).to.be.false;
        });
    });
});
