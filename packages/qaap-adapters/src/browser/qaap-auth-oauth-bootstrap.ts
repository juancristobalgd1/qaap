// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    completeQaapGithubOAuthReturn,
    consumeQaapOAuthReturnFromUrl,
    peekQaapOAuthErrorReasonFromUrl,
    peekQaapOAuthReturnFromUrl,
} from './qaap-github-auth-client';

let oauthReturnHandling: Promise<'github' | 'error' | 'none'> | undefined;

/** A sign-in that came back without a session, with the backend's reason when it gave one. */
export interface QaapGithubOAuthFailure {
    readonly reason?: string;
}

let oauthFailure: QaapGithubOAuthFailure | undefined;

/**
 * The failed sign-in of this page load, once. The start of the page handles the return and cleans the URL before there is
 * anywhere to show a message, so what it found waits here.
 */
export function takeQaapGithubOAuthFailure(): QaapGithubOAuthFailure | undefined {
    const failure = oauthFailure;
    oauthFailure = undefined;
    return failure;
}

/** Single-flight OAuth return handling shared by login and auth contributions. */
export async function ensureQaapGithubOAuthReturnHandled(): Promise<'github' | 'error' | 'none'> {
    const peek = peekQaapOAuthReturnFromUrl();
    if (!peek) {
        return 'none';
    }
    if (!oauthReturnHandling) {
        oauthReturnHandling = (async (): Promise<'github' | 'error' | 'none'> => {
            if (peekQaapOAuthReturnFromUrl() === 'github') {
                const ok = await completeQaapGithubOAuthReturn();
                if (!ok) {
                    oauthFailure = {};
                }
                return ok ? 'github' : 'error';
            }
            if (peekQaapOAuthReturnFromUrl() === 'error') {
                oauthFailure = { reason: peekQaapOAuthErrorReasonFromUrl() };
                consumeQaapOAuthReturnFromUrl();
                return 'error';
            }
            return 'none';
        })();
    }
    return oauthReturnHandling;
}
