// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

describe('armWorkspaceReloadWatchdog', () => {
    let disableJSDOM: (() => void) | undefined;
    let arm: (onNoReload: () => void, timeoutMs?: number, navigationGraceMs?: number) => () => void;
    let clock: sinon.SinonFakeTimers;

    before(() => {
        disableJSDOM = enableJSDOM();
        arm = require('./mobile-projects-service-render').armWorkspaceReloadWatchdog;
    });

    after(() => disableJSDOM?.());

    beforeEach(() => {
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => clock.restore());

    function fire(type: string): void {
        window.dispatchEvent(new window.Event(type));
    }

    it('reports a missing reload once the grace period elapses', () => {
        let fired = 0;
        arm(() => fired++, 1_000);
        clock.tick(999);
        expect(fired).to.equal(0);
        clock.tick(1);
        expect(fired).to.equal(1);
        fire('beforeunload');
        clock.tick(5_000);
        expect(fired).to.equal(1);
    });

    it('is cancelled once the page is hidden for the reload', () => {
        let fired = 0;
        arm(() => fired++, 1_000);
        fire('pagehide');
        clock.tick(5_000);
        expect(fired).to.equal(0);
    });

    it('switches to the navigation grace on beforeunload so a vetoed navigation still reports', () => {
        let fired = 0;
        arm(() => fired++, 1_000, 2_000);
        clock.tick(800);
        fire('beforeunload');
        clock.tick(1_999);
        expect(fired).to.equal(0);
        clock.tick(1);
        expect(fired).to.equal(1);
    });

    it('stays quiet through a reload slower than the open timeout (cold backend)', () => {
        let fired = 0;
        arm(() => fired++, 1_000);
        clock.tick(100);
        fire('beforeunload');
        // The server takes 2.5x the open timeout to answer; pagehide fires only when the new page arrives.
        clock.tick(2_500);
        fire('pagehide');
        clock.tick(10_000);
        expect(fired).to.equal(0);
    });
});

describe('createGithubProjectExtracted when the plan has no room for another repository', () => {
    let disableJSDOM: (() => void) | undefined;
    let originalFetch: typeof fetch;
    let dialogStub: sinon.SinonStub | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => disableJSDOM?.());

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        const { QaapNewProjectDialog } = require('./qaap-new-project-dialog');
        dialogStub = sinon.stub(QaapNewProjectDialog.prototype, 'open').resolves({ name: 'demo', private: true });
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        dialogStub?.restore();
    });

    it('shows the plan-limit message with Upgrade (opening billing) and no lingering "Creating…"', async () => {
        globalThis.fetch = (async () => new Response(JSON.stringify({
            error: 'plan_repo_limit', code: 'plan_limit', reason: 'repo_limit', planId: 'starter', limit: 3,
            message: 'Your starter plan allows 3 active repositories.',
        }), { status: 403, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
        const warnings: Array<{ message: string; actions: string[] }> = [];
        const errors: string[] = [];
        const commands: string[] = [];
        const ctx = {
            messageService: {
                warn: async (message: string, ...actions: string[]) => {
                    warnings.push({ message, actions });
                    return actions[0];
                },
                error: async (message: string) => { errors.push(message); return undefined; },
            },
            commandService: { executeCommand: async (id: string) => { commands.push(id); } },
        };
        const { createGithubProjectExtracted } = require('./mobile-projects-service-render');
        const result = await createGithubProjectExtracted(ctx);
        expect(result).to.equal(undefined);
        expect(errors).to.deep.equal([]);
        expect(warnings).to.have.length(1);
        expect(warnings[0].message).to.match(/reached the number of active repositories your plan allows/);
        expect(warnings[0].actions).to.deep.equal(['Upgrade plan']);
        expect(commands).to.deep.equal(['qaap.workHub.openBilling']);
        const toast = document.querySelector('.theia-mobile-snackbar');
        expect(toast?.classList.contains('theia-mod-visible') ?? false, 'the "Creating…" toast is gone').to.equal(false);
    });

    it('drops a loading toast the flow never settled once its watchdog fires', () => {
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const { MobileSnackbar } = require('@theia/qaap-mobile-shell/lib/browser/mobile-snackbar');
            const { armLoadingSnackbarWatchdog } = require('./mobile-projects-service-render');
            MobileSnackbar.show('Creating demo…', { kind: 'loading' });
            armLoadingSnackbarWatchdog(1_000);
            const toast = document.querySelector('.theia-mobile-snackbar');
            expect(toast?.classList.contains('theia-mod-visible')).to.equal(true);
            clock.tick(1_000);
            expect(toast?.classList.contains('theia-mod-visible')).to.equal(false);
        } finally {
            clock.restore();
        }
    });
});
