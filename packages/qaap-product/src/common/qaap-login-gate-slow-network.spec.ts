// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { withGlobal, type InstalledClock } from '@sinonjs/fake-timers';
import { runLoginGate, stubMobileViewport, type LoginGateRun } from './test/qaap-login-gate-harness';

const CONFIG = '/qaap/api/auth/config';
const SESSION = '/qaap/api/auth/session';
const SIGNED_IN_USER = { provider: 'github', login: 'octocat', name: 'The Octocat' };
const NOTICE_ID = 'qaap-startup-wait';
const NOTICE_TEXT = 'Slow connection. Still downloading\u2026';
const FAILED_KEY = 'qaap.boot.mobileEntryFailed';

/**
 * Slow links: a download that is still running is not a failure. Resource Timing lists only
 * finished files, so on a 50 KB/s link nothing may be listed for a minute while the app downloads.
 * The gate must keep waiting, say so quietly, and report only a real failure or the cap.
 */
describe('Qaap login gate on a slow connection (bundle still downloading)', () => {
    const runs: LoginGateRun[] = [];
    let clock: InstalledClock | undefined;

    afterEach(() => {
        clock?.uninstall();
        clock = undefined;
        const closed = runs.splice(0);
        closed.forEach(run => run.dom.window.close());
        // A gate exception inside a watchdog timer must fail the test even when the DOM looks right.
        expect(closed.flatMap(run => run.pageErrors)).to.deep.equal([]);
    });

    interface SlowOptions {
        readonly url?: string;
        /** Signed-in phone (bundle-mobile.js when the server flag is on) instead of the desktop bundle.js. */
        readonly mobile?: boolean;
        /** Finished resources reported by Resource Timing; stays empty while nothing has finished. */
        readonly finished?: Array<{ name: string }>;
    }

    function start(options: SlowOptions = {}): LoginGateRun {
        const { url = 'http://localhost:3000/', mobile = false, finished = [] } = options;
        const signedIn = mobile;
        const run = runLoginGate(
            pathname => {
                if (pathname === CONFIG) {
                    return { ok: true, body: signedIn ? { skipAuth: false, githubOAuth: true, mobileEntry: true } : { skipAuth: true } };
                }
                return pathname === SESSION && signedIn
                    ? { ok: true, body: { signedIn: true, user: SIGNED_IN_USER, mobileEntry: true } }
                    : undefined;
            },
            url,
            {
                headHtml: signedIn ? '<meta name="qaap-bundle-css" content="./bundle.css?qaap-build=b1">' : '',
                bodyHtml: '<div class="theia-preload"></div>',
                beforeRun: window => {
                    stubMobileViewport(window, mobile);
                    clock = withGlobal(window).install({ toFake: ['setTimeout', 'clearTimeout'] });
                    window.performance.getEntriesByType = ((type: string) => type === 'resource' ? finished.slice() : []) as Performance['getEntriesByType'];
                },
            },
        );
        runs.push(run);
        return run;
    }

    async function bundleScript(run: LoginGateRun): Promise<HTMLScriptElement> {
        return (await run.bundleAppended).script;
    }

    function notice(run: LoginGateRun): HTMLElement | null {
        return run.document.getElementById(NOTICE_ID);
    }

    function retry(run: LoginGateRun): HTMLElement | null {
        return run.document.getElementById('qaap-bundle-retry');
    }

    function bundleError(run: LoginGateRun): HTMLElement | null {
        return run.document.getElementById('qaap-startup-error');
    }

    function finishDownload(run: LoginGateRun, script: HTMLScriptElement): void {
        script.dispatchEvent(new run.window.Event('load'));
    }

    function tick(ms: number): void {
        clock!.tick(ms);
    }

    it('shows a quiet slow-connection notice after 30 s, and no error', async () => {
        const run = start();
        await run.bundleAppended;
        tick(29_999);
        expect(notice(run)).to.equal(null);
        tick(1);
        const message = notice(run);
        expect(message?.textContent).to.equal(NOTICE_TEXT);
        expect(message?.getAttribute('role')).to.equal('status');
        expect(message?.getAttribute('aria-live')).to.equal('polite');
        // On the page itself, not inside the splash: the phone boot skeleton covers the splash.
        expect(message?.parentElement).to.equal(run.document.body);
        expect(bundleError(run)).to.equal(null);
        expect(retry(run)).to.equal(null);
    });

    it('keeps waiting through 60 s with no finished file, and removes the notice when the app loads', async () => {
        const run = start();
        const script = await bundleScript(run);
        tick(60_000);
        expect(bundleError(run)).to.equal(null);
        expect(notice(run)?.textContent).to.equal(NOTICE_TEXT);
        finishDownload(run, script);
        expect(notice(run)).to.equal(null);
        expect(bundleError(run)).to.equal(null);
    });

    it('offers Retry after 90 s without any finished file, keeps the notice until the 240 s cap, and reports the error there', async () => {
        const run = start();
        await bundleScript(run);
        // The 15 s re-checks run at 30, 45 ... 90 s: the button appears on the 90 s check.
        tick(89_999);
        expect(retry(run)).to.equal(null);
        tick(1);
        const button = retry(run);
        expect(button?.textContent).to.equal('Retry');
        expect(notice(run)?.contains(button!)).to.equal(true);
        expect(bundleError(run)).to.equal(null);
        tick(149_999);
        expect(bundleError(run)).to.equal(null);
        expect(notice(run)).to.not.equal(null);
        expect(retry(run)).to.not.equal(null);
        tick(1);
        expect(bundleError(run)?.textContent).to.contain('The application bundle could not load.');
        expect(notice(run)).to.equal(null);
    });

    it('does not offer Retry during a healthy download that finishes at 85 s (desktop at 50 KB/s)', async () => {
        const finished: Array<{ name: string }> = [];
        const run = start({ finished });
        const script = await bundleScript(run);
        tick(45_000);
        // Nothing finished before 45 s, then the first file lands: progress resets the stall clock.
        finished.push({ name: 'http://localhost:3000/chunk-A.js' });
        tick(40_000);
        expect(retry(run)).to.equal(null);
        finishDownload(run, script);
        expect(notice(run)).to.equal(null);
    });

    it('does not offer Retry while files keep finishing, but still stops at the cap', async () => {
        const finished: Array<{ name: string }> = [];
        const run = start({ finished });
        await bundleScript(run);
        for (let elapsed = 0; elapsed < 200_000; elapsed += 5_000) {
            finished.push({ name: `http://localhost:3000/chunk-${elapsed}.js` });
            tick(5_000);
        }
        expect(retry(run), 'progress at 200 s').to.equal(null);
        expect(bundleError(run)).to.equal(null);
        tick(40_000);
        expect(bundleError(run)?.textContent).to.contain('The application bundle could not load.');
    });

    it('removes the error when the app finishes loading after the cap', async () => {
        const run = start();
        const script = await bundleScript(run);
        tick(240_000);
        expect(bundleError(run)).to.not.equal(null);
        finishDownload(run, script);
        expect(bundleError(run)).to.equal(null);
        expect(notice(run)).to.equal(null);
        expect(retry(run)).to.equal(null);
    });

    it('reports a failed download at once when the script errors (offline, HTTP error or a failed module import)', async () => {
        const run = start();
        const script = await bundleScript(run);
        script.dispatchEvent(new run.window.Event('error'));
        expect(bundleError(run)?.textContent).to.contain('The application bundle could not load.');
        expect(notice(run)).to.equal(null);
        // The watchdog that was armed for the download must not add a second report later.
        tick(240_000);
        expect(run.document.querySelectorAll('#qaap-startup-error')).to.have.length(1);
    });

    it('shows nothing at all on a normal connection that finishes in time', async () => {
        const run = start();
        const script = await bundleScript(run);
        tick(2_000);
        finishDownload(run, script);
        tick(300_000);
        expect(notice(run)).to.equal(null);
        expect(retry(run)).to.equal(null);
        expect(bundleError(run)).to.equal(null);
    });

    it('starts the startup watchdog when the download ends, not when the page started', async () => {
        const run = start();
        const script = await bundleScript(run);
        tick(100_000);
        expect(notice(run)).to.not.equal(null);
        finishDownload(run, script);
        expect(notice(run)).to.equal(null);
        // jsdom has no layout: pretend the splash is on screen so the startup watchdog has work to do.
        Object.defineProperty(run.document.querySelector('.theia-preload'), 'offsetParent', { get: () => run.document.body });
        tick(29_999);
        expect(run.document.getElementById('qaap-startup-error')).to.equal(null);
        tick(1);
        await run.waitFor(() => notice(run)?.textContent === 'Starting your workspace\u2026' || bundleError(run) !== null, 'startup check after 30 s');
        expect(bundleError(run)).to.equal(null);
    });

    it('gives the mobile entry (bundle-mobile.js) the same notice and cap, and does not fall back to bundle.js', async () => {
        const run = start({ mobile: true });
        const { script } = await run.bundleAppended;
        expect(script.getAttribute('src')).to.match(/^\.\/bundle-mobile\.js/);
        tick(30_000);
        expect(notice(run)?.textContent).to.equal(NOTICE_TEXT);
        expect(bundleError(run)).to.equal(null);
        tick(210_000);
        expect(bundleError(run)).to.not.equal(null);
        expect(run.window.sessionStorage.getItem(FAILED_KEY)).to.equal(null);
    });

    it('keeps the SSH window on its own 300 s watchdog with no notice', async () => {
        const run = start({ url: 'http://localhost:51473/?port=51473&localPort=51318' });
        await run.bundleAppended;
        tick(120_000);
        expect(notice(run)).to.equal(null);
        expect(bundleError(run)).to.equal(null);
        tick(179_999);
        expect(bundleError(run)).to.equal(null);
        tick(1);
        expect(bundleError(run)).to.not.equal(null);
    });
});
