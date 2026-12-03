// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildAgentModelFallbackChain } from '../common/qaap-agent-model-fallback';
import { discoveredFallbackModels } from './qaap-agent-model-fallback-candidates';
import {
    forgetNativeModelMemoryForTests,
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
