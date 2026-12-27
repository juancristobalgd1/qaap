// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { expandAgentMessageWireDelta } from './qaap-agent-message-wire-compress';

/** Compressed live frames must come out: a decompression that never settles stalls the whole stream. */
describe('expandAgentMessageWireDelta with large payloads', () => {

    async function deflate(text: string): Promise<string> {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const stream = new (globalThis as any).CompressionStream('deflate-raw');
        const writer = stream.writable.getWriter();
        const [output] = await Promise.all([new Response(stream.readable).arrayBuffer(), writer.write(new TextEncoder().encode(text)), writer.close()]);
        return Buffer.from(output).toString('base64');
    }

    it('inflates an output larger than the stream buffers', async () => {
        const text = 'line of tool output\n'.repeat(60_000);
        const delta = await expandAgentMessageWireDelta({
            kind: 'patch_trace_event', messageId: 'a1', eventId: 'e1',
            resultAppend: await deflate(text), resultAppendEncoding: 'deflate-base64', resultBaseLength: 0,
        });
        expect(delta.kind === 'patch_trace_event' && delta.resultAppend).to.equal(text);
    });

    it('rejects a corrupt payload', async () => {
        const failure = await expandAgentMessageWireDelta({
            kind: 'append_content', messageId: 'a1', text: Buffer.from('not deflate at all').toString('base64'), textEncoding: 'deflate-base64',
        }).then(() => undefined, (error: unknown) => error);
        expect(failure).to.not.equal(undefined);
    });
});
