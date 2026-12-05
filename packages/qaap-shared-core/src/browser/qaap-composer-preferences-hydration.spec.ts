// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    globalAgentModelStorageKey,
    readStoredAgentModel,
    setAgentModelStorageUserLogin,
    writeStoredAgentModel,
} from '../common/qaap-agent-model-selection';
import { readStoredAgent, SELECTED_AGENT_STORAGE_KEY, writeStoredAgent } from '../common/qaap-agent-task-client';
import {
    mergeQaapUserComposerPreferences,
    sanitizeQaapUserComposerPreferences,
} from '../common/qaap-user-composer-preferences';
import {
    applyQaapComposerPreferencesToLocalStorage,
    hydrateQaapComposerPreferencesOnce,
    resetQaapComposerPreferencesHydrationForTests,
} from './qaap-composer-preferences-hydration';

const luna = { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-5.6-luna' };
const pickle = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/big-pickle' };

describe('qaap composer preferences (account copy)', () => {
    const storage = new Map<string, string>();
    let previousWindow: unknown;

    beforeEach(() => {
        storage.clear();
        resetQaapComposerPreferencesHydrationForTests();
        setAgentModelStorageUserLogin(undefined);
        previousWindow = (global as { window?: unknown }).window;
        // No `fetch`: writes never reach the network from these specs.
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

    afterEach(() => {
        (global as { window?: unknown }).window = previousWindow;
    });

    it('keeps only a well-formed harness id and complete models', () => {
        expect(sanitizeQaapUserComposerPreferences({
            agentId: 'codex',
            models: { codex: luna, opencode: { provider: 'openai' }, 'no spaces allowed': pickle },
            other: 1,
        })).to.deep.equal({ agentId: 'codex', models: { codex: luna } });
        expect(sanitizeQaapUserComposerPreferences('nope')).to.deep.equal({});
        expect(sanitizeQaapUserComposerPreferences({ agentId: '<script>' })).to.deep.equal({});
    });

    it('lets a new harness replace the old one and merges models per harness', () => {
        expect(mergeQaapUserComposerPreferences(
            { agentId: 'opencode', models: { opencode: pickle } },
            { agentId: 'codex', models: { codex: luna } },
        )).to.deep.equal({ agentId: 'codex', models: { opencode: pickle, codex: luna } });
    });

    it('seeds a fresh browser with the account\'s harness and models', async () => {
        const changed = await hydrateQaapComposerPreferencesOnce(async () => ({ agentId: 'codex', models: { codex: luna } }));
        expect(changed).to.equal(true);
        // A project this browser never saw falls back to the global pick and the global model.
        expect(readStoredAgent('/workspace/repos/users/alice/o/dominiq')).to.equal('codex');
        expect(readStoredAgentModel('/workspace/repos/users/alice/o/dominiq', 'codex')).to.deep.equal(luna);
    });

    it('never overwrites a choice this browser already holds', () => {
        storage.set(SELECTED_AGENT_STORAGE_KEY, 'opencode');
        storage.set(globalAgentModelStorageKey('codex'), JSON.stringify({ ...pickle, userChosen: true }));
        expect(applyQaapComposerPreferencesToLocalStorage({ agentId: 'codex', models: { codex: luna } })).to.equal(false);
        expect(storage.get(SELECTED_AGENT_STORAGE_KEY)).to.equal('opencode');
    });

    it('records an explicit model pick as the harness\'s global fallback for other projects', () => {
        writeStoredAgent('/repo/a', 'codex');
        writeStoredAgentModel('/repo/a', 'codex', luna);
        expect(readStoredAgentModel('/repo/b', 'codex')).to.deep.equal(luna);
    });

    it('lets QAIQ fall back to the account\'s global model when a project has no legacy pick', () => {
        const qaiqModel = { provider: 'openrouter' as const, vendor: 'openrouter', modelId: 'anthropic/claude-sonnet-5.5' };
        applyQaapComposerPreferencesToLocalStorage({ models: { qaiq: qaiqModel } });
        expect(readStoredAgentModel('/repo/new', 'qaiq')).to.deep.equal(qaiqModel);
    });

    it('runs the account read once per page', async () => {
        let reads = 0;
        const fetchPreferences = async (): Promise<{ agentId: string }> => { reads++; return { agentId: 'codex' }; };
        await hydrateQaapComposerPreferencesOnce(fetchPreferences);
        await hydrateQaapComposerPreferencesOnce(fetchPreferences);
        expect(reads).to.equal(1);
    });
});
