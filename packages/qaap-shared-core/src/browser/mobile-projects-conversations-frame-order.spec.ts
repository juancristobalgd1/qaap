// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import type { MobileProjectsConversationsContext } from './mobile-projects-conversations-context';
import type { ConversationMessageDeltaEvent } from './mobile-projects-conversations';

/** Frames of a conversation apply in arrival order, so one that never comes out must not hold back the rest. */
describe('live frame order', () => {
    let disableJSDOM: (() => void) | undefined;
    let streaming: typeof import('./mobile-projects-conversations-streaming');
    const scope = globalThis as unknown as { DecompressionStream: unknown };
    let originalDecompressionStream: unknown;
    let clock: sinon.SinonFakeTimers;

    before(() => {
        disableJSDOM = enableJSDOM();
        streaming = require('./mobile-projects-conversations-streaming');
    });
    after(() => disableJSDOM?.());

    beforeEach(() => {
        originalDecompressionStream = scope.DecompressionStream;
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
        clock.restore();
        scope.DecompressionStream = originalDecompressionStream;
    });

    function context(applied: string[]): MobileProjectsConversationsContext {
        return {
            recordClientStreamMetrics: () => undefined,
            onDidReceiveMessageEmitter: {
                fire: (event: ConversationMessageDeltaEvent) => applied.push(event.delta.kind === 'append_content' ? event.delta.text : event.delta.kind),
            },
            refreshSummaryFromLiveDelta: () => undefined,
        } as unknown as MobileProjectsConversationsContext;
    }

    const frame = (text: string, textEncoding?: 'deflate-base64'): ConversationMessageDeltaEvent => ({
        type: 'message_delta', conversationId: 'a', cwd: '/w', messageId: 'm',
        delta: { kind: 'append_content', messageId: 'm', text, textEncoding },
    });

    for (const [name, stream] of [
        ['never settles', class { readonly writable = new WritableStream({ write: () => new Promise<void>(() => undefined) }); readonly readable = new ReadableStream(); }],
        ['throws', class { constructor() { throw new Error('no decompression'); } }],
    ] as const) {
        it(`applies the frames behind one whose decompression ${name}`, async () => {
            scope.DecompressionStream = stream;
            const applied: string[] = [];
            const ctx = context(applied);
            const first = streaming.dispatchLiveMessageDeltaExtracted(ctx, frame('AAAA', 'deflate-base64'));
            const second = streaming.dispatchLiveMessageDeltaExtracted(ctx, frame('two'));
            await clock.tickAsync(streaming.LIVE_FRAME_EXPANSION_TIMEOUT_MS);
            await Promise.all([first, second]);
            expect(applied).to.deep.equal(['two']);
            expect(clock.countTimers(), 'no timer left behind').to.equal(0);
        });
    }
});
