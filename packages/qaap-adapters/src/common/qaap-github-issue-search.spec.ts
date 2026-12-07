// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    buildGithubIssueSearchQueries,
    buildGithubIssueSearchQuery,
    githubIssueSortParams,
    mergeGithubIssueSummaries,
    parseGithubIssueInvolvementFilter,
    parseGithubIssueSort,
    parseGithubIssueStateFilter,
    sanitizeGithubIssueSearchText,
} from './qaap-github-issue-search';
import { GITHUB_SEARCH_QUERY_MAX_LENGTH } from './qaap-github-pull-request-search';

describe('qaap-github-issue-search', () => {
    it('parses filters and sort with safe defaults', () => {
        expect(parseGithubIssueStateFilter('closed')).to.equal('closed');
        expect(parseGithubIssueStateFilter('all')).to.equal('all');
        expect(parseGithubIssueStateFilter('bogus')).to.equal('open');

        expect(parseGithubIssueInvolvementFilter('assigned')).to.equal('assigned');
        expect(parseGithubIssueInvolvementFilter('created')).to.equal('created');
        expect(parseGithubIssueInvolvementFilter('mentioned')).to.equal('mentioned');
        expect(parseGithubIssueInvolvementFilter('other')).to.equal('all');

        expect(parseGithubIssueSort('newest')).to.equal('newest');
        expect(parseGithubIssueSort('oldest')).to.equal('oldest');
        expect(parseGithubIssueSort('comments')).to.equal('comments');
        expect(parseGithubIssueSort('unknown')).to.equal('updated');

        expect(githubIssueSortParams('updated')).to.deep.equal({ sort: 'updated', order: 'desc' });
        expect(githubIssueSortParams('newest')).to.deep.equal({ sort: 'created', order: 'desc' });
        expect(githubIssueSortParams('oldest')).to.deep.equal({ sort: 'created', order: 'asc' });
        expect(githubIssueSortParams('comments')).to.deep.equal({ sort: 'comments', order: 'desc' });
    });

    it('builds scoped issue search queries for repositories, involvement, label, and text', () => {
        expect(buildGithubIssueSearchQuery({
            login: 'octocat',
            state: 'open',
            repositories: ['acme/app', 'acme/api', 'ACME/APP', 'bad repo'],
        })).to.equal('is:issue is:open repo:acme/app repo:acme/api');

        expect(buildGithubIssueSearchQuery({
            login: 'octocat',
            state: 'closed',
            involvement: 'assigned',
            repositories: ['acme/app'],
            label: 'good first issue',
            search: 'login   crash\nnow',
        })).to.equal('is:issue is:closed assignee:octocat label:"good first issue" repo:acme/app login crash now');

        expect(buildGithubIssueSearchQuery({
            login: 'octocat',
            state: 'all',
            involvement: 'all',
        })).to.equal('is:issue involves:octocat');
    });

    it('never builds an unscoped query when login and repositories are both missing or invalid', () => {
        expect(buildGithubIssueSearchQuery({ state: 'open' })).to.equal(undefined);
        expect(buildGithubIssueSearchQuery({ login: 'bad login', state: 'open', repositories: ['not-a-repo'] })).to.equal(undefined);
    });

    it('splits many repositories across bounded 256-character queries without dropping any project', () => {
        const manyRepos = Array.from({ length: 20 }, (_, i) => `organization-name/repository-project-${i}`);
        const queries = buildGithubIssueSearchQueries({
            login: 'octocat',
            state: 'open',
            repositories: manyRepos,
            search: 'memory leak',
        });
        expect(queries.length).to.be.greaterThan(1);
        for (const query of queries) {
            expect(query.length).to.be.at.most(GITHUB_SEARCH_QUERY_MAX_LENGTH);
            expect(query).to.include('memory leak');
        }
        const combined = queries.join(' ');
        for (const repo of manyRepos) {
            expect(combined).to.include(`repo:${repo}`);
        }
        expect(sanitizeGithubIssueSearchText('  hello\r\n\tworld  ')).to.equal('hello world');
    });

    it('merges and sorts chunked issue results without duplicates', () => {
        const make = (repo: string, number: number, updatedAt: string, comments: number) => ({
            owner: 'acme',
            repo,
            number,
            title: `${repo}#${number}`,
            state: 'open' as const,
            author: 'octocat',
            labels: [],
            assignees: [],
            comments,
            htmlUrl: `https://github.com/acme/${repo}/issues/${number}`,
            createdAt: updatedAt,
            updatedAt,
        });
        const a = make('web', 1, '2026-10-01T00:00:00Z', 5);
        const b = make('api', 2, '2026-10-03T00:00:00Z', 1);
        const c = make('api', 3, '2026-10-02T00:00:00Z', 9);
        expect(mergeGithubIssueSummaries([[a, c], [b, a]], 'updated').map(i => i.title)).to.deep.equal(['api#2', 'api#3', 'web#1']);
        expect(mergeGithubIssueSummaries([[a, c], [b]], 'comments').map(i => i.title)).to.deep.equal(['api#3', 'web#1', 'api#2']);
        expect(mergeGithubIssueSummaries([[a, c], [b]], 'oldest').map(i => i.title)).to.deep.equal(['web#1', 'api#3', 'api#2']);
    });
});
