// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { environment } from '@theia/core/lib/common';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

let disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
import {
    QaapGithubOAuthNavigation,
    invalidateQaapAuthConfigCache,
    invalidateQaapAuthSessionCache,
} from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { QAAP_GITHUB_SIGN_IN_FALLBACK_MS, dismissQaapLoginGate, presentQaapLoginGate } from './qaap-login-gate';
import { readQaapSignedIn } from './qaap-login-storage';

disableJSDOM();

const SESSION_CHANGED = 'qaap-auth-session-changed';
const NOT_COMPLETED = 'Sign-in was not completed. Try again.';
const OPENING = 'Opening GitHub sign-in…';
const GRACE_MS = 1000;
const SIGNED_IN_SESSION = { signedIn: true, user: { provider: 'github', login: 'octocat', name: 'The Octocat' } };

/** Lets the gate's pending promises (config and session reads on the fetch stub) settle without advancing fake timers. */
async function flush(): Promise<void> {
    for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

function setVisibility(state: 'visible' | 'hidden'): void {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new window.Event('visibilitychange'));
}

describe('QaapLoginGate GitHub sign-in return', () => {

    let clock: sinon.SinonFakeTimers;
    let navigate: sinon.SinonStub;
    let fetchStub: sinon.SinonStub;
    let addSpies: sinon.SinonSpy[];
    let removeSpies: sinon.SinonSpy[];
    let serverSignedIn: boolean;

    before(() => disableJSDOM = enableJSDOM());
    after(() => disableJSDOM());

    beforeEach(async () => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        navigate = sinon.stub(QaapGithubOAuthNavigation, 'assign');
        serverSignedIn = false;
        fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async (input: RequestInfo | URL) => {
            const url = String(input);
            const body = url.includes('/auth/session')
                ? (serverSignedIn ? SIGNED_IN_SESSION : { signedIn: false })
                : { githubOAuth: true };
            return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
        });
        // The adapter dispatches a bare CustomEvent; jsdom only accepts its own event class.
        sinon.replace(globalThis, 'CustomEvent', window.CustomEvent);
        addSpies = [sinon.spy(window, 'addEventListener'), sinon.spy(document, 'addEventListener')];
        removeSpies = [sinon.spy(window, 'removeEventListener'), sinon.spy(document, 'removeEventListener')];
        invalidateQaapAuthConfigCache();
        invalidateQaapAuthSessionCache();
        localStorage.clear();
        setVisibility('visible');
        presentQaapLoginGate();
        await flush();
    });

    afterEach(() => {
        dismissQaapLoginGate();
        invalidateQaapAuthConfigCache();
        invalidateQaapAuthSessionCache();
        localStorage.clear();
        setVisibility('visible');
        sinon.restore();
        clock.restore();
    });

    const button = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('#qaap-login-github')!;
    const status = (): string => document.querySelector<HTMLElement>('#qaap-login-status')!.textContent ?? '';
    const label = (): string => button().querySelector('.qaap-login-btn-label')!.textContent ?? '';
    const tick = (ms: number): void => {
        clock.tick(ms);
    };
    const sessionReads = (): number => fetchStub.getCalls().filter(call => String(call.args[0]).includes('/auth/session')).length;
    const returnEvent = (type: 'pageshow' | 'focus'): void => {
        window.dispatchEvent(new window.Event(type));
    };

    /** Starts a sign-in through the real click handler, as the user would. */
    function startSignIn(): void {
        button().click();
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

    /** Page still on the gate, the button usable again, with the given status line. */
    function expectRestored(message: string): void {
        expect(button().disabled).to.be.false;
        expect(button().hasAttribute('aria-busy')).to.be.false;
        expect(label()).to.equal('Continue with GitHub');
        expect(status()).to.equal(message);
    }

    it('lets the desktop app sign in with a code though the server has no web OAuth, and only the desktop app', async () => {
        for (const desktop of [true, false]) {
            dismissQaapLoginGate();
            invalidateQaapAuthConfigCache();
            fetchStub.callsFake(async () => new Response(JSON.stringify({ githubOAuth: false, githubDeviceSignIn: true, skipAuth: true }),
                { status: 200, headers: { 'content-type': 'application/json' } }));
            const electron = sinon.stub(environment.electron, 'is').returns(desktop);
            presentQaapLoginGate();
            await flush();
            electron.restore();
            expect(button().disabled, `desktop: ${desktop}`).to.equal(!desktop);
        }
    });

    it('starts the OAuth redirect once and disables the button while it is in progress', () => {
        startSignIn();
        expect(navigate.callCount).to.equal(1);
        expect(button().disabled).to.be.true;
        expect(button().getAttribute('aria-busy')).to.equal('true');
        expect(label()).to.equal('Authorizing…');
        expect(status()).to.equal(OPENING);
    });

    it('restores the button on pageshow when the sign-in sheet closed without a session', async () => {
        startSignIn();
        tick(GRACE_MS);
        returnEvent('pageshow');
        await flush();
        expectRestored(NOT_COMPLETED);
    });

    it('restores the button on a bfcache pageshow (persisted) the same way', async () => {
        startSignIn();
        tick(GRACE_MS);
        const event = new window.Event('pageshow');
        Object.defineProperty(event, 'persisted', { value: true });
        window.dispatchEvent(event);
        await flush();
        expectRestored(NOT_COMPLETED);
    });

    it('restores the button when the page becomes visible again', async () => {
        startSignIn();
        tick(GRACE_MS);
        setVisibility('visible');
        await flush();
        expectRestored(NOT_COMPLETED);
    });

    it('ignores a visibilitychange to hidden and keeps the sign-in in progress', async () => {
        startSignIn();
        tick(GRACE_MS);
        setVisibility('hidden');
        await flush();
        expect(button().disabled).to.be.true;
        expect(button().getAttribute('aria-busy')).to.equal('true');
        expect(status()).to.equal(OPENING);
    });

    it('restores the button on window focus', async () => {
        startSignIn();
        tick(GRACE_MS);
        returnEvent('focus');
        await flush();
        expectRestored(NOT_COMPLETED);
    });

    it('ignores pageshow and focus in the first second, so a focus at the start does not flash the message', async () => {
        startSignIn();
        returnEvent('focus');
        tick(GRACE_MS - 1);
        returnEvent('pageshow');
        await flush();
        expect(button().disabled).to.be.true;
        expect(status()).to.equal(OPENING);
        expect(sessionReads()).to.equal(0);
        tick(1);
        returnEvent('focus');
        await flush();
        expectRestored(NOT_COMPLETED);
    });

    it('continues like the OAuth callback when the server session exists, though local storage says nothing', async () => {
        startSignIn();
        serverSignedIn = true;
        tick(GRACE_MS);
        let sessionChanged = 0;
        const onChanged = (): void => {
            sessionChanged++;
        };
        window.addEventListener(SESSION_CHANGED, onChanged);
        try {
            returnEvent('pageshow');
            await flush();
            expect(readQaapSignedIn()).to.be.true;
            expect(sessionChanged).to.be.greaterThan(0);
            expect(button().disabled).to.be.true;
            expect(status()).to.not.equal(NOT_COMPLETED);
            expect(leakedReturnListeners()).to.deep.equal([]);
        } finally {
            window.removeEventListener(SESSION_CHANGED, onChanged);
        }
    });

    it('restores the button after the fallback delay when no event arrives, with no message', async () => {
        startSignIn();
        tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS - 1);
        await flush();
        expect(button().disabled).to.be.true;
        tick(1);
        await flush();
        expectRestored('');
    });

    it('uses an 8 second fallback delay', () => {
        expect(QAAP_GITHUB_SIGN_IN_FALLBACK_MS).to.equal(8000);
    });

    it('still notices a sign-in that finishes after the fallback freed the button', async () => {
        startSignIn();
        tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS);
        await flush();
        expectRestored('');
        // Two-factor took a while; the sheet closes now, with the session in place.
        serverSignedIn = true;
        let sessionChanged = 0;
        const onChanged = (): void => {
            sessionChanged++;
        };
        window.addEventListener(SESSION_CHANGED, onChanged);
        try {
            tick(60_000);
            returnEvent('focus');
            await flush();
            expect(sessionChanged).to.be.greaterThan(0);
            expect(status()).to.not.equal(NOT_COMPLETED);
            expect(leakedReturnListeners()).to.deep.equal([]);
        } finally {
            window.removeEventListener(SESSION_CHANGED, onChanged);
        }
    });

    it('the fallback continues like the OAuth callback when the server session exists', async () => {
        startSignIn();
        serverSignedIn = true;
        let sessionChanged = 0;
        const onChanged = (): void => {
            sessionChanged++;
        };
        window.addEventListener(SESSION_CHANGED, onChanged);
        try {
            tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS);
            await flush();
            expect(sessionChanged).to.be.greaterThan(0);
            expect(status()).to.not.equal(NOT_COMPLETED);
        } finally {
            window.removeEventListener(SESSION_CHANGED, onChanged);
        }
    });

    it('checks the session once when several return events arrive together', async () => {
        startSignIn();
        tick(GRACE_MS);
        const readsBefore = sessionReads();
        returnEvent('pageshow');
        returnEvent('focus');
        setVisibility('visible');
        await flush();
        expect(sessionReads()).to.equal(readsBefore + 1);
        expectRestored(NOT_COMPLETED);
    });

    it('a second press after a restore starts a new sign-in with its own fallback', async () => {
        startSignIn();
        tick(GRACE_MS);
        returnEvent('pageshow');
        await flush();
        startSignIn();
        expect(navigate.callCount).to.equal(2);
        // The first watch would have fired at 8 s; the second fires 8 s after its own start, at 1 s.
        tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS - 1);
        await flush();
        expect(button().disabled).to.be.true;
        tick(1);
        await flush();
        expectRestored('');
    });

    it('keeps a sign-in in progress when the fallback has not elapsed and no return happened', async () => {
        startSignIn();
        tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS / 2);
        await flush();
        expect(button().disabled).to.be.true;
        expect(navigate.callCount).to.equal(1);
    });

    it('ignores a press while a sign-in is already in progress', () => {
        startSignIn();
        startSignIn();
        expect(navigate.callCount).to.equal(1);
    });

    it('leaves no listener or timer behind after a restore', async () => {
        startSignIn();
        tick(GRACE_MS);
        returnEvent('pageshow');
        await flush();
        expect(leakedReturnListeners()).to.deep.equal([]);
        const readsAfterRestore = sessionReads();
        tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS);
        await flush();
        expect(sessionReads()).to.equal(readsAfterRestore);
    });

    it('leaves nothing behind when the gate goes away before the fallback', async () => {
        startSignIn();
        document.getElementById('qaap-login-host')?.remove();
        tick(QAAP_GITHUB_SIGN_IN_FALLBACK_MS);
        await flush();
        expect(leakedReturnListeners()).to.deep.equal([]);
    });

});
