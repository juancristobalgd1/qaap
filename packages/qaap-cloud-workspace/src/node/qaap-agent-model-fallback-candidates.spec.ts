// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { agentModelKey, buildAgentModelFallbackChain, resolveNextFallbackAgentModel } from '../common/qaap-agent-model-fallback';
import { discoveredFallbackModels, suggestedFallbackModelIds } from './qaap-agent-model-fallback-candidates';
import {
    forgetNativeModelMemoryForTests,
    listNativeAgentModels,
    prepareNativeAgentModels,
    setNativeModelCatalogStoreDirForTests,
} from './qaap-agent-native-models';

describe('qaap-agent-model-fallback-candidates', () => {
    let sandbox: string;

    beforeEach(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-fallback-candidates-'));
        setNativeModelCatalogStoreDirForTests(path.join(sandbox, 'store'));
        forgetNativeModelMemoryForTests();
    });

    afterEach(() => {
        // Keep the store on the sandbox (removed below, so it reads empty): resetting to the default would load the
        // developer's real ~/.qaap catalogs into the specs that run after this one.
        forgetNativeModelMemoryForTests();
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    /** A stand-in for `opencode models` that prints `ids`, one per line. */
    const fakeOpenCodeListing = (ids: readonly string[]) => () => ({
        file: process.execPath,
        args: ['-e', `process.stdout.write(${JSON.stringify(`${ids.join('\n')}\n`)})`],
    });

    it('without a live OpenCode catalog, the owner-scoped chain falls back to the curated free list', () => {
        // An owner without a spawner never runs the CLI from here: the curated list answers.
        const discovered = discoveredFallbackModels('opencode', 'octocat');
        const chain = buildAgentModelFallbackChain('opencode', { provider: 'openai', vendor: 'opencode', modelId: 'opencode/big-pickle' }, discovered);
        expect(chain.map(model => model.modelId)).to.deep.equal([
            'opencode/big-pickle',
            'opencode/deepseek-v4.1-flash-free',
            'opencode/flint-40b-free',
            'opencode/hy4-flash-free',
        ]);
    });

    it('the chain reads the very list the picker serves: one function, one cache entry, whoever listed it', async () => {
        const listed = ['opencode/big-pickle', 'opencode/hy4-flash-free'];
        // The picker endpoint lists through the owner's spawner; the chain never lists, it reads that cache entry.
        const picked = await prepareNativeAgentModels('opencode', { ownerLogin: 'octocat', spawner: fakeOpenCodeListing(listed) });
        for (const owner of ['octocat', 'someone-else', undefined]) {
            expect(discoveredFallbackModels('opencode', owner).map(model => model.modelId), `owner ${owner}`)
                .to.deep.equal(picked.map(model => model.modelId));
            expect(listNativeAgentModels('opencode', owner).map(model => model.modelId)).to.deep.equal(listed);
        }
    });

    describe('with a stale persisted catalog and the CLI\'s own "Did you mean" error (staging, 3 Dec 2026)', () => {
        /** The catalog the backend had persisted: ids the task's opencode answers "Model not found" for. */
        const STALE = [
            'opencode/big-pickle',
            'opencode/ling-3.0-flash-fin-free',
            'opencode/mimo-v2.5-free',
            'opencode/muse-spark-1.2-contributor-free',
            'opencode/muse-spark-1.3-contributor-free',
            'opencode/nemotron-3-ultra-free',
            'opencode/nemotron-3.5-lightning-free',
        ];
        const failure = (id: string): string => `ProviderModelNotFoundError: Model not found: opencode/${id}. `
            + 'Did you mean: mimo-v2.6-flash-free, deepseek-v4.1-flash-free, flint-40b-free?';
        const model = (id: string) => ({ provider: 'openai' as const, vendor: 'opencode', modelId: `opencode/${id}` });

        beforeEach(async () => {
            await prepareNativeAgentModels('opencode', { ownerLogin: 'octocat', spawner: fakeOpenCodeListing(STALE) });
        });

        it('without the suggestion the stale catalog still sends the next attempt to a model that does not exist', () => {
            const tried = new Set([agentModelKey(model('big-pickle'))!]);
            const next = resolveNextFallbackAgentModel('opencode', model('big-pickle'), tried, discoveredFallbackModels('opencode', 'octocat'));
            expect(next?.modelId).to.equal('opencode/ling-3.0-flash-fin-free');
        });

        it('with the suggestion, the next candidate is the first free id the CLI named', () => {
            const tried = new Set([agentModelKey(model('big-pickle'))!, agentModelKey(model('ling-3.0-flash-fin-free'))!]);
            const next = resolveNextFallbackAgentModel(
                'opencode', model('ling-3.0-flash-fin-free'), tried,
                discoveredFallbackModels('opencode', 'octocat'),
                suggestedFallbackModelIds('opencode', failure('ling-3.0-flash-fin-free')),
            );
            expect(next?.modelId).to.equal('opencode/mimo-v2.6-flash-free');
        });

        it('walks the suggestions in order as each one is tried, and then returns to the chain', () => {
            const suggested = suggestedFallbackModelIds('opencode', failure('mimo-v2.5-free'));
            const tried = new Set([agentModelKey(model('mimo-v2.5-free'))!]);
            const order: string[] = [];
            for (let i = 0; i < 4; i++) {
                const next = resolveNextFallbackAgentModel('opencode', model('mimo-v2.5-free'), tried, discoveredFallbackModels('opencode', 'octocat'), suggested);
                if (!next) {
                    break;
                }
                order.push(next.modelId);
                tried.add(agentModelKey(next)!);
            }
            expect(order).to.deep.equal([
                'opencode/mimo-v2.6-flash-free',
                'opencode/deepseek-v4.1-flash-free',
                'opencode/flint-40b-free',
                // suggestions exhausted: the (stale) catalog's first untried free id
                'opencode/big-pickle',
            ]);
        });

        it('marks the cached catalog stale, so the next picker request relists instead of serving it for hours', async () => {
            const relisted = ['opencode/big-pickle', 'opencode/mimo-v2.6-flash-free'];
            // Fresh: the cache answers and the spawner is not asked.
            let spawned = 0;
            const spawner = (): { file: string; args: string[] } => {
                spawned++;
                return fakeOpenCodeListing(relisted)();
            };
            expect((await prepareNativeAgentModels('opencode', { ownerLogin: 'octocat', spawner })).map(m => m.modelId)).to.deep.equal(STALE);
            expect(spawned).to.equal(0);

            suggestedFallbackModelIds('opencode', failure('mimo-v2.5-free'));
            expect((await prepareNativeAgentModels('opencode', { ownerLogin: 'octocat', spawner })).map(m => m.modelId)).to.deep.equal(relisted);
            expect(spawned).to.be.greaterThan(0);
        });

        it('leaves the catalog and the chain alone for a failure with no suggestions, and for other agents', async () => {
            expect(suggestedFallbackModelIds('opencode', 'ProviderModelNotFoundError: Model not found: opencode/x-free.')).to.deep.equal([]);
            expect(suggestedFallbackModelIds('codex', failure('x-free'))).to.deep.equal([]);
            let spawned = 0;
            const spawner = (): { file: string; args: string[] } => {
                spawned++;
                return fakeOpenCodeListing(['opencode/other-free'])();
            };
            expect((await prepareNativeAgentModels('opencode', { ownerLogin: 'octocat', spawner })).map(m => m.modelId)).to.deep.equal(STALE);
            expect(spawned).to.equal(0);
        });
    });

    it('with the live OpenCode catalog, the chain only proposes the models that catalog lists', async () => {
        const listed = ['opencode/big-pickle', 'opencode/hy4-flash-free', 'opencode/claude-opus-5-5'];
        await prepareNativeAgentModels('opencode', { ownerLogin: 'octocat', spawner: fakeOpenCodeListing(listed) });

        const discovered = discoveredFallbackModels('opencode', 'octocat');
        expect(discovered.map(model => model.modelId)).to.deep.equal(listed);

        const current = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/hy4-flash-free' };
        const chain = buildAgentModelFallbackChain('opencode', current, discovered);
        // The paid model the catalog lists is never a fallback, and beam-free (gone from the catalog) is never proposed.
        expect(chain.map(model => model.modelId)).to.deep.equal(['opencode/hy4-flash-free', 'opencode/big-pickle']);
    });
});
