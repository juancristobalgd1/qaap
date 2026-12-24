// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as markdownit from '@theia/core/shared/markdown-it';
import { withoutFileNameLinks } from './qaap-markdown-file-names';

describe('withoutFileNameLinks', () => {

    const links = (text: string): string[] => [...withoutFileNameLinks(markdownit({ linkify: true })).render(text).matchAll(/href="([^"]*)"/g)].map(match => match[1]);

    it('leaves the names of files as text', () => {
        expect(links('Write WELCOME.md, run build.sh and read main.py, lib.rs or docs/guide.md.')).to.deep.equal([]);
    });

    it('still links addresses, with their scheme or without, and what the author linked', () => {
        expect(links('See example.com, example.org/x.md, https://hackmd.md, http://docs.rs, <http://perl.pl>, [the guide](guide.md) and [docs](http://docs.rs)')).to.deep.equal([
            'http://example.com', 'http://example.org/x.md', 'https://hackmd.md', 'http://docs.rs', 'http://perl.pl', 'guide.md', 'http://docs.rs']);
        expect(links('[x](javascript:alert(1))')).to.deep.equal([]);
    });
});
