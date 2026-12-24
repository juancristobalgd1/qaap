// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableImportJSDOM = enableJSDOM();
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { expect } from 'chai';
import type { QaapPullRequestStatus } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-pill';
import { QaapComposerPullRequestPill, type QaapComposerPullRequest } from './qaap-composer-pull-request-pill';
disableImportJSDOM();

describe('QaapComposerPullRequestPill', () => {

    let disable: () => void;
    let host: HTMLElement;
    let current: QaapComposerPullRequest | undefined;
    let done: string[];
    let pill: QaapComposerPullRequestPill;

    const status = (extra: Partial<QaapPullRequestStatus> = {}): QaapPullRequestStatus =>
        ({ owner: 'acme', repo: 'web', number: 12, url: 'https://github.com/acme/web/pull/12', stage: 'open', watching: true, canRetry: false, ...extra });
    const button = (): HTMLButtonElement | undefined => host.querySelector<HTMLButtonElement>('.qaap-pull-request-pill') ?? undefined;
    const items = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.qaap-composer-pill-menu-item')];
    const labels = (): (string | null)[] => items().map(item => item.querySelector('.qaap-composer-pill-menu-text')!.firstElementChild!.textContent);

    beforeEach(() => {
        disable = enableJSDOM();
        host = document.createElement('div');
        host.innerHTML = '<div class="theia-mobile-projects-sticky-composer-inner"><div class="theia-mobile-projects-sticky-composer-card"></div></div>';
        document.body.append(host);
        done = [];
        current = undefined;
        pill = new QaapComposerPullRequestPill({
            composers: () => [host, undefined], current: () => current,
            open: own => done.push(`open ${own.number}`), stop: id => done.push(`stop ${id}`), retry: id => done.push(`retry ${id}`), signIn: () => done.push('sign in'),
            setMergeWhenReady: (id, enabled) => done.push(`merge ${id} ${enabled}`),
        });
    });

    afterEach(() => {
        current = undefined;
        pill.render();
        disable();
    });

    it('offers to open one for this task or for every task of the project, instead of asking over the composer', () => {
        current = { chatId: 'c', create: { repository: 'acme/web', key: 'k', allow: async scope => { done.push(scope); } } };
        pill.render();
        expect(button()?.textContent).to.equal('Create PR');
        button()!.click();
        expect(labels()).to.deep.equal(['Only for this task', 'Always in this project']);
        items()[1].click();
        expect(done).to.deep.equal(['repository']);
        expect(items()).to.have.length(0);
    });

    it('becomes the pull request and follows it in place', () => {
        current = { chatId: 'c', status: status({ stage: 'checking' }) };
        pill.render();
        const node = button()!;
        expect(node.textContent).to.equal('#12 · Checking');
        current = { chatId: 'c', status: status({ stage: 'fixing', attempt: { current: 1, max: 3 } }) };
        pill.render();
        expect(button()).to.equal(node);
        expect(node.textContent).to.equal('#12 · Fixing 1/3');
        expect(node.dataset.stage).to.equal('fixing');
        current = { chatId: 'c' };
        pill.render();
        expect(button()).to.equal(undefined);
        expect(host.querySelector('.theia-mobile-sticky-composer-changes-pill-host')).to.equal(null);
    });

    it('has in its menu what can be done now', () => {
        current = { chatId: 'c', status: status({ stage: 'needs-you', canRetry: true }) };
        pill.render();
        button()!.click();
        expect(labels()).to.deep.equal(['View pull request', 'Try to fix it again', 'Stop watching']);
        items()[1].click();
        button()!.click();
        items()[2].click();
        button()!.click();
        items()[0].click();
        expect(done).to.deep.equal(['retry c', 'stop c', 'open 12']);
        current = { chatId: 'c', status: status({ stage: 'merged', watching: false }) };
        pill.render();
        button()!.click();
        expect(labels()).to.deep.equal(['View pull request']);
    });

    it('switches "Merge when ready" where Qaap may merge', () => {
        for (const enabled of [false, true]) {
            current = { chatId: 'c', status: status({ stage: 'checking', mergeWhenReady: enabled }) };
            pill.render();
            button()!.click();
            expect(labels()).to.deep.equal(['View pull request', 'Merge when ready', 'Stop watching']);
            expect(items()[1].getAttribute('aria-checked')).to.equal(String(enabled));
            items()[1].click();
        }
        expect(done).to.deep.equal(['merge c true', 'merge c false']);
    });

    it('closes the menu of an offer once it is a pull request, and that of another chat', () => {
        current = { chatId: 'c', create: { repository: 'acme/web', key: 'k', allow: async () => undefined } };
        pill.render();
        button()!.click();
        current = { chatId: 'c', status: status() };
        pill.render();
        expect(items()).to.have.length(0);
        button()!.click();
        current = { chatId: 'c', status: status({ repo: 'api' }) };
        pill.render();
        expect(items(), 'the same number in another repository').to.have.length(0);
        button()!.click();
        current = { chatId: 'd', status: status({ repo: 'api' }) };
        pill.render();
        expect(items()).to.have.length(0);
    });
});
