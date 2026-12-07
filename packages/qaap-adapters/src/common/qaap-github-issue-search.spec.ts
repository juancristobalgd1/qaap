// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    buildGithubIssueSearchQuery,
    githubIssueSortParams,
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

    it('keeps queries within GitHub 256-character cap even with many repositories', () => {
        const manyRepos = Array.from({ length: 20 }, (_, i) => `organization-name/repository-project-${i}`);
        const query = buildGithubIssueSearchQuery({
            login: 'octocat',
            state: 'open',
            repositories: manyRepos,
            search: 'memory leak',
        });
        expect(query).to.be.a('string');
        expect(query!.length).to.be.at.most(GITHUB_SEARCH_QUERY_MAX_LENGTH);
        expect(query).to.include('repo:organization-name/repository-project-0');
        expect(query).to.include('memory leak');
        expect(sanitizeGithubIssueSearchText('  hello\r\n\tworld  ')).to.equal('hello world');
    });
});
