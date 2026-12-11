// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import { slideTextRanges } from './office-slide-find';

describe('slide text search', () => {
    let disableJSDOM: () => void;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM();
    });

    beforeEach(() => {
        document.body.innerHTML = '';
    });

    function slide(html: string): HTMLElement {
        const host = document.createElement('div');
        host.innerHTML = html;
        document.body.append(host);
        return host;
    }

    it('finds matches across text runs with different formatting', () => {
        const host = slide('<p><span>Arq</span><b>uitectura</b> de agentes</p><p>Arquitectura otra vez</p>');
        const ranges = slideTextRanges(host, 'arquitectura', 10);
        expect(ranges.map(range => range.toString())).to.deep.equal(['Arquitectura', 'Arquitectura']);
    });

    it('is case-insensitive and treats regular expression characters literally', () => {
        const host = slide('<p>Precio (USD) 3.5 y 35</p>');
        expect(slideTextRanges(host, '(usd)', 10).map(range => range.toString())).to.deep.equal(['(USD)']);
        expect(slideTextRanges(host, '3.5', 10).map(range => range.toString())).to.deep.equal(['3.5']);
    });

    it('stops at the limit', () => {
        const host = slide('<p>a a a a a</p>');
        expect(slideTextRanges(host, 'a', 2)).to.have.length(2);
    });

    it('returns nothing for a query without matches', () => {
        const host = slide('<p>Hola</p>');
        expect(slideTextRanges(host, 'adiós', 10)).to.deep.equal([]);
    });
});
