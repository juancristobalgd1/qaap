// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapPluginCatalogEntryDTO } from '../common/qaap-plugin-types';
import {
    filterCatalogEntries,
    githubCommitUrl,
    groupCatalogEntriesBySection,
    shortSha,
    titleCaseCategory,
} from './qaap-plugins-catalog-view';

function entry(name: string, category?: string, keywords?: string[]): QaapPluginCatalogEntryDTO {
    return {
        id: `${name}@claude-plugins-official`,
        name,
        marketplace: 'claude-plugins-official',
        description: `${name} description`,
        category,
        keywords,
        installable: true,
    };
}

describe('qaap-plugins-catalog-view', () => {

    it('title-cases categories', () => {
        expect(titleCaseCategory('ai coding-tools')).to.equal('Ai Coding Tools');
        expect(titleCaseCategory('  ')).to.equal('');
    });

    it('groups by category: largest first, Other last, entries keep their order', () => {
        const sections = groupCatalogEntriesBySection([
            entry('a'),
            entry('b', 'testing'),
            entry('c', 'Testing'),
            entry('d', 'docs'),
            entry('e', 'docs'),
            entry('f', 'docs'),
        ]);
        expect(sections.map(section => section.title)).to.deep.equal(['Docs', 'Testing', 'Other']);
        expect(sections[1].entries.map(item => item.name)).to.deep.equal(['b', 'c']);
    });

    it('filters on name, description, category and keywords, case-insensitively', () => {
        const entries = [entry('lint-helper', 'quality', ['eslint']), entry('deploy', 'ops')];
        expect(filterCatalogEntries(entries, 'ESLINT').map(item => item.name)).to.deep.equal(['lint-helper']);
        expect(filterCatalogEntries(entries, 'ops').map(item => item.name)).to.deep.equal(['deploy']);
        expect(filterCatalogEntries(entries, '  ')).to.have.length(2);
    });

    it('builds a commit link only for an owner/repo source and a hex sha', () => {
        expect(githubCommitUrl('anthropics/claude-plugins-official@main', 'abcdef1234')).to.equal(
            'https://github.com/anthropics/claude-plugins-official/commit/abcdef1234',
        );
        expect(githubCommitUrl('https://github.com/acme/tools', 'abcdef1')).to.equal('https://github.com/acme/tools/commit/abcdef1');
        expect(githubCommitUrl('acme/tools', 'not-a-sha')).to.be.undefined;
        expect(githubCommitUrl('acme/tools', undefined)).to.be.undefined;
        expect(shortSha('abcdef1234567')).to.equal('abcdef1');
        expect(shortSha(undefined)).to.be.undefined;
    });
});
