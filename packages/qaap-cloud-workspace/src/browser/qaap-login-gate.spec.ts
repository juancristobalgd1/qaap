// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

let disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
import { QaapGithubOAuthNavigation, invalidateQaapAuthConfigCache } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { QAAP_AUTH_SIGNED_IN_KEY, qaapAuthStorageKey } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { QAAP_GITHUB_SIGN_IN_FALLBACK_MS, dismissQaapLoginGate, presentQaapLoginGate } from './qaap-login-gate';

disableJSDOM();

const SESSION_CHANGED = 'qaap-auth-session-changed';
const NOT_COMPLETED = 'Sign-in was not completed. Try again.';

/** Lets the pending `/auth/config` promise and the gate's async reflection settle (fake timers do not stop microtasks). */
async function flush(): Promise<void> {
    for (let i = 0; i < 50; i++) {
        await Promise.resolve();
    }
}

function setVisibility(state: 'visible' | 'hidden'): void {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new window.Event('visibilitychange'));
}

describe('QaapLoginGate GitHub sign-in return', () => {

    let clock: sinon.SinonFakeTimers;
    let navigate: sinon.SinonStub;
    let addSpies: sinon.SinonSpy[];
    let removeSpies: sinon.SinonSpy[];

    before(() => disableJSDOM = enableJSDOM());
    after(() => disableJSDOM());

    beforeEach(async () => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        navigate = sinon.stub(QaapGithubOAuthNavigation, 'assign');
        sinon.stub(globalThis, 'fetch').callsFake(async () => new Response(
            JSON.stringify({ githubOAuth: true }),
            { status: 200, headers: { 'content-type': 'application/json' } }
        ));
        addSpies = [sinon.spy(window, 'addEventListener'), sinon.spy(document, 'addEventListener')];
        removeSpies = [sinon.spy(window, 'removeEventListener'), sinon.spy(document, 'removeEventListener')];
        invalidateQaapAuthConfigCache();
        localStorage.clear();
        setVisibility('visible');
        presentQaapLoginGate();
        await flush();
    });

    afterEach(() => {
        dismissQaapLoginGate();
        invalidateQaapAuthConfigCache();
        localStorage.clear();
        setVisibility('visible');
        sinon.restore();
        clock.restore();
    });

    const button = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('#qaap-login-github')!;
    const status = (): string => document.querySelector<HTMLElement>('#qaap-login-status')!.textContent ?? '';
    const label = (): string => button().querySelector('.qaap-login-btn-label')!.textContent ?? '';

    /** Starts a sign-in through the real click handler, as the user would. */
    function startSignIn(): void {
        button().click();
    }

    /** Stores the signed-in flag directly: the adapter's write also dispatches a CustomEvent that jsdom rejects. */
    function signIn(): void {
        localStorage.setItem(qaapAuthStorageKey(QAAP_AUTH_SIGNED_IN_KEY), 'true');
    }

    /** Return-event listeners on window/document that were added and not removed again, as `target:type`. */
    function leakedReturnListeners(): string[] {
        const returnTypes = ['pageshow', 'focus', 'visibilitychange'];
        const open = new Map<string, number>();
        const count = (calls: sinon.SinonSpyCall[], delta: number): void => {
            for (const call of calls) {
                const type = call.args[0] as string;
                if (!returnTypes.includes(type)) {
                    continue;
                }
                const key = `${call.thisValue === window ? 'window' : 'document'}:${type}`;
                open.set(key, (open.get(key) ?? 0) + delta);
            }
        };
        addSpies.forEach(spy => count(spy.getCalls(), 1));
        removeSpies.forEach(spy => count(spy.getCalls(), -1));
        return [...open].filter(([, n]) => n !== 0).map(([key]) => key);
    }

    it('starts the OAuth redirect once and disables the button while it is in progress', () => {
        startSignIn();
        expect(navigate.callCount).to.equal(1);
        expect(button().disabled).to.be.true;
        expect(button().getAttribute('aria-busy')).to.equal('true');
        expect(label()).to.equal('Authorizing…');
        expect(status()).to.equal('Opening GitHub sign-in…');
    });

    it('restores the button on pageshow when the sign-in sheet closed without a session', () => {
        startSignIn();
        window.dispatchEvent(new window.Event('pageshow'));
        expect(button().disabled).to.be.false;
        expect(button().hasAttribute('aria-busy')).to.be.false;
        expect(label()).to.equal('Continue with GitHub');
        expect(status()).to.equal(NOT_COMPLETED);
    });

    it('restores the button on a bfcache pageshow (persisted) the same way', () => {
        startSignIn();
        const event = new window.Event('pageshow');
        Object.defineProperty(event, 'persisted', { value: true });
        window.dispatchEvent(event);
        expect(button().disabled).to.be.false;
        expect(status()).to.equal(NOT_COMPLETED);
    });

    it('restores the button when the page becomes visible again', () => {
        startSignIn();
        setVisibility('visible');
        expect(button().disabled).to.be.false;
        expect(status()).to.equal(NOT_COMPLETED);
    });

    it('ignores a visibilitychange to hidden and keeps the sign-in in progress', () => {
        startSignIn();
        setVisibility('hidden');
        expect(button().disabled).to.be.true;
        expect(button().getAttribute('aria-busy')).to.equal('true');
        expect(status()).to.equal('Opening GitHub sign-in…');
    });

    it('restores the button on window focus', () => {
        startSignIn();
        window.dispatchEvent(new window.Event('focus'));
        expect(button().disabled).to.be.false;
        expect(status()).to.equal(NOT_COMPLETED);
    });

    it('continues like the OAuth callback when the session already exists', async () => {
        startSignIn();
        signIn();
        let sessionChanged = 0;
        const onChanged = (): void => {
            sessionChanged++;
        };
        window.addEventListener(SESSION_CHANGED, onChanged);
        try {
            window.dispatchEvent(new window.Event('pageshow'));
            expect(sessionChanged).to.equal(1);
            expect(button().disabled).to.be.true;
            expect(status()).to.not.equal(NOT_COMPLETED);
        } finally {
            window.removeEventListener(SESSION_CHANGED, onChanged);
        }
    });

    it('restores the button after the fallback delay when no event arrives', () => {
        startSignIn();
        clock.tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS - 1);
        expect(button().disabled).to.be.true;
        clock.tick(1);
        expect(button().disabled).to.be.false;
        expect(button().hasAttribute('aria-busy')).to.be.false;
        expect(label()).to.equal('Continue with GitHub');
        expect(status()).to.equal('');
    });

    it('uses an 8 second fallback delay', () => {
        expect(QAAP_GITHUB_SIGN_IN_FALLBACK_MS).to.equal(8000);
    });

    it('does not run the fallback after an event already resolved the sign-in', () => {
        startSignIn();
        window.dispatchEvent(new window.Event('pageshow'));
        startSignIn();
        // The first watch's timer would fire at 8 s; the second start must not be restored by it.
        clock.tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS - 1);
        clock.tick(1);
        expect(button().disabled).to.be.false;
        expect(status()).to.equal('');
    });

    it('keeps a sign-in in progress when the fallback has not elapsed and the page stays open', () => {
        startSignIn();
        clock.tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS / 2);
        expect(button().disabled).to.be.true;
        expect(navigate.callCount).to.equal(1);
    });

    it('starts again after a restore and sends a second redirect', () => {
        startSignIn();
        window.dispatchEvent(new window.Event('pageshow'));
        startSignIn();
        expect(navigate.callCount).to.equal(2);
        expect(navigate.secondCall.args[0]).to.equal(navigate.firstCall.args[0]);
        expect(button().disabled).to.be.true;
    });

    it('ignores a press while a sign-in is already in progress', () => {
        startSignIn();
        startSignIn();
        expect(navigate.callCount).to.equal(1);
    });

    it('does not let the first start\'s timer clobber a second start', () => {
        startSignIn();
        clock.tick(3000);
        window.dispatchEvent(new window.Event('pageshow'));
        clock.tick(1000);
        startSignIn();
        // The first watch would have fired at 8 s; the second fires 8 s after its own start (at 4 s, so 12 s).
        clock.tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS - 1);
        expect(button().disabled).to.be.true;
        clock.tick(1);
        expect(button().disabled).to.be.false;
    });

    it('leaves no return listener or timer behind after a restore', () => {
        startSignIn();
        window.dispatchEvent(new window.Event('pageshow'));
        expect(leakedReturnListeners()).to.deep.equal([]);
        expect(clock.countTimers()).to.equal(0);
    });

    it('leaves no return listener or timer behind when the gate is dismissed mid-sign-in', () => {
        startSignIn();
        expect(leakedReturnListeners()).to.not.deep.equal([]);
        dismissQaapLoginGate();
        expect(leakedReturnListeners()).to.deep.equal([]);
        expect(clock.countTimers()).to.equal(0);
        clock.tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS);
        expect(document.getElementById('qaap-login-host')).to.be.null;
    });

    it('leaves no return listener behind after the session resolves the sign-in', () => {
        startSignIn();
        signIn();
        window.dispatchEvent(new window.Event('pageshow'));
        expect(leakedReturnListeners()).to.deep.equal([]);
        // The gate's fallback is cancelled: a later tick must not restore the button of a signed-in page.
        clock.tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS);
        expect(button().disabled).to.be.true;
        expect(status()).to.not.equal(NOT_COMPLETED);
    });

});
