// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { classifyQaapMarketplaceSource, isAbsoluteLocalPath } from './qaap-marketplace-source';

describe('classifyQaapMarketplaceSource', () => {

    it('accepts owner/repo and the GitHub URL forms, with an optional ref', () => {
        expect(classifyQaapMarketplaceSource('acme/tools')).to.deep.equal({ kind: 'github', repo: 'acme/tools' });
        expect(classifyQaapMarketplaceSource('  acme/tools  ')).to.deep.equal({ kind: 'github', repo: 'acme/tools' });
        expect(classifyQaapMarketplaceSource('https://github.com/acme/tools')).to.deep.equal({ kind: 'github', repo: 'acme/tools' });
        expect(classifyQaapMarketplaceSource('https://github.com/acme/tools/')).to.deep.equal({ kind: 'github', repo: 'acme/tools' });
        expect(classifyQaapMarketplaceSource('https://github.com/acme/tools.git')).to.deep.equal({ kind: 'github', repo: 'acme/tools' });
        expect(classifyQaapMarketplaceSource('github.com/acme/tools')).to.deep.equal({ kind: 'github', repo: 'acme/tools' });
    });

    it('reads a ref written as #ref or @ref', () => {
        expect(classifyQaapMarketplaceSource('acme/tools#v1.2')).to.deep.equal({ kind: 'github', repo: 'acme/tools', ref: 'v1.2' });
        expect(classifyQaapMarketplaceSource('acme/tools@main')).to.deep.equal({ kind: 'github', repo: 'acme/tools', ref: 'main' });
        expect(classifyQaapMarketplaceSource('https://github.com/acme/tools.git#release/2')).to.deep.equal({
            kind: 'github', repo: 'acme/tools', ref: 'release/2',
        });
    });

    it('refuses a ref that is not a plain ref', () => {
        expect(classifyQaapMarketplaceSource('acme/tools@-bad')).to.equal('invalid-input');
        expect(classifyQaapMarketplaceSource('acme/tools@a..b')).to.equal('invalid-input');
    });

    it('reports other git hosts as unsupported', () => {
        expect(classifyQaapMarketplaceSource('https://gitlab.com/acme/tools')).to.equal('unsupported-host');
        expect(classifyQaapMarketplaceSource('https://bitbucket.org/acme/tools')).to.equal('unsupported-host');
        expect(classifyQaapMarketplaceSource('git@github.com:acme/tools.git')).to.equal('unsupported-host');
        expect(classifyQaapMarketplaceSource('gitlab.com/acme/tools')).to.equal('unsupported-host');
        expect(classifyQaapMarketplaceSource('https://github.com/acme/tools/tree/main')).to.equal('unsupported-host');
    });

    it('classifies absolute POSIX, Windows and UNC paths as directories', () => {
        expect(classifyQaapMarketplaceSource('/Users/me/plugins')).to.deep.equal({ kind: 'directory', path: '/Users/me/plugins' });
        expect(classifyQaapMarketplaceSource('/Users/me/plugins/.claude-plugin/marketplace.json')).to.deep.equal({
            kind: 'directory', path: '/Users/me/plugins/.claude-plugin/marketplace.json',
        });
        expect(classifyQaapMarketplaceSource('C:\\Work\\plugins')).to.deep.equal({ kind: 'directory', path: 'C:\\Work\\plugins' });
        expect(classifyQaapMarketplaceSource('\\\\server\\share\\plugins')).to.deep.equal({ kind: 'directory', path: '\\\\server\\share\\plugins' });
    });

    it('refuses relative paths and empty or NUL input', () => {
        expect(classifyQaapMarketplaceSource('./plugins')).to.equal('relative-path');
        expect(classifyQaapMarketplaceSource('../plugins')).to.equal('relative-path');
        expect(classifyQaapMarketplaceSource('~/plugins')).to.equal('relative-path');
        expect(classifyQaapMarketplaceSource('')).to.equal('invalid-input');
        expect(classifyQaapMarketplaceSource('   ')).to.equal('invalid-input');
        expect(classifyQaapMarketplaceSource('/tmp/a\0b')).to.equal('invalid-input');
        expect(classifyQaapMarketplaceSource('justaword')).to.equal('invalid-input');
    });

    it('recognizes absolute local paths', () => {
        expect(isAbsoluteLocalPath('/x')).to.equal(true);
        expect(isAbsoluteLocalPath('D:/x')).to.equal(true);
        expect(isAbsoluteLocalPath('x/y')).to.equal(false);
    });
});
