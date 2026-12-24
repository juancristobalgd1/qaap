// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { ComposerPromptImproveCancelledError, ComposerPromptImproveTimeoutError } from '../common/qaap-composer-prompt-improve';
import { QaapComposerPromptImprover } from './qaap-composer-prompt-improver';

disableImportJSDOM();

describe('QaapComposerPromptImprover', () => {
    useSuiteJSDOM();

    const request = { prompt: 'write a test', agentId: 'qaiq' };

    it('rejects a cancelled request even if the backend later returns a result', async () => {
        let resolveBackend: (value: string) => void = () => undefined;
        class DeferredImprover extends QaapComposerPromptImprover {
            protected override async tryImproveViaBackend(): Promise<string> {
                return new Promise(resolve => { resolveBackend = resolve; });
            }
        }
        const improver = new DeferredImprover();
        const result = improver.improve(request);
        improver.cancelActive();
        resolveBackend('improved');
        try {
            await result;
            expect.fail('Expected cancellation');
        } catch (error) {
            expect(error).to.be.instanceOf(ComposerPromptImproveCancelledError);
        }
    });

    it('reports a timeout when the deadline fires before the backend responds', async () => {
        class NeverRespondsImprover extends QaapComposerPromptImprover {
            protected override getTimeoutMs(): number {
                return 0;
            }

            protected override async tryImproveViaBackend(): Promise<string> {
                return new Promise(() => undefined);
            }
        }
        try {
            await new NeverRespondsImprover().improve(request);
            expect.fail('Expected timeout');
        } catch (error) {
            expect(error).to.be.instanceOf(ComposerPromptImproveTimeoutError);
        }
    });

    it('rejects an empty backend response with the original message', async () => {
        const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
            ok: true,
            json: async () => ({ improved: '  ' }),
        } as Response);
        try {
            try {
                await new QaapComposerPromptImprover().improve(request);
                expect.fail('Expected an empty response error');
            } catch (error) {
                expect(error).to.be.instanceOf(Error);
                expect((error as Error).message).to.equal('Agent returned an empty prompt');
            }
        } finally {
            fetchStub.restore();
        }
    });
});
