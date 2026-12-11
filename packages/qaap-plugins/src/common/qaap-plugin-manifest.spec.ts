// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    normalizeQaapPluginRef,
    normalizeQaapPluginRelativePath,
    parseGithubRepositoryReference,
    parseQaapMarketplace,
    parseQaapPluginManifest,
    parseQaapPluginSource,
    readQaapPluginIds,
} from './qaap-plugin-manifest';

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('qaap-plugin-manifest', () => {

    describe('readQaapPluginIds', () => {
        it('returns undefined when there is no array or no valid entry', () => {
            expect(readQaapPluginIds(undefined)).to.equal(undefined);
            expect(readQaapPluginIds('demo@market')).to.equal(undefined);
            expect(readQaapPluginIds([42, '', '   ', 'no-marketplace', 'a@b@c', '../x@market'])).to.equal(undefined);
        });

        it('trims, deduplicates and keeps only name@marketplace shaped entries', () => {
            expect(readQaapPluginIds([' demo@market ', 'demo@market', 'Bad@market', 'other@market'])).to.deep.equal(['demo@market', 'other@market']);
        });

        it('caps the list at eight distinct ids', () => {
            const input = Array.from({ length: 12 }, (_, index) => `plugin-${index}@market`);
            expect(readQaapPluginIds(input)).to.deep.equal(input.slice(0, 8));
        });
    });

    describe('normalizeQaapPluginRelativePath', () => {
        it('accepts plain names and ./ prefixed paths, and normalizes them', () => {
            expect(normalizeQaapPluginRelativePath('./skills/')).to.equal('skills');
            expect(normalizeQaapPluginRelativePath('skills/a/./b')).to.equal('skills/a/b');
            expect(normalizeQaapPluginRelativePath('./')).to.equal('');
            expect(normalizeQaapPluginRelativePath('.')).to.equal('');
        });

        it('refuses absolute paths, escapes, backslash tricks, drive letters, home and hidden dotted names', () => {
            for (const bad of ['/etc/passwd', '../x', 'skills/../../x', './../x', 'a\\..\\b', 'C:/x', '~/x', '.claude/x', 'a\0b', 42, '']) {
                if (bad === '') {
                    expect(normalizeQaapPluginRelativePath(bad), 'empty string is the root').to.equal('');
                    continue;
                }
                expect(normalizeQaapPluginRelativePath(bad), String(bad)).to.equal(undefined);
            }
        });

        it('refuses overlong values', () => {
            expect(normalizeQaapPluginRelativePath('a'.repeat(513))).to.equal(undefined);
        });
    });

    describe('parseGithubRepositoryReference', () => {
        it('accepts owner/repo and github.com https URLs with optional .git and trailing slash', () => {
            expect(parseGithubRepositoryReference('anthropics/claude-plugins-official')).to.deep.equal({ repo: 'anthropics/claude-plugins-official' });
            expect(parseGithubRepositoryReference('https://github.com/o/r.git')).to.deep.equal({ repo: 'o/r' });
            expect(parseGithubRepositoryReference('https://github.com/o/r/')).to.deep.equal({ repo: 'o/r' });
        });

        it('refuses other hosts, http, credentials, ports, extra path segments and bad names', () => {
            for (const bad of [
                'https://gitlab.com/o/r', 'http://github.com/o/r', 'https://user@github.com/o/r',
                'https://github.com/o/r/tree/main', 'https://github.com.evil.com/o/r', 'o/r/x', '../r', 'o/..', 'o/.', '-o/r', 'owner/',
            ]) {
                expect(parseGithubRepositoryReference(bad), bad).to.equal(undefined);
            }
        });
    });

    describe('normalizeQaapPluginRef', () => {
        it('accepts branch, tag and sha shaped refs and refuses traversal or option-like values', () => {
            expect(normalizeQaapPluginRef('main')).to.equal('main');
            expect(normalizeQaapPluginRef('release/1.2.3')).to.equal('release/1.2.3');
            expect(normalizeQaapPluginRef('../main')).to.equal(undefined);
            expect(normalizeQaapPluginRef('--upload-pack=x')).to.equal(undefined);
            expect(normalizeQaapPluginRef('a b')).to.equal(undefined);
        });
    });

    describe('parseQaapPluginManifest', () => {
        it('reads a Claude Code style manifest with defaults for skills and commands', () => {
            const { value, errors } = parseQaapPluginManifest({
                name: 'demo-plugin', version: '1.0.0', description: 'Demo', author: { name: 'Ann' }, license: 'MIT', keywords: ['a', 2, 'b'],
            });
            expect(errors).to.deep.equal([]);
            expect(value?.name).to.equal('demo-plugin');
            expect(value?.author).to.equal('Ann');
            expect(value?.keywords).to.deep.equal(['a', 'b']);
            expect(value?.skillPaths).to.deep.equal(['skills']);
            expect(value?.commandPaths).to.deep.equal(['commands']);
            expect(value?.unsupportedComponents).to.deep.equal([]);
        });

        it('lists unsupported components instead of failing on them', () => {
            const { value } = parseQaapPluginManifest({
                name: 'demo', hooks: {}, mcpServers: {}, agents: './agents', lspServers: {}, bin: ['./bin/x'], settings: {}, ui: { surfaces: [] },
            });
            expect(value?.unsupportedComponents).to.deep.equal(['agents', 'hooks', 'mcpServers', 'lspServers', 'bin', 'settings', 'ui.surfaces']);
        });

        it('accepts skills as a path or a list of paths', () => {
            expect(parseQaapPluginManifest({ name: 'p', skills: './custom/' }).value?.skillPaths).to.deep.equal(['custom']);
            expect(parseQaapPluginManifest({ name: 'p', skills: ['./a', 'b'] }).value?.skillPaths).to.deep.equal(['a', 'b']);
        });

        it('refuses an invalid name, a non-object, and unsafe component paths', () => {
            expect(parseQaapPluginManifest({ name: 'Bad Name' }).value).to.equal(undefined);
            expect(parseQaapPluginManifest(['x']).errors).to.have.length(1);
            const escaping = parseQaapPluginManifest({ name: 'p', skills: '../../etc' });
            expect(escaping.value).to.equal(undefined);
            expect(escaping.errors[0]).to.contain('unsafe path');
            expect(parseQaapPluginManifest({ name: 'p', commands: 42 }).value).to.equal(undefined);
        });
    });

    describe('parseQaapMarketplace with the shapes of real marketplaces', () => {
        const marketplace = {
            name: 'mkt',
            owner: { name: 'Owner Org' },
            metadata: { description: 'Catalog', pluginRoot: './plugins' },
            plugins: [
                { name: 'local-one', source: './local-one', description: 'Local', version: '1.0.0' },
                { name: 'gh-repo', source: { source: 'github', repo: 'o/r', ref: 'v1', sha: SHA } },
                { name: 'gh-url', source: { source: 'url', url: 'https://github.com/o/r2.git' }, strict: false, skills: './skills' },
                { name: 'gh-subdir', source: { source: 'git-subdir', url: 'https://github.com/o/mono', path: 'packages/x' } },
                { name: 'npm-pkg', source: { source: 'npm', package: 'x' } },
                { name: 'other-git', source: { source: 'url', url: 'https://gitlab.com/o/r' } },
                { name: 'escape', source: '../../outside' },
                { name: 'bad-sha', source: { source: 'github', repo: 'o/r', sha: 'xyz' } },
                { source: './nameless' },
            ],
        };

        it('maps every source type and resolves relative sources against pluginRoot', () => {
            const { value, errors } = parseQaapMarketplace(marketplace);
            expect(errors).to.deep.equal([]);
            expect(value?.owner).to.equal('Owner Org');
            expect(value?.pluginRoot).to.equal('plugins');
            const sources = Object.fromEntries((value?.plugins ?? []).map(plugin => [plugin.name, plugin.source]));
            expect(sources['local-one']).to.deep.equal({ kind: 'relative', path: 'plugins/local-one' });
            expect(sources['gh-repo']).to.deep.equal({ kind: 'github', repo: 'o/r', ref: 'v1', sha: SHA, path: '' });
            expect(sources['gh-url']).to.deep.equal({ kind: 'github', repo: 'o/r2', ref: undefined, sha: undefined, path: '' });
            expect(sources['gh-subdir']).to.deep.equal({ kind: 'github', repo: 'o/mono', ref: undefined, sha: undefined, path: 'packages/x' });
            expect(sources['npm-pkg']).to.deep.equal({ kind: 'unsupported', type: 'npm' });
            expect(sources['other-git']).to.deep.equal({ kind: 'unsupported', type: 'url' });
        });

        it('keeps strict and manifest fields for strict:false entries and rejects malformed entries one by one', () => {
            const { value } = parseQaapMarketplace(marketplace);
            const byName = Object.fromEntries((value?.plugins ?? []).map(plugin => [plugin.name, plugin]));
            expect(byName['gh-url'].strict).to.equal(false);
            expect(byName['gh-url'].manifest).to.deep.equal({ skills: './skills' });
            expect(byName['local-one'].strict).to.equal(true);
            expect(Object.keys(byName)).to.not.include('escape');
            expect(Object.keys(byName)).to.not.include('bad-sha');
            expect(value?.rejected).to.have.length(3);
        });

        it('refuses a marketplace without a valid name, a plugins array, or a safe pluginRoot', () => {
            expect(parseQaapMarketplace({ name: 'Nope!', plugins: [] }).value).to.equal(undefined);
            expect(parseQaapMarketplace({ name: 'ok' }).value).to.equal(undefined);
            expect(parseQaapMarketplace({ name: 'ok', metadata: { pluginRoot: '../x' }, plugins: [] }).value).to.equal(undefined);
        });

        it('keeps only https icons', () => {
            const { value } = parseQaapMarketplace({
                name: 'icons',
                plugins: [
                    { name: 'a', source: './a', icon: 'https://example.com/a.png' },
                    { name: 'b', source: './b', icon: 'javascript:alert(1)' },
                ],
            });
            expect(value?.plugins.map(plugin => plugin.iconUrl)).to.deep.equal(['https://example.com/a.png', undefined]);
        });
    });

    describe('parseQaapPluginSource', () => {
        it('returns undefined for a github source without a repository', () => {
            expect(parseQaapPluginSource({ source: 'github' }, '')).to.equal(undefined);
        });
    });
});
