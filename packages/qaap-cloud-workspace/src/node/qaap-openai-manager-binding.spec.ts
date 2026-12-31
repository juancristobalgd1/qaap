// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { ILogger } from '@theia/core/lib/common/logger';
import { MockLogger } from '@theia/core/lib/common/test/mock-logger';
import { ModelDiscoveryFetcher } from '@theia/ai-core/lib/node/model-discovery-fetcher';
import { Container, ContainerModule } from '@theia/core/shared/inversify';
import { LanguageModelRegistry } from '@theia/ai-core';
import { OpenAiModelUtils } from '@theia/ai-openai/lib/node/openai-model-utils';
import { OpenAiResponseApiUtils } from '@theia/ai-openai/lib/node/openai-response-api-utils';
import { OpenAiLanguageModelFactory } from '@theia/ai-openai/lib/node/openai-language-model';
import { OpenAiLanguageModelsManagerImpl } from '@theia/ai-openai/lib/node/openai-language-models-manager-impl';
import { QaapOpenAiLanguageModelsManagerImpl } from './qaap-openai-language-models-manager';
import { QaapSecretPlaceholderResolver } from './qaap-secret-placeholder-resolver';
import { bindQaapSecretPlaceholderResolver, qaapOpenAiConnectionModule } from './qaap-openai-manager-binding';

describe('qaap OpenAI manager binding (same code as the backend module)', () => {

    /** Upstream ai-openai binds the impl in a connection scope; its heavy collaborators are stubbed. */
    const upstreamLikeModule = new ContainerModule(bind => {
        bind(LanguageModelRegistry).toConstantValue({} as LanguageModelRegistry);
        bind(ILogger).to(MockLogger);
        bind(ModelDiscoveryFetcher).toConstantValue({} as ModelDiscoveryFetcher);
        bind(OpenAiModelUtils).toConstantValue({} as OpenAiModelUtils);
        bind(OpenAiResponseApiUtils).toConstantValue({} as OpenAiResponseApiUtils);
        bind(OpenAiLanguageModelFactory).toConstantValue(() => ({} as ReturnType<OpenAiLanguageModelFactory>));
        bind(OpenAiLanguageModelsManagerImpl).toSelf().inSingletonScope();
    });

    it('resolves the rebound manager synchronously with the placeholder resolver injected', () => {
        const container = new Container({ defaultScope: 'Singleton' });
        container.load(upstreamLikeModule);
        bindQaapSecretPlaceholderResolver(container.bind.bind(container));
        container.load(qaapOpenAiConnectionModule);

        const manager = container.get(OpenAiLanguageModelsManagerImpl);
        expect(manager).to.be.instanceOf(QaapOpenAiLanguageModelsManagerImpl);
        expect((manager as unknown as { secretResolver: unknown }).secretResolver).to.be.instanceOf(QaapSecretPlaceholderResolver);
    });
});
