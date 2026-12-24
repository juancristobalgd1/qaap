// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { ensureQaapGithubOAuthReturnHandled, takeQaapGithubOAuthFailure } from './qaap-auth-oauth-bootstrap';

describe('ensureQaapGithubOAuthReturnHandled', () => {

    let disable: () => void;
    before(() => { disable = enableJSDOM(); });
    after(() => {
        window.history.replaceState({}, '', '/');
        disable();
    });

    it('keeps why a sign-in failed for whoever can show it, after the URL was cleaned', async () => {
        expect(takeQaapGithubOAuthFailure()).to.equal(undefined);
        window.history.replaceState({}, '', '/?qaap_oauth_error=1&qaap_oauth_reason=not_configured');
        // The start of the page: nothing to show a message on yet.
        expect(await ensureQaapGithubOAuthReturnHandled()).to.equal('error');
        expect(window.location.search).to.equal('');
        expect(await ensureQaapGithubOAuthReturnHandled()).to.equal('none');
        expect(takeQaapGithubOAuthFailure()).to.deep.equal({ reason: 'not_configured' });
        expect(takeQaapGithubOAuthFailure()).to.equal(undefined);
    });
});
