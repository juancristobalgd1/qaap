// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { applyStickyComposerToken, filterTokenOptions } from './qaap-sticky-composer-mention';
import { QaapComposerInlineTokens } from './qaap-composer-inline-tokens';
import { buildStickyComposerPullRequestOptions, STICKY_COMPOSER_PULL_REQUEST_LIMIT } from './qaap-sticky-composer-pull-request-options';

describe('qaap-sticky-composer-pull-request-options', () => {

    const ready = buildStickyComposerPullRequestOptions({
        kind: 'ready',
        pullRequests: [
            { number: 683, title: 'feat(work-hub): Automations', state: 'merged' },
            { number: 687, title: 'feat(preview): auto-open right Browser panel', state: 'open' },
            { number: 679, title: 'fix(external-tasks): tell the issue', state: 'closed' },
        ],
    });

    it('lists pull requests newest first as `#number` with the title beside it', () => {
        expect(ready.map(option => [option.label, option.description, option.pullRequestState])).to.deep.equal([
            ['#687', 'feat(preview): auto-open right Browser panel', 'open'],
            ['#683', 'feat(work-hub): Automations', 'merged'],
            ['#679', 'fix(external-tasks): tell the issue', 'closed'],
        ]);
        expect(ready.every(option => option.trigger === '#' && !option.disabled)).to.equal(true);
    });

    it('inserts `#687 ` into the draft, with room for its icon', () => {
        const applied = applyStickyComposerToken('look at #68', 'look at #68'.length, ready[0]);
        const expected = `look at ${QaapComposerInlineTokens.pullRequestText(687)} `;
        expect(applied.value).to.equal(expected);
        expect(applied.caret).to.equal(expected.length);
        expect(QaapComposerInlineTokens.toSentDraft(applied.value).text).to.equal('look at #687');
    });

    it('filters by number prefix and by any part of the title', () => {
        expect(filterTokenOptions(ready, '68').map(option => option.label)).to.deep.equal(['#687', '#683']);
        expect(filterTokenOptions(ready, 'automations').map(option => option.label)).to.deep.equal(['#683']);
        expect(filterTokenOptions(ready, 'browser').map(option => option.label)).to.deep.equal(['#687']);
        expect(filterTokenOptions(ready, 'nothing-matches')).to.deep.equal([]);
    });

    it('caps the list at the most recent pull requests', () => {
        const many = buildStickyComposerPullRequestOptions({
            kind: 'ready',
            pullRequests: Array.from({ length: 50 }, (_, index) => ({ number: index + 1, title: `PR ${index + 1}` })),
        });
        expect(many).to.have.length(STICKY_COMPOSER_PULL_REQUEST_LIMIT);
        expect(many[0].label).to.equal('#50');
    });

    it('answers one disabled row that says why when there is nothing to pick, whatever the query', () => {
        const rows = {
            noRepository: buildStickyComposerPullRequestOptions({ kind: 'no-repository' }),
            loading: buildStickyComposerPullRequestOptions({ kind: 'loading' }),
            signedOut: buildStickyComposerPullRequestOptions({ kind: 'signed-out' }),
            empty: buildStickyComposerPullRequestOptions({ kind: 'ready', pullRequests: [] }),
            error: buildStickyComposerPullRequestOptions({ kind: 'error', message: 'GitHub is down' }),
        };
        expect(Object.values(rows).map(options => [options.length, options[0].disabled])).to.deep.equal([
            [1, true], [1, true], [1, true], [1, true], [1, true],
        ]);
        expect(rows.loading[0].label).to.equal('Loading pull requests…');
        expect(rows.signedOut[0].label).to.equal('Sign in to GitHub to list pull requests');
        expect(rows.error[0].label).to.equal('GitHub is down');
        expect(filterTokenOptions(rows.loading, '12')).to.have.length(1);
    });
});
