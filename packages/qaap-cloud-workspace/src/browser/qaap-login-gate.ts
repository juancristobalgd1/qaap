// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    fetchQaapAuthConfig,
    invalidateQaapAuthSessionCache,
    startGithubOAuth,
    syncQaapAuthSessionFromServer,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { nls } from '@theia/core/lib/common/nls';
import { environment } from '@theia/core/lib/common';
import { placeholderQaapAuthUser, writeQaapAuthSession } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { QAAP_LOGIN_GITHUB_SVG } from './qaap-login-icons';
import { readQaapSignedIn } from './qaap-login-storage';

const BODY_CLASS = 'qaap-login-active';
const HOST_ID = 'qaap-login-host';
/** Restores the GitHub button when the page shows no return event (an iOS in-app sign-in sheet may fire none). */
export const QAAP_GITHUB_SIGN_IN_FALLBACK_MS = 8000;

let activeHost: HTMLElement | undefined;
let previousActiveElement: HTMLElement | undefined;

export function isQaapLoginGateMounted(): boolean {
    return activeHost !== undefined || document.getElementById(HOST_ID) !== null;
}

export function dismissQaapLoginGate(): void {
    const host = activeHost ?? document.getElementById(HOST_ID);
    clearGithubSignInWatch();
    host?.remove();
    activeHost = undefined;
    document.body.classList.remove(BODY_CLASS);
    const restoreFocus = previousActiveElement;
    previousActiveElement = undefined;
    if (restoreFocus?.isConnected) {
        restoreFocus.focus();
    }
}

let loginNotice: string | undefined;

/** Message shown in the gate status line until the user starts a new sign-in (e.g. a mapped OAuth failure). */
export function setQaapLoginGateNotice(message: string | undefined): void {
    loginNotice = message;
    const status = activeHost?.querySelector<HTMLElement>('#qaap-login-status');
    if (status && message) {
        status.textContent = message;
    }
}

