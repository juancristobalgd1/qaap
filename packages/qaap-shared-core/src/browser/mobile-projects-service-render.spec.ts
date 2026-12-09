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
    let consoleWarn: sinon.SinonStub | undefined;
    let consoleInfo: sinon.SinonStub | undefined;
    /** What the dialog showed inline for each Create: the submit's failure, or `undefined` once it succeeded. */
    let submitOutcomes: Array<{ message: string; planLimit?: string } | undefined>;
    let upgradeAvailable: boolean;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => disableJSDOM?.());

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        submitOutcomes = [];
        upgradeAvailable = false;
        consoleWarn = sinon.stub(console, 'warn');
        consoleInfo = sinon.stub(console, 'info');
        const { QaapNewProjectDialog } = require('./qaap-new-project-dialog');
        // The real dialog stays open and calls `submit`; here one Create is pressed and the dialog closes only on success.
        dialogStub = sinon.stub(QaapNewProjectDialog.prototype, 'open').callsFake(async function (this: {
            options: { submit?: (v: unknown) => Promise<{ message: string; planLimit?: string } | undefined>; onUpgrade?: () => void };
        }) {
            const value = { name: 'demo', private: true };
            upgradeAvailable = !!this.options.onUpgrade;
            const failure = await this.options.submit!(value);
            submitOutcomes.push(failure);
            if (failure?.planLimit) {
                this.options.onUpgrade?.();
            }
            return failure ? undefined : value;
        });
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        dialogStub?.restore();
        consoleWarn?.restore();
        consoleInfo?.restore();
    });

    it('shows the plan limit inside the dialog with Upgrade plan, logs one timed line, and shows no toast or notification', async () => {
        globalThis.fetch = (async () => new Response(JSON.stringify({
            error: 'plan_repo_limit', code: 'plan_limit', reason: 'repo_limit', planId: 'starter', limit: 3,
            message: 'Your starter plan allows 3 active repositories.',
        }), { status: 403, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
        const notifications: string[] = [];
        const commands: string[] = [];
        const ctx = {
            messageService: {
                warn: async (message: string) => { notifications.push(message); return undefined; },
                error: async (message: string) => { notifications.push(message); return undefined; },
            },
            commandService: { executeCommand: async (id: string) => { commands.push(id); } },
        };
        const { createGithubProjectExtracted } = require('./mobile-projects-service-render');
        const result = await createGithubProjectExtracted(ctx);
        expect(result).to.equal(undefined);
        expect(submitOutcomes).to.have.length(1);
        expect(submitOutcomes[0]?.planLimit).to.equal('repo_limit');
        expect(submitOutcomes[0]?.message).to.match(/reached the number of active repositories your plan allows/);
        expect(upgradeAvailable).to.equal(true);
        expect(commands).to.deep.equal(['qaap.workHub.openBilling']);
        expect(notifications, 'the outcome is in the dialog, not a notification').to.deep.equal([]);
        const toast = document.querySelector('.theia-mobile-snackbar');
        expect(toast?.classList.contains('theia-mod-visible') ?? false, 'no "Creating…" toast').to.equal(false);
        const lines = consoleWarn!.getCalls().map(call => String(call.args[0])).filter(line => line.includes('create-repo'));
        expect(lines).to.have.length(1);
        expect(lines[0]).to.match(/^\[qaap-projects\] create-repo failed in \d+ ms status=403 plan_limit=repo_limit$/);
    });

    it('shows any other refusal inline too, without Upgrade plan', async () => {
        globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'name already exists on this account' }),
            { status: 422, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
        const ctx = {
            messageService: { warn: async () => undefined, error: async () => undefined },
            commandService: { executeCommand: async () => undefined },
        };
        const { createGithubProjectExtracted } = require('./mobile-projects-service-render');
        expect(await createGithubProjectExtracted(ctx)).to.equal(undefined);
        expect(submitOutcomes[0]?.planLimit).to.equal(undefined);
        expect(submitOutcomes[0]?.message).to.contain('already exists');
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
