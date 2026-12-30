// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { qaapDescendantsByClass, qaapDirectChildByClass, qaapDirectChildrenByClass } from './qaap-transcript-dom-lookup';

disableImportJSDOM();

describe('transcript DOM lookups', () => {

    let restore: () => void;
    before(() => { restore = enableJSDOM(); });
    after(() => restore());

    it('find what the selectors they replace find, for any nesting', () => {
        for (let seed = 1; seed <= 200; seed++) {
            let state = seed;
            const next = (limit: number): number => {
                state = (state * 1103515245 + 12345) % 2147483648;
                return state % limit;
            };
            const root = document.createElement('div');
            const nodes: Element[] = [root];
            for (let index = 0; index < 25; index++) {
                const node = document.createElement('div');
                node.className = ['x', 'y', 'x y', '', 'xy'][next(5)];
                nodes[next(nodes.length)].append('text', node);
                nodes.push(node);
            }
            for (const host of nodes) {
                // Not `:scope > .x`: jsdom resolves `:scope` by the look of the host, so it also matches below its children.
                const direct = Array.from(host.querySelectorAll('.x')).filter(node => node.parentElement === host);
                expect(qaapDirectChildrenByClass(host, 'x')).to.deep.equal(direct);
                expect(qaapDirectChildByClass(host, 'x')).to.equal(direct[0]);
                expect(qaapDescendantsByClass(host, 'x')).to.deep.equal(Array.from(host.querySelectorAll('.x')));
            }
        }
    });

    it('return a snapshot, safe to remove from while iterating', () => {
        const root = document.createElement('div');
        root.innerHTML = '<p class="x"></p><p class="x"></p><p class="x"></p>';
        qaapDescendantsByClass(root, 'x').forEach(node => node.remove());
        expect(root.children).to.have.length(0);
    });
});
