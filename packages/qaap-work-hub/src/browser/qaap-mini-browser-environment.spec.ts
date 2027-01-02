// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { EnvVariable, EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QaapFileLocationMapper, QaapMiniBrowserEnvironment } from './qaap-mini-browser-environment';

describe('QaapMiniBrowserEnvironment', () => {

    useSuiteJSDOM();

    function createEnv(getValue: EnvVariablesServer['getValue']): QaapMiniBrowserEnvironment {
        const env = new QaapMiniBrowserEnvironment();
        (env as unknown as { environment: Partial<EnvVariablesServer> }).environment = { getValue };
        (env as unknown as { init(): void }).init();
        return env;
    }

    it('resolves onStart immediately without waiting for the backend env RPC', async () => {
        let resolveValue: ((v: EnvVariable | undefined) => void) | undefined;
        const env = createEnv(() => new Promise(resolve => { resolveValue = resolve; }));

        let settled = false;
        await env.onStart().then(() => { settled = true; });
        expect(settled).to.equal(true);
        expect(env.hostPattern).to.equal(undefined);

        resolveValue?.({ name: 'THEIA_MINI_BROWSER_HOST_PATTERN', value: '{{hostname}}' });
        expect(await env.hostPatternPromise).to.equal('{{hostname}}');
        expect(env.hostPattern).to.equal('{{hostname}}');
    });

    it('awaits hostPatternPromise in QaapFileLocationMapper before mapping file:// URIs', async () => {
        let resolveValue: ((v: EnvVariable | undefined) => void) | undefined;
        const env = createEnv(() => new Promise(resolve => { resolveValue = resolve; }));
        (env as unknown as { getDefaultHostname(): string }).getDefaultHostname = () => 'staging.qaaq.dev';

        const mapper = new QaapFileLocationMapper();
        (mapper as unknown as { miniBrowserEnvironment: QaapMiniBrowserEnvironment }).miniBrowserEnvironment = env;

        expect(mapper.canHandle('file:///tmp/demo.html')).to.equal(2);
        expect(mapper.canHandle('https://example.com')).to.equal(0);

        const mappedPromise = mapper.map('file:///tmp/demo.html');
        let resolved = false;
        mappedPromise.then(() => { resolved = true; }, () => undefined);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(resolved).to.equal(false);

        resolveValue?.({ name: 'THEIA_MINI_BROWSER_HOST_PATTERN', value: '{{hostname}}' });
        const mapped = await mappedPromise;
        expect(mapped).to.contain('staging.qaaq.dev');
        expect(mapped).to.contain('/mini-browser/tmp/demo.html');
    });
});
