// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { QAAP_GIT_PUSH_PULL_REQUEST_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { pushAndCreateQaapPullRequest } from './qaap-git-push-pull-request';

interface ShownToast {
    readonly message: string;
    readonly options: MobileSnackbar.ShowOptions;
}

/**
 * "Push & create PR" used to call `pr.pushAndCreate`, a command no Work Hub package registers, so the toast vanished
 * and nothing reached GitHub (prod QA, Dec 2026). It now calls the backend route and always reports the outcome.
 */
describe('pushAndCreateQaapPullRequest', () => {
    let originalFetch: typeof fetch;
    let originalShow: typeof MobileSnackbar.show;
    let toasts: ShownToast[];
    let requests: Array<{ url: string; init?: RequestInit }>;
    let nextResponse: { ok: boolean; status: number; body: unknown };

    beforeEach(() => {
        toasts = [];
        requests = [];
        originalFetch = globalThis.fetch;
        originalShow = MobileSnackbar.show;
        (MobileSnackbar as unknown as { show: typeof MobileSnackbar.show }).show = (message: string, options: MobileSnackbar.ShowOptions = {}) => {
            toasts.push({ message, options });
        };
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            requests.push({ url: String(input), init });
            const text = JSON.stringify(nextResponse.body);
            return {
                ok: nextResponse.ok,
                status: nextResponse.status,
                statusText: '',
                json: async () => nextResponse.body,
                text: async () => text,
            } as Response;
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        (MobileSnackbar as unknown as { show: typeof MobileSnackbar.show }).show = originalShow;
    });

    it('posts the root and conversation to the push-pull-request route, then offers Open PR', async () => {
        nextResponse = {
            ok: true,
            status: 200,
            body: { ok: true, owner: 'octo', repo: 'demo', branch: 'feat/x', base: 'main', number: 12, url: 'https://github.com/octo/demo/pull/12', title: 'T' },
        };
        const opened: string[] = [];
        const result = await pushAndCreateQaapPullRequest('/repos/users/alice/octo/demo', 'conv-1', url => opened.push(url));

        expect(requests).to.have.length(1);
        expect(requests[0].url).to.equal(QAAP_GIT_PUSH_PULL_REQUEST_API_PATH);
        expect(requests[0].init?.method).to.equal('POST');
        expect(JSON.parse(String(requests[0].init?.body))).to.deep.equal({ root: '/repos/users/alice/octo/demo', conversationId: 'conv-1' });
        expect(result?.number).to.equal(12);

        expect(toasts.map(toast => toast.options.kind)).to.deep.equal(['loading', 'success']);
        expect(toasts[0].options.duration).to.equal(0);
        const success = toasts[1];
        expect(success.message).to.contain('#12');
        expect(success.options.actionLabel).to.equal('Open PR');
        success.options.onAction!();
        expect(opened).to.deep.equal(['https://github.com/octo/demo/pull/12']);
    });

    it('shows the server message when the route refuses (no GitHub repository)', async () => {
        nextResponse = {
            ok: false,
            status: 422,
            body: { error: 'This project is not connected to a GitHub repository. Publish it to GitHub first, then create the pull request.' },
        };
        const result = await pushAndCreateQaapPullRequest('/repos/users/alice/local/app', undefined, () => undefined);

        expect(result).to.equal(undefined);
        expect(JSON.parse(String(requests[0].init?.body))).to.deep.equal({ root: '/repos/users/alice/local/app' });
        expect(toasts.map(toast => toast.options.kind)).to.deep.equal(['loading', 'warning']);
        expect(toasts[1].message).to.contain('not connected to a GitHub repository');
        expect(toasts[1].options.actionLabel).to.equal(undefined);
    });

    it('sends draft only when asked, and announces the new pull request as a draft', async () => {
        nextResponse = {
            ok: true,
            status: 200,
            body: { ok: true, owner: 'octo', repo: 'demo', branch: 'feat/x', base: 'main', number: 12, url: 'https://github.com/octo/demo/pull/12', title: 'T', draft: true },
        };
        await pushAndCreateQaapPullRequest('/repos/users/alice/octo/demo', 'conv-1', () => undefined, { draft: true });

        expect(JSON.parse(String(requests[0].init?.body))).to.deep.equal({ root: '/repos/users/alice/octo/demo', conversationId: 'conv-1', draft: true });
        expect(toasts[1].options.kind).to.equal('success');
        expect(toasts[1].message).to.equal('Draft pull request #12 opened on octo/demo');
    });

    it('sends no draft flag for a normal request, and keeps the normal announcement', async () => {
        nextResponse = {
            ok: true,
            status: 200,
            body: { ok: true, owner: 'octo', repo: 'demo', branch: 'feat/x', base: 'main', number: 12, url: 'https://github.com/octo/demo/pull/12', title: 'T' },
        };
        await pushAndCreateQaapPullRequest('/repos/users/alice/octo/demo', 'conv-1', () => undefined, { draft: false });

        expect(JSON.parse(String(requests[0].init?.body))).to.deep.equal({ root: '/repos/users/alice/octo/demo', conversationId: 'conv-1' });
        expect(toasts[1].message).to.equal('Pull request #12 opened on octo/demo');
    });

    it('reports a network failure instead of vanishing', async () => {
        globalThis.fetch = (async () => { throw new Error('Failed to fetch'); }) as typeof fetch;
        const result = await pushAndCreateQaapPullRequest('/repos/users/alice/octo/demo', 'conv-1', () => undefined);

        expect(result).to.equal(undefined);
        expect(toasts.map(toast => toast.options.kind)).to.deep.equal(['loading', 'warning']);
        expect(toasts[1].message).to.not.equal('');
    });
});