export function presentQaapLoginGate(): void {
    if (readQaapSignedIn() || isQaapLoginGateMounted()) {
        return;
    }
    const activeElement = document.activeElement;
    previousActiveElement = activeElement instanceof HTMLElement && activeElement !== document.body
        ? activeElement
        : undefined;
    document.body.classList.add(BODY_CLASS);

    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('role', 'dialog');
    host.setAttribute('aria-modal', 'true');
    host.setAttribute('aria-labelledby', 'qaap-login-title');
    host.setAttribute('aria-describedby', 'qaap-login-description');
    host.tabIndex = -1;
    activeHost = host;

    const appName = document.querySelector('meta[name="application-name"]')?.getAttribute('content')?.trim() || 'Qaap';
    const logoUrl = document.querySelector('meta[name="application-icon"]')?.getAttribute('content')?.trim() || './media/qaap-logo.svg';

    host.innerHTML = `
<div class="qaap-login-overlay">
  <section class="qaap-login-hero" aria-hidden="true"><span class="qaap-login-kicker">The pocket workspace for coding agents</span><p class="qaap-login-headline">Ship code<br/>from <em>anywhere.</em></p><p class="qaap-login-sub">Claude Code, Codex, Gemini and Copilot working on your repos — you review and merge from your phone.</p><div class="qaap-login-device"><div class="qaap-login-phone"><div class="qaap-login-screen"><div class="qaap-login-statusbar"><span>9:41</span><i></i><b></b></div><img class="qaap-login-shot" src="./login/qaap-app-mobile.webp" width="600" height="1298" alt="" decoding="async"/></div></div></div></section>
  <main class="qaap-login-panel"><div class="qaap-login-panel-inner">
    <header class="qaap-login-brand">
      <div class="qaap-login-mark"><img class="qaap-login-logo" src="${escapeAttr(logoUrl)}" width="36" height="36" alt="" /><span class="qaap-login-wordmark">${escapeHtml(appName)}</span></div>
      <h1 id="qaap-login-title" class="qaap-login-title">Sign in to ${escapeHtml(appName)}</h1>
      <p id="qaap-login-description" class="qaap-login-tagline">A pocket workspace for coding agents. Connect your GitHub repos to get started.</p>
    </header>
    <div class="qaap-login-actions">
      <button type="button" id="qaap-login-github" class="qaap-login-btn qaap-login-btn--primary" data-provider="github" aria-label="Continue with GitHub">
        <span class="qaap-login-btn-icon-slot" data-icon="github">${QAAP_LOGIN_GITHUB_SVG}</span>
        <span class="qaap-login-btn-label">Continue with GitHub</span>
      </button>
      <button type="button" id="qaap-login-local" class="qaap-login-btn qaap-login-btn--secondary" hidden>
        ${nls.localize('qaap/auth/continueLocal', 'Continue in local mode')}
      </button>
      <button type="button" id="qaap-login-retry" class="qaap-login-btn qaap-login-btn--secondary" hidden>
        ${nls.localize('qaap/auth/retryConnection', 'Retry connection')}
      </button>
    </div>
    <p id="qaap-login-status" class="qaap-login-status" role="status" aria-live="polite" aria-atomic="true"></p>
    <ul class="qaap-login-points"><li>Run Claude Code, Codex and more in a cloud workspace</li><li>Review diffs and open pull requests from your phone</li><li>Only the repos you choose — revoke access anytime</li></ul>
    <footer class="qaap-login-footer">
      By continuing you agree to the <a href="/legal/terms.html">Terms</a> and <a href="/legal/privacy.html">Privacy Policy</a>.
    </footer>
  </div></main>
</div>`;

    document.body.appendChild(host);

    for (const el of document.getElementsByClassName('theia-preload')) {
        (el as HTMLElement).style.display = 'none';
    }

    const githubButton = host.querySelector<HTMLButtonElement>('#qaap-login-github');
    if (githubButton) {
        const handler = (event: Event): void => {
            event.preventDefault();
            authorize(githubButton);
        };
        githubButton.addEventListener('click', handler);
    }

    const localButton = host.querySelector<HTMLButtonElement>('#qaap-login-local');
    localButton?.addEventListener('click', event => {
        event.preventDefault();
        continueInLocalMode(localButton);
    });

    const retryButton = host.querySelector<HTMLButtonElement>('#qaap-login-retry');
    retryButton?.addEventListener('click', event => {
        event.preventDefault();
        retryButton.disabled = true;
        const status = host.querySelector<HTMLElement>('#qaap-login-status');
        if (status) {
            status.textContent = nls.localize('qaap/auth/checkingServer', 'Checking server connection…');
        }
        void reflectGithubAvailability(host);
    });

    host.addEventListener('keydown', event => {
        if (event.key !== 'Tab') {
            return;
        }
        const focusable = [...host.querySelectorAll<HTMLElement>(
            'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        )];
        if (focusable.length === 0) {
            event.preventDefault();
            host.focus();
            return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });

    // If the server confirms GitHub OAuth is not configured, keep the user on this page with an
    // actionable explanation. A failed capabilities probe does not establish server liveness, so it
    // must not disable sign-in or tell the user the server is down.
    void reflectGithubAvailability(host).then(() => {
        const status = host.querySelector<HTMLElement>('#qaap-login-status');
        if (status && loginNotice && !status.textContent) {
            status.textContent = loginNotice;
        }
    });
    if (loginNotice) {
        setQaapLoginGateNotice(loginNotice);
    }
    githubButton?.focus();
}

function authorize(button: HTMLButtonElement): void {
    if (button.disabled || button.classList.contains('qaap-login-btn--loading')) {
        return;
    }
    loginNotice = undefined;
    clearGithubSignInWatch();
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    const label = button.querySelector('.qaap-login-btn-label');
    if (label) {
        label.textContent = nls.localize('qaap/auth/authorizing', 'Authorizing…');
    }
    const status = button.closest<HTMLElement>('#qaap-login-host')?.querySelector<HTMLElement>('#qaap-login-status');
    if (status) {
        status.textContent = nls.localize('qaap/auth/openingGithubSignIn', 'Opening GitHub sign-in…');
    }
    // Full-page redirect to GitHub OAuth; the session lands after the callback and is picked up on
    // reload (presentQaapLoginGate early-returns when already signed in). An installed iOS web app may
    // show GitHub in an in-app sheet over this page instead, so the page can stay alive after it closes.
    startGithubSignInWatch(button);
    startGithubOAuth();
}

/** Return events this soon after the start are not a return: a focus then comes before the sheet covers the page. */
const QAAP_GITHUB_SIGN_IN_RETURN_GRACE_MS = 1000;

interface GithubSignInWatch {
    readonly button: HTMLButtonElement;
    readonly startedAt: number;
    readonly timer: ReturnType<typeof setTimeout>;
}

let githubSignInWatch: GithubSignInWatch | undefined;

const onGithubSignInReturn = (event: Event): void => {
    if (event.type === 'visibilitychange' && document.visibilityState !== 'visible') {
        return;
    }
    const watch = githubSignInWatch;
    if (!watch || Date.now() - watch.startedAt < QAAP_GITHUB_SIGN_IN_RETURN_GRACE_MS) {
        return;
    }
    void checkGithubSignInReturn(watch, true);
};

/** Watches for the page coming back after a sign-in start; the fallback timer covers a sheet that fires no event. */
function startGithubSignInWatch(button: HTMLButtonElement): void {
    clearGithubSignInWatch();
    const watch: GithubSignInWatch = {
        button,
        startedAt: Date.now(),
        timer: setTimeout(() => void checkGithubSignInReturn(watch, false), QAAP_GITHUB_SIGN_IN_FALLBACK_MS),
    };
    githubSignInWatch = watch;
    window.addEventListener('pageshow', onGithubSignInReturn);
    window.addEventListener('focus', onGithubSignInReturn);
    document.addEventListener('visibilitychange', onGithubSignInReturn);
}

function clearGithubSignInWatch(): void {
    const watch = githubSignInWatch;
    if (!watch) {
        return;
    }
    githubSignInWatch = undefined;
    clearTimeout(watch.timer);
    window.removeEventListener('pageshow', onGithubSignInReturn);
    window.removeEventListener('focus', onGithubSignInReturn);
    document.removeEventListener('visibilitychange', onGithubSignInReturn);
}

/**
 * Checks the server session on return, not only local storage: the sign-in sheet may have stored the
 * session cookie without this page's storage saying so. A signed-in session continues like the OAuth
 * callback (the session-changed event makes the login contribution re-sync and dismiss the gate).
 * Otherwise the button is enabled again, so a further press starts a new sign-in (each start issues a
 * fresh state cookie). Stopping the watch first keeps one check at a time.
 */
async function checkGithubSignInReturn(watch: GithubSignInWatch, returned: boolean): Promise<void> {
    if (githubSignInWatch !== watch) {
        return;
    }
    if (returned || !watch.button.isConnected) {
        // One check per return: later events find no watch to act on.
        clearGithubSignInWatch();
    }
    if (!watch.button.isConnected) {
        return;
    }
    // A session answer shared from before the sign-in would still say "signed out".
    invalidateQaapAuthSessionCache();
    const signedIn = await syncQaapAuthSessionFromServer().catch(() => false);
    if (!watch.button.isConnected) {
        return;
    }
    if (signedIn) {
        clearGithubSignInWatch();
        window.dispatchEvent(new window.CustomEvent('qaap-auth-session-changed'));
        return;
    }
    // Without a return the button is only freed: signing in (two-factor included) can take longer than the fallback, so
    // that watch goes on. A newer start owns the button by now when the watch changed.
    if (returned ? githubSignInWatch === undefined : githubSignInWatch === watch) {
        restoreGithubButton(watch.button, returned
            ? nls.localize('qaap/auth/signInNotCompleted', 'Sign-in was not completed. Try again.')
            : '');
    }
}

function restoreGithubButton(button: HTMLButtonElement, message: string): void {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    const label = button.querySelector('.qaap-login-btn-label');
    if (label) {
        label.textContent = nls.localize('qaap/auth/continueWithGithub', 'Continue with GitHub');
    }
    const status = button.closest<HTMLElement>('#qaap-login-host')?.querySelector<HTMLElement>('#qaap-login-status');
    if (status) {
        status.textContent = message;
    }
}

/**
 * Reflect whether GitHub sign-in is configured. Failed config probes leave sign-in available:
 * `/auth/config` is a capabilities endpoint, not a server liveness check.
 */
async function reflectGithubAvailability(host: HTMLElement): Promise<void> {
    const button = host.querySelector<HTMLButtonElement>('#qaap-login-github');
    const localButton = host.querySelector<HTMLButtonElement>('#qaap-login-local');
    const retryButton = host.querySelector<HTMLButtonElement>('#qaap-login-retry');
    const status = host.querySelector<HTMLElement>('#qaap-login-status');
    let productionRuntime = false;
    if (localButton) {
        localButton.hidden = true;
    }
    if (retryButton) {
        retryButton.hidden = true;
        retryButton.disabled = false;
    }
    if (button) {
        button.disabled = false;
        button.removeAttribute('aria-disabled');
        button.classList.remove('qaap-login-btn--unavailable');
        const label = button.querySelector('.qaap-login-btn-label');
        if (label) {
            label.textContent = nls.localize('qaap/auth/continueWithGithub', 'Continue with GitHub');
        }
    }
    try {
        const config = await fetchQaapAuthConfig();
        productionRuntime = config.productionRuntime === true;
        if (productionRuntime) {
            if (localButton) {
                localButton.hidden = true;
            }
            if (retryButton) {
                retryButton.hidden = true;
            }
        }
        if (!productionRuntime && config.skipAuth === true && localButton) {
            localButton.hidden = false;
            if (status) {
                status.textContent = nls.localize(
                    'qaap/auth/localModeAvailable',
                    'Local development mode is enabled on this server.'
                );
            }
        }
        if (config.githubOAuth === true || (config.githubDeviceSignIn === true && environment.electron.is())) {
            return;
        }
        if (!productionRuntime && config.skipAuth === true) {
            setGithubUnavailable(
                host,
                nls.localize(
                    'qaap/auth/githubUnavailableLocalMode',
                    'GitHub sign-in is unavailable. Continue in local mode or configure GitHub OAuth.'
                )
            );
            return;
        }
        setGithubUnavailable(
            host,
            nls.localize(
                'qaap/auth/githubUnavailable',
                'GitHub sign-in isn’t configured on this server yet. Ask the administrator to set the GitHub OAuth credentials.'
            )
        );
    } catch {
        if (status) {
            status.textContent = '';
        }
        if (retryButton) {
            retryButton.hidden = true;
            retryButton.disabled = false;
        }
    }
}

function setGithubUnavailable(host: HTMLElement, message: string): void {
    const button = host.querySelector<HTMLButtonElement>('#qaap-login-github');
    if (button) {
        button.disabled = true;
        button.setAttribute('aria-disabled', 'true');
        button.classList.add('qaap-login-btn--unavailable');
        const label = button.querySelector('.qaap-login-btn-label');
        if (label) {
            label.textContent = nls.localize('qaap/auth/githubUnavailableButton', 'GitHub sign-in unavailable');
        }
    }
    const status = host.querySelector<HTMLElement>('#qaap-login-status');
    if (status) {
        status.textContent = message;
    }
}

function continueInLocalMode(button: HTMLButtonElement): void {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    writeQaapAuthSession('gitlab', placeholderQaapAuthUser('gitlab'));
    dismissQaapLoginGate();
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function escapeAttr(value: string): string {
    return escapeHtml(value).replace(/'/g, '&#39;');
}
