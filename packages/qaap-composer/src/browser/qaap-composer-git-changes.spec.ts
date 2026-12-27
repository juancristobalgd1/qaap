// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { fetchQaapProjectSessions } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { readComposerGitChanges } from './qaap-composer-git-changes';

describe('boot and conversation reads are not repeated', () => {
    const realFetch = globalThis.fetch;
    let requests: string[];

    beforeEach(() => {
        requests = [];
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            requests.push(String(input));
            await new Promise(resolve => setTimeout(resolve, 5));
            return new Response(JSON.stringify({ files: [{ path: 'a' }], sessions: [{ repoKey: 'github:o/r' }] }));
        }) as typeof fetch;
    });

    afterEach(() => globalThis.fetch = realFetch);

    it('sends one Changes request for the seven repaints of an opening conversation', async () => {
        const answers = await Promise.all(Array.from({ length: 7 }, () => readComposerGitChanges('/changes?root=a')));
        expect(requests).to.have.length(1);
        expect(answers.every(answer => answer.ok && answer.files.length === 1)).to.equal(true);
    });

    it('sends one project sessions request and gives each caller its own rows', async () => {
        const [first, second] = await Promise.all([fetchQaapProjectSessions(), fetchQaapProjectSessions()]);
        expect(requests).to.have.length(1);
        (first.sessions[0] as { repoKey: string }).repoKey = 'edited';
        expect(second.sessions[0].repoKey).to.equal('github:o/r');
    });
});
