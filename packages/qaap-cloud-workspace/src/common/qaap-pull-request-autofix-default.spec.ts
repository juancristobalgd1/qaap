// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isConversationPullRequestAutofixEnabled } from './qaap-pull-request-autofix';

describe('isConversationPullRequestAutofixEnabled with the Git preference default', () => {

    it('is on for a conversation without a choice when no default is set (today)', () => {
        expect(isConversationPullRequestAutofixEnabled({})).to.equal(true);
        expect(isConversationPullRequestAutofixEnabled({}, undefined)).to.equal(true);
    });

    it('follows the user default for a conversation without its own choice', () => {
        expect(isConversationPullRequestAutofixEnabled({}, false)).to.equal(false);
        expect(isConversationPullRequestAutofixEnabled({}, true)).to.equal(true);
    });

    it('an explicit choice of the conversation always wins over the default', () => {
        expect(isConversationPullRequestAutofixEnabled({ taskPullRequestAutofix: true }, false)).to.equal(true);
        expect(isConversationPullRequestAutofixEnabled({ taskPullRequestAutofix: false }, true)).to.equal(false);
    });

    it('stays off when task pull requests are off for the conversation', () => {
        expect(isConversationPullRequestAutofixEnabled({ taskPullRequestEnabled: false, taskPullRequestAutofix: true }, true)).to.equal(false);
    });
});
