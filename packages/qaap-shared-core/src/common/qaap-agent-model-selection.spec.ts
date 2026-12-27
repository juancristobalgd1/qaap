// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { OPENROUTER_DEFAULT_FREE_MODELS } from '@theia/qaap-ai-openrouter/lib/common/openrouter-models';
import {
    agentSupportsModelPicker,
    agentUsesNativeModelCatalog,
    agentUsesSettingsModelCatalog,
    ensureConnectedSubscriptionAgentModel,
    ensureStoredAgentModel,
    isFreeAgentModel,
    isPlanBilledAgent,
    isSubscriptionDefaultAgent,
    isStoredAgentModelUsable,
    pickDefaultAgentModel,
    readStoredAgentModel,
    resolveAgentModelForSubmit,
    scopedAgentModelStorageKey,
    seedDisplayedAgentModel,
    setAgentModelStorageUserLogin,
    staticFreeSendDefault,
    writeStoredAgentModel,
} from './qaap-agent-model-selection';
import { OPENCLAUDE_AGENT_ID, QAIQ_AGENT_ID, SHELL_AGENT_ID, THEIA_CODER_AGENT_ID } from './qaap-agent-task-client';

describe('qaap-agent-model-selection', () => {
    const storage = new Map<string, string>();

    beforeEach(() => {
        storage.clear();
        setAgentModelStorageUserLogin(undefined);
        (global as unknown as { window: Window }).window = {
            localStorage: {
                getItem: (key: string) => storage.get(key) ?? null,
                setItem: (key: string, value: string) => { storage.set(key, value); },
                removeItem: (key: string) => { storage.delete(key); },
                clear: () => { storage.clear(); },
                key: () => null,
                length: 0,
            },
        } as unknown as Window;
    });

    it('agentSupportsModelPicker excludes shell and local Coder', () => {
        expect(agentSupportsModelPicker('grok')).to.be.true;
        expect(agentSupportsModelPicker(SHELL_AGENT_ID)).to.be.false;
        expect(agentSupportsModelPicker(THEIA_CODER_AGENT_ID)).to.be.false;
    });

    it('QAIQ reads Settings models while OpenClaude uses its native catalog', () => {
        expect(agentUsesSettingsModelCatalog(QAIQ_AGENT_ID)).to.be.true;
        expect(agentUsesSettingsModelCatalog(OPENCLAUDE_AGENT_ID)).to.be.false;
        expect(agentUsesSettingsModelCatalog('qwen')).to.be.false;
        expect(agentUsesSettingsModelCatalog('opencode')).to.be.false;
        expect(agentUsesNativeModelCatalog('qwen')).to.be.true;
        expect(agentUsesNativeModelCatalog('opencode')).to.be.true;
        expect(agentUsesNativeModelCatalog('goose')).to.be.false;
        expect(agentUsesNativeModelCatalog('hermes')).to.be.true;
        expect(agentSupportsModelPicker('hermes')).to.be.true;
        expect(agentUsesNativeModelCatalog('pi')).to.be.true;
        expect(agentSupportsModelPicker('pi')).to.be.true;
        expect(agentUsesNativeModelCatalog(QAIQ_AGENT_ID)).to.be.false;
        expect(agentUsesNativeModelCatalog(OPENCLAUDE_AGENT_ID)).to.be.true;
        expect(agentUsesNativeModelCatalog('cursor')).to.be.true;
        expect(agentSupportsModelPicker('cursor')).to.be.true;
        expect(agentSupportsModelPicker('goose')).to.be.false;
    });

    it('rejects excluded OpenRouter slugs and clears stale localStorage', () => {
        const cwd = '/repo/a';
        const bad = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'deepseek/deepseek-v4-flash:free' };
        expect(isStoredAgentModelUsable(bad)).to.be.false;
        writeStoredAgentModel(cwd, QAIQ_AGENT_ID, bad);
        expect(readStoredAgentModel(cwd, QAIQ_AGENT_ID)).to.be.undefined;
    });

    it('rejects excluded OpenRouter slugs stored under a native Hermes vendor', () => {
        const cwd = '/repo/hermes-stale';
        const bad = {
            provider: 'openai' as const,
            vendor: 'inclusionai',
            modelId: 'inclusionai/ring-2.6-1t:free',
        };
        expect(isStoredAgentModelUsable(bad)).to.be.false;
        writeStoredAgentModel(cwd, 'hermes', bad);
        expect(readStoredAgentModel(cwd, 'hermes')).to.be.undefined;
    });

    it('keeps a stored pick of the QAIQ default Nemotron 3 Ultra free model (live again since Oct 21 2026)', () => {
        const model = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free' };
        expect(isStoredAgentModelUsable(model)).to.be.true;
    });

    it('rejects confirmed tool-less models and clears stale localStorage', () => {
        const cwd = '/repo/tool-less';
        const bad = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'tencent/hy3:free' };
        expect(isStoredAgentModelUsable(bad)).to.be.false;
        writeStoredAgentModel(cwd, QAIQ_AGENT_ID, bad);
        expect(readStoredAgentModel(cwd, QAIQ_AGENT_ID)).to.be.undefined;
    });

    it('stores models per agent within the same cwd', () => {
        const cwd = '/repo/a';
        const qaiqModel = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'a/b' };
        const grokModel = { provider: 'openai' as const, vendor: 'nvidia', modelId: 'meta/llama' };
        writeStoredAgentModel(cwd, QAIQ_AGENT_ID, qaiqModel);
        writeStoredAgentModel(cwd, 'grok', grokModel);
        expect(readStoredAgentModel(cwd, QAIQ_AGENT_ID)).to.deep.equal(qaiqModel);
        expect(readStoredAgentModel(cwd, 'grok')).to.deep.equal(grokModel);
    });

    it('keeps OpenClaude model storage separate from QAIQ', () => {
        const cwd = '/repo/openclaude';
        const qaiqModel = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'qaiq/model' };
        const openclaudeModel = { provider: 'anthropic' as const, vendor: 'anthropic', modelId: 'openclaude/model' };
        writeStoredAgentModel(cwd, QAIQ_AGENT_ID, qaiqModel);
        writeStoredAgentModel(cwd, OPENCLAUDE_AGENT_ID, openclaudeModel);
        expect(readStoredAgentModel(cwd, QAIQ_AGENT_ID)).to.deep.equal(qaiqModel);
        expect(readStoredAgentModel(cwd, OPENCLAUDE_AGENT_ID)).to.deep.equal(openclaudeModel);
    });

    it('resolveAgentModelForSubmit prefers explicit runtime model over stored default', () => {
        const cwd = '/repo/a';
        const stored = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'stored/model' };
        const runtime = { provider: 'anthropic' as const, vendor: 'anthropic', modelId: 'claude-sonnet-4' };
        writeStoredAgentModel(cwd, 'opencode', stored);
        expect(resolveAgentModelForSubmit('opencode', cwd, runtime)).to.deep.equal(runtime);
        expect(resolveAgentModelForSubmit('opencode', cwd)).to.deep.equal(stored);
    });

    it('ensureStoredAgentModel seeds the first free catalog entry when empty', () => {
        const cwd = '/repo';
        expect(readStoredAgentModel(cwd, 'opencode')).to.be.undefined;
        const catalog = [
            { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
            { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/beam-free', label: 'Beam Free' },
        ];
        expect(pickDefaultAgentModel(catalog)?.modelId).to.equal('opencode/beam-free');
        const seeded = ensureStoredAgentModel(cwd, 'opencode', catalog);
        expect(seeded?.modelId).to.equal('opencode/beam-free');
        expect(readStoredAgentModel(cwd, 'opencode')?.modelId).to.equal('opencode/beam-free');
    });

    it('pickDefaultAgentModel skips models the plan or connection denies', () => {
        const base = { provider: 'openai' as const, vendor: 'codex' };
        expect(pickDefaultAgentModel([
            { ...base, modelId: 'gpt-pro:free', label: 'GPT Pro', available: false, unavailableReason: 'plan' },
            { ...base, modelId: 'gpt-offline:free', label: 'GPT Offline', available: false, unavailableReason: 'not-connected' },
            { ...base, modelId: 'gpt-mini:free', label: 'GPT Mini', available: true },
        ])?.modelId).to.equal('gpt-mini:free');
        expect(pickDefaultAgentModel([
            { ...base, modelId: 'gpt-pro:free', label: 'GPT Pro', available: false, unavailableReason: 'plan' },
        ])).to.equal(undefined);
    });

    it('a default never falls back to a paid model: a catalog without a free entry seeds nothing', () => {
        const cwd = '/repo-paid-only';
        const paidCatalog = [
            { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/minimax-m3', label: 'MiniMax-M3' },
            { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/gpt-5', label: 'GPT-5' },
        ];
        expect(pickDefaultAgentModel(paidCatalog)).to.equal(undefined);
        expect(ensureStoredAgentModel(cwd, 'opencode', paidCatalog)).to.equal(undefined);
        expect(readStoredAgentModel(cwd, 'opencode')).to.equal(undefined);
        expect(seedDisplayedAgentModel(cwd, 'opencode', paidCatalog)).to.equal(undefined);
        expect(readStoredAgentModel(cwd, 'opencode')).to.equal(undefined);
    });

    describe('signed-in subscription CLI default (Codex, Claude Code)', () => {
        const codexCatalog = [
            { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', available: false, unavailableReason: 'plan' as const },
            { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-6-luna', label: 'GPT-6-Luna', tier: 'pro' as const },
            { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-5.6-luna', label: 'GPT-5.6-Luna', tier: 'pro' as const },
        ];

        it('only Codex and Claude Code are subscription defaults', () => {
            expect(isSubscriptionDefaultAgent('codex')).to.equal(true);
            expect(isSubscriptionDefaultAgent(' Claude ')).to.equal(true);
            expect(isSubscriptionDefaultAgent('opencode')).to.equal(false);
            expect(isSubscriptionDefaultAgent(QAIQ_AGENT_ID)).to.equal(false);
            expect(isSubscriptionDefaultAgent(undefined)).to.equal(false);
        });

        it('plan-billed harnesses are Codex, Claude Code, Cursor and GitHub Copilot; provider-credit harnesses are not', () => {
            for (const agentId of ['codex', ' Claude ', 'cursor', 'copilot']) {
                expect(isPlanBilledAgent(agentId), agentId).to.equal(true);
            }
            for (const agentId of ['opencode', 'pi', 'grok', QAIQ_AGENT_ID, undefined]) {
                expect(isPlanBilledAgent(agentId), String(agentId)).to.equal(false);
            }
            // The default-model choice stays on Codex and Claude Code only.
            expect(isSubscriptionDefaultAgent('cursor')).to.equal(false);
            expect(isSubscriptionDefaultAgent('copilot')).to.equal(false);
        });

        it('seeds the first model the account can run, as a non-user choice, while the free-only default stays empty', () => {
            const cwd = '/repo-codex';
            expect(ensureStoredAgentModel(cwd, 'codex', codexCatalog)).to.equal(undefined);
            expect(ensureConnectedSubscriptionAgentModel(cwd, 'codex', codexCatalog)?.modelId).to.equal('gpt-6-luna');
            expect(readStoredAgentModel(cwd, 'codex')?.modelId).to.equal('gpt-6-luna');
            // The seeded paid default is kept on later refreshes (no free model to yield to).
            expect(ensureStoredAgentModel(cwd, 'codex', codexCatalog)?.modelId).to.equal('gpt-6-luna');
        });

        it('keeps a stored model the catalog still lists', () => {
            const cwd = '/repo-codex-stored';
            writeStoredAgentModel(cwd, 'codex', codexCatalog[2]);
            expect(ensureConnectedSubscriptionAgentModel(cwd, 'codex', codexCatalog)?.modelId).to.equal('gpt-5.6-luna');
        });

        it('never applies to other harnesses or to a catalog the account cannot run', () => {
            const paidOpenCode = [{ provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/gpt-5', label: 'GPT-5' }];
            expect(ensureConnectedSubscriptionAgentModel('/repo-oc-paid', 'opencode', paidOpenCode)).to.equal(undefined);
            expect(ensureConnectedSubscriptionAgentModel('/repo-codex-locked', 'codex', [codexCatalog[0]])).to.equal(undefined);
            expect(readStoredAgentModel('/repo-codex-locked', 'codex')).to.equal(undefined);
        });
    });

    it('seedDisplayedAgentModel never replaces a stored selection while the picker is navigated', () => {
        const cwd = '/repo-navigate';
        const beamFree = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/beam-free', label: 'Beam Free' };
        const minimax = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/minimax-m3', label: 'MiniMax-M3' };
        writeStoredAgentModel(cwd, 'opencode', beamFree);
        // Back navigation re-renders with a catalog that lists a different first entry, or none at all.
        expect(seedDisplayedAgentModel(cwd, 'opencode', [minimax, beamFree])?.modelId).to.equal('opencode/beam-free');
        expect(seedDisplayedAgentModel(cwd, 'opencode', [minimax])?.modelId).to.equal('opencode/beam-free');
        expect(seedDisplayedAgentModel(cwd, 'opencode', [])?.modelId).to.equal('opencode/beam-free');
        expect(readStoredAgentModel(cwd, 'opencode')?.modelId).to.equal('opencode/beam-free');
    });

    it('seedDisplayedAgentModel seeds a free default only when nothing is stored', () => {
        const cwd = '/repo-seed-display';
        const minimax = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/minimax-m3', label: 'MiniMax-M3' };
        const beamFree = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/beam-free', label: 'Beam Free' };
        expect(seedDisplayedAgentModel(cwd, 'opencode', [minimax, beamFree])?.modelId).to.equal('opencode/beam-free');
        expect(readStoredAgentModel(cwd, 'opencode')?.modelId).to.equal('opencode/beam-free');
    });

    it('ensureStoredAgentModel keeps an explicit stored choice even if the catalog marks it unavailable', () => {
        const base = { provider: 'openai' as const, vendor: 'codex' };
        writeStoredAgentModel('/repo', 'codex', { ...base, modelId: 'gpt-pro', label: 'GPT Pro' });
        const resolved = ensureStoredAgentModel('/repo', 'codex', [
            { ...base, modelId: 'gpt-pro', label: 'GPT Pro', available: false, unavailableReason: 'plan' },
            { ...base, modelId: 'gpt-mini', label: 'GPT Mini', available: true },
        ]);
        expect(resolved?.modelId).to.equal('gpt-pro');
    });

    it('pickDefaultAgentModel prefers the QAIQ default free model over a paid entry listed first', () => {
        const paid = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'anthropic/claude-haiku-4.5', label: 'Claude Haiku' };
        const free = { provider: 'openai' as const, vendor: 'openrouter', modelId: OPENROUTER_DEFAULT_FREE_MODELS[0], label: 'Nemotron Ultra' };
        expect(pickDefaultAgentModel([paid, free])?.modelId).to.equal(OPENROUTER_DEFAULT_FREE_MODELS[0]);
        expect(pickDefaultAgentModel([paid, { ...free, modelId: 'google/gemma-4-31b-it:free' }])?.modelId)
            .to.equal('google/gemma-4-31b-it:free');
        expect(isFreeAgentModel({ modelId: 'x/y:free' })).to.be.true;
        expect(isFreeAgentModel({ modelId: 'openai/gpt-5' })).to.be.false;
    });

    it('isFreeAgentModel recognizes every OpenCode free model of the staging catalog (3 Dec 2026), new ids included', () => {
        const stagingFree = [
            'opencode/big-pickle',
            'opencode/deepseek-v4.1-flash-free',
            'opencode/flint-40b-free',
            'opencode/hy4-flash-free',
            'opencode/iceman-free',
            'opencode/mimo-v2.6-flash-free',
            'opencode/nemotron-3.5-lightning-free',
            'opencode/nemotron-3.5-super-vl-free',
            'opencode/seaglass-alpha-free',
            'opencode/tidepool-alpha-free',
        ];
        for (const modelId of stagingFree) {
            expect(isFreeAgentModel({ vendor: 'opencode', modelId }), modelId).to.be.true;
            expect(isFreeAgentModel({ vendor: 'opencode', modelId: modelId.toUpperCase() }), modelId).to.be.true;
        }
        expect(isFreeAgentModel({ vendor: 'opencode', modelId: 'opencode/hy4-flash' })).to.be.false;
    });

    it('isFreeAgentModel recognizes OpenCode free models (Beam Free) and keeps paid ones paid', () => {
        expect(isFreeAgentModel({ vendor: 'opencode', modelId: 'opencode/beam-free', label: 'Beam Free' })).to.be.true;
        // The OpenCode rule needs the vendor too: a bare `opencode/` id without it is not a free marker.
        expect(isFreeAgentModel({ modelId: 'opencode/beam-free' })).to.be.false;
        expect(isFreeAgentModel({ vendor: 'opencode', modelId: 'opencode/big-pickle' })).to.be.true;
        expect(isFreeAgentModel({ vendor: 'opencode', modelId: 'opencode/new-model', label: 'New Model Free' })).to.be.true;
        expect(isFreeAgentModel({ vendor: 'opencode', modelId: 'anthropic/x', label: 'X Free' })).to.be.false;
        expect(isFreeAgentModel({ vendor: 'opencode', modelId: 'opencode/minimax-m3', label: 'MiniMax-M3' })).to.be.false;
        expect(isFreeAgentModel({ vendor: 'opencode', modelId: 'opencode/gpt-5', label: 'GPT-5' })).to.be.false;
        // A " Free" label on a non-OpenCode model is not a provider free marker.
        expect(isFreeAgentModel({ vendor: 'openrouter', modelId: 'acme/paid', label: 'Acme Free' })).to.be.false;
    });

    it('pickDefaultAgentModel picks an OpenCode free model over paid ones listed first', () => {
        const minimax = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/minimax-m3', label: 'MiniMax-M3' };
        const beamFree = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/beam-free', label: 'Beam Free' };
        expect(pickDefaultAgentModel([minimax, beamFree])?.modelId).to.equal('opencode/beam-free');
    });

    it('ensureStoredAgentModel seeds a free model for a project with no explicit choice', () => {
        const paid = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openai/gpt-5', label: 'GPT-5' };
        const free = { provider: 'openai' as const, vendor: 'openrouter', modelId: OPENROUTER_DEFAULT_FREE_MODELS[0], label: 'Nemotron Ultra' };
        const seeded = ensureStoredAgentModel('/repo-free', QAIQ_AGENT_ID, [paid, free]);
        expect(seeded?.modelId).to.equal(OPENROUTER_DEFAULT_FREE_MODELS[0]);
    });

    it('a paid default the user never chose yields to a free model; a user-chosen paid model is kept', () => {
        const cwd = '/repo-legacy';
        const paid = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openai/gpt-5', label: 'GPT-5' };
        const free = { provider: 'openai' as const, vendor: 'openrouter', modelId: OPENROUTER_DEFAULT_FREE_MODELS[0], label: 'Nemotron Ultra' };
        // Seeded by an older build: no userChosen marker.
        storage.set(scopedAgentModelStorageKey(cwd, QAIQ_AGENT_ID), JSON.stringify({ provider: paid.provider, vendor: paid.vendor, modelId: paid.modelId }));
        expect(ensureStoredAgentModel(cwd, QAIQ_AGENT_ID, [paid, free])?.modelId).to.equal(OPENROUTER_DEFAULT_FREE_MODELS[0]);
        writeStoredAgentModel(cwd, QAIQ_AGENT_ID, paid);
        expect(ensureStoredAgentModel(cwd, QAIQ_AGENT_ID, [paid, free])?.modelId).to.equal('openai/gpt-5');
    });

    describe('OpenCode default prefers the trusted free model', () => {
        const opencode = (id: string, extra: { available?: boolean } = {}) => ({
            provider: 'openai' as const, vendor: 'opencode', modelId: `opencode/${id}`, label: id, ...extra,
        });
        // Dec 2026: the CLI listed ling first; it failed server-side in ~8 s while big-pickle answered.
        const liveCatalog = [
            opencode('ling-3.0-flash-fin-free'),
            opencode('mimo-v2.5-free'),
            opencode('big-pickle'),
            opencode('nemotron-3.5-lightning-free'),
            opencode('claude-sonnet-5'),
        ];

        it('picks big-pickle even when the live catalog lists other free models before it', () => {
            expect(pickDefaultAgentModel(liveCatalog)?.modelId).to.equal('opencode/big-pickle');
        });

        it('without big-pickle, picks the first free model of the live catalog, never a paid one', () => {
            const withoutPickle = liveCatalog.filter(model => model.modelId !== 'opencode/big-pickle');
            expect(pickDefaultAgentModel(withoutPickle)?.modelId).to.equal('opencode/ling-3.0-flash-fin-free');
            expect(pickDefaultAgentModel([opencode('claude-sonnet-5'), opencode('gpt-5')])).to.equal(undefined);
            // Signed in (paid entries selectable) there is still no paid default: nothing the user chose would be spent.
            expect(pickDefaultAgentModel([opencode('gpt-5', { available: true })])).to.equal(undefined);
        });

        it('skips a free model the account cannot run and keeps the trusted order for the rest', () => {
            expect(pickDefaultAgentModel([
                opencode('big-pickle', { available: false }),
                opencode('mimo-v2.5-free'),
            ])?.modelId).to.equal('opencode/mimo-v2.5-free');
        });

        it('seeds big-pickle on the first send and offline', () => {
            expect(ensureStoredAgentModel('/repo-oc', 'opencode', liveCatalog)?.modelId).to.equal('opencode/big-pickle');
            expect(staticFreeSendDefault('opencode')?.modelId).to.equal('opencode/big-pickle');
        });

        it('moves a default seeded on another free model to big-pickle, but keeps the user\'s own pick', () => {
            const cwd = '/repo-oc-heal';
            const key = scopedAgentModelStorageKey(cwd, 'opencode');
            // Seeded by an older build (no userChosen marker): whatever the CLI listed first.
            storage.set(key, JSON.stringify({ provider: 'openai', vendor: 'opencode', modelId: 'opencode/ling-3.0-flash-fin-free' }));
            expect(ensureStoredAgentModel(cwd, 'opencode', liveCatalog)?.modelId).to.equal('opencode/big-pickle');
            writeStoredAgentModel(cwd, 'opencode', liveCatalog[0]);
            expect(ensureStoredAgentModel(cwd, 'opencode', liveCatalog)?.modelId).to.equal('opencode/ling-3.0-flash-fin-free');
        });
    });

    it('scopes stored model picks per authenticated user', () => {
        const cwd = '/workspace/repos/users/alice/acme/app';
        const modelA = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openai/gpt-4o-mini' };
        const modelB = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'google/gemma-4-31b-it:free' };
        setAgentModelStorageUserLogin('alice');
        writeStoredAgentModel(cwd, QAIQ_AGENT_ID, modelA);
        expect(readStoredAgentModel(cwd, QAIQ_AGENT_ID)?.modelId).to.equal(modelA.modelId);
        setAgentModelStorageUserLogin('bob');
        expect(readStoredAgentModel(cwd, QAIQ_AGENT_ID)).to.be.undefined;
        writeStoredAgentModel(cwd, QAIQ_AGENT_ID, modelB);
        expect(readStoredAgentModel(cwd, QAIQ_AGENT_ID)?.modelId).to.equal(modelB.modelId);
        setAgentModelStorageUserLogin('alice');
        expect(readStoredAgentModel(cwd, QAIQ_AGENT_ID)?.modelId).to.equal(modelA.modelId);
    });

    it('pickDefaultAgentModel matches Pi openrouter-prefixed curated defaults ahead of alphabetical free slugs', () => {
        const piCatalog = [
            { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openrouter/cohere/north-mini-code:free', label: 'cohere/north-mini-code:free' },
            { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openrouter/dots-studio/dots-3-note-preview:free', label: 'dots-studio/dots-3-note-preview:free' },
            { provider: 'openai' as const, vendor: 'openrouter', modelId: `openrouter/${OPENROUTER_DEFAULT_FREE_MODELS[0]}`, label: OPENROUTER_DEFAULT_FREE_MODELS[0] },
        ];
        expect(pickDefaultAgentModel(piCatalog)?.modelId).to.equal(`openrouter/${OPENROUTER_DEFAULT_FREE_MODELS[0]}`);
    });

    it('ensureStoredAgentModel upgrades an auto-seeded non-preferred free default while keeping an explicit user pick', () => {
        const cwd = '/repo-pi-upgrade';
        const alphaFree = { provider: 'openai' as const, vendor: 'openrouter', modelId: 'openrouter/cohere/north-mini-code:free', label: 'north-mini-code' };
        const curatedFree = { provider: 'openai' as const, vendor: 'openrouter', modelId: `openrouter/${OPENROUTER_DEFAULT_FREE_MODELS[0]}`, label: 'nemotron' };
        // Seeded automatically (no userChosen marker): upgrades to the curated default.
        storage.set(scopedAgentModelStorageKey(cwd, 'pi'), JSON.stringify({ provider: alphaFree.provider, vendor: alphaFree.vendor, modelId: alphaFree.modelId }));
        expect(ensureStoredAgentModel(cwd, 'pi', [alphaFree, curatedFree])?.modelId).to.equal(curatedFree.modelId);
        // Explicit user choice stays untouched.
        writeStoredAgentModel(cwd, 'pi', alphaFree);
        expect(ensureStoredAgentModel(cwd, 'pi', [alphaFree, curatedFree])?.modelId).to.equal(alphaFree.modelId);
    });
});
