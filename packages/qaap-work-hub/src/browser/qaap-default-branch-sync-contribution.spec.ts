// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
// Entering the shared-core <-> adapters import cycle from the adapters side (the order the app loads it in).
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type {
    QaapDefaultBranchSyncPreferenceUpdate,
    QaapDefaultBranchSyncStatus,
} from '@theia/qaap-shared-core/lib/common/qaap-default-branch-sync';
import { QaapDefaultBranchSyncContribution, decideDefaultBranchSyncAction } from './qaap-default-branch-sync-contribution';
import type { QaapDefaultBranchSyncClient } from './qaap-default-branch-sync-client';

disableImportJSDOM();

const NOW = 1_000_000;

/** Defaults model a user who turned "Keep all projects up to date" off (the only case where the card shows). */
function status(overrides: Partial<QaapDefaultBranchSyncStatus> = {}): QaapDefaultBranchSyncStatus {
    return { state: 'behind', defaultBranch: 'master', behind: 5, ahead: 0, preference: {}, autoSyncAll: false, ...overrides };
}

describe('decideDefaultBranchSyncAction', () => {

    it('offers the card when behind and undecided', () => {
        expect(decideDefaultBranchSyncAction(status(), NOW)).to.equal('offer');
    });

    it('syncs silently when auto-sync is on and the branch is behind', () => {
        expect(decideDefaultBranchSyncAction(status({ preference: { autoSync: true } }), NOW)).to.equal('sync');
    });

    it('syncs without any project choice while the global switch is on, and never offers the card', () => {
        expect(decideDefaultBranchSyncAction(status({ autoSyncAll: true }), NOW)).to.equal('sync');
        expect(decideDefaultBranchSyncAction(status({ autoSyncAll: true, state: 'dirty' }), NOW)).to.equal('none');
    });

    it('lets the project override win over the global switch', () => {
        expect(decideDefaultBranchSyncAction(status({ autoSyncAll: true, preference: { autoSync: false } }), NOW)).to.equal('none');
        expect(decideDefaultBranchSyncAction(status({ autoSyncAll: false, preference: { autoSync: true } }), NOW)).to.equal('sync');
    });

    it('stays silent under auto-sync when the branch is dirty, diverged or busy', () => {
        for (const state of ['dirty', 'diverged', 'busy', 'up-to-date', 'fetch-failed'] as const) {
            expect(decideDefaultBranchSyncAction(status({ state, preference: { autoSync: true } }), NOW), state).to.equal('none');
        }
    });

    it('shows nothing while snoozed, once auto-sync is declined or when up to date', () => {
        expect(decideDefaultBranchSyncAction(status({ preference: { snoozedUntil: NOW + 1 } }), NOW)).to.equal('none');
        expect(decideDefaultBranchSyncAction(status({ preference: { autoSync: false } }), NOW)).to.equal('none');
        expect(decideDefaultBranchSyncAction(status({ state: 'up-to-date', behind: 0 }), NOW)).to.equal('none');
        expect(decideDefaultBranchSyncAction(undefined, NOW)).to.equal('none');
    });

    it('offers again once the snooze has expired', () => {
        expect(decideDefaultBranchSyncAction(status({ preference: { snoozedUntil: NOW - 1 } }), NOW)).to.equal('offer');
    });
});

describe('QaapDefaultBranchSyncContribution', () => {

    useSuiteJSDOM();

    class TestContribution extends QaapDefaultBranchSyncContribution {
        public override start(): void {
            super.start();
        }
        cwd: string | undefined = '/work/repo';
        clock = NOW;
        protected override now(): number {
            return this.clock;
        }
        protected override resolveProjectCwd(): string | undefined {
            return this.cwd;
        }
    }

    interface Harness {
        contribution: TestContribution;
        calls: string[];
        preferences: QaapDefaultBranchSyncPreferenceUpdate[];
        setCurrent(next: QaapDefaultBranchSyncStatus): void;
    }

    function createHarness(current: QaapDefaultBranchSyncStatus, synced?: QaapDefaultBranchSyncStatus): Harness {
        const calls: string[] = [];
        const preferences: QaapDefaultBranchSyncPreferenceUpdate[] = [];
        const client = {
            status: async (cwd: string) => { calls.push(`status ${cwd}`); return current; },
            sync: async (cwd: string) => { calls.push(`sync ${cwd}`); return synced ?? current; },
            updatePreference: async (update: QaapDefaultBranchSyncPreferenceUpdate) => { preferences.push(update); },
        } as unknown as QaapDefaultBranchSyncClient;
        const contribution = new TestContribution();
        Object.assign(contribution, { client });
        return { contribution, calls, preferences, setCurrent: next => { current = next; } };
    }

    afterEach(() => {
        document.querySelectorAll('.qaap-default-branch-sync-notice').forEach(node => node.remove());
    });

    it('does not call the backend without a project', async () => {
        const { contribution, calls } = createHarness(status());
        contribution.cwd = undefined;
        await contribution.check();
        expect(calls).to.deep.equal([]);
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });

    it('shows the card for an undecided project that is behind', async () => {
        const { contribution, calls } = createHarness(status());
        await contribution.check();
        expect(calls).to.deep.equal(['status /work/repo']);
        expect(document.querySelector('.qaap-default-branch-sync-notice-title')?.textContent).to.equal('Keep master up to date?');
        contribution.onStop();
    });

    it('syncs without a card when the global switch is on', async () => {
        const { contribution, calls } = createHarness(status({ autoSyncAll: true }));
        await contribution.check();
        expect(calls).to.deep.equal(['status /work/repo', 'sync /work/repo']);
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });

    it('syncs without a card when auto-sync is on', async () => {
        const { contribution, calls } = createHarness(status({ preference: { autoSync: true } }));
        await contribution.check();
        expect(calls).to.deep.equal(['status /work/repo', 'sync /work/repo']);
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });

    describe('toast after an automatic sync', () => {

        let show: sinon.SinonStub;
        let visibility: DocumentVisibilityState;
        const sandbox = sinon.createSandbox();

        beforeEach(() => {
            visibility = 'visible';
            sandbox.stub(document, 'visibilityState').get(() => visibility);
            show = sandbox.stub(MobileSnackbar, 'show');
        });

        afterEach(() => {
            sandbox.restore();
        });

        const syncWith = async (result: Partial<QaapDefaultBranchSyncStatus>, cwd = '/work/repo'): Promise<string[]> => {
            const { contribution } = createHarness(status({ autoSyncAll: true }), status({ autoSyncAll: true, state: 'up-to-date', behind: 0, ...result }));
            contribution.cwd = cwd;
            await contribution.check();
            return show.getCalls().map(call => String(call.args[0]));
        };

        it('names the project and the number of commits', async () => {
            expect(await syncWith({ synced: true, syncedCommits: 499 })).to.deep.equal(['repo updated: 499 new commits.']);
        });

        it('shows the toast for eight seconds when visible', async () => {
            await syncWith({ synced: true, syncedCommits: 1 });
            expect(show.firstCall.args[1].duration).to.equal(8_000);
        });

        const syncWhileHidden = async (): Promise<TestContribution> => {
            visibility = 'hidden';
            const { contribution } = createHarness(status({ autoSyncAll: true }), status({ synced: true, syncedCommits: 2 }));
            const check = sandbox.spy(contribution, 'check');
            contribution.start();
            await check.firstCall.returnValue;
            return contribution;
        };

        it('shows a background update once on return, even before the next status check is due', async () => {
            const contribution = await syncWhileHidden();
            try {
                document.dispatchEvent(new window.Event('visibilitychange'));
                expect(show.callCount).to.equal(0);
                visibility = 'visible';
                document.dispatchEvent(new window.Event('visibilitychange'));
                document.dispatchEvent(new window.Event('visibilitychange'));
                expect(show.callCount).to.equal(1);
                expect(show.firstCall.args).to.deep.equal(['repo updated: 2 new commits.', { kind: 'success', duration: 8_000 }]);
            } finally {
                contribution.onStop();
            }
        });

        it('drops a pending toast on stop', async () => {
            const contribution = await syncWhileHidden();
            contribution.onStop();
            visibility = 'visible';
            document.dispatchEvent(new window.Event('visibilitychange'));
            expect(show.callCount).to.equal(0);
        });

        it('uses the singular for one commit', async () => {
            expect(await syncWith({ synced: true, syncedCommits: 1 })).to.deep.equal(['repo updated: 1 new commit.']);
        });

        it('names the source project, not the worktree that is open or that has the branch', async () => {
            expect(await syncWith({ synced: true, syncedCommits: 2, projectLabel: 'shop', checkedOutIn: '/tmp/linked' }, '/tmp/worktrees/a1b2'))
                .to.deep.equal(['shop updated: 2 new commits.']);
        });

        it('stays silent when nothing was brought', async () => {
            expect(await syncWith({})).to.deep.equal([]);
            expect(await syncWith({ state: 'busy', behind: 3 })).to.deep.equal([]);
            expect(await syncWith({ synced: true, syncedCommits: 0 })).to.deep.equal([]);
        });
    });

    it('shows nothing when snoozed', async () => {
        const { contribution } = createHarness(status({ preference: { snoozedUntil: Date.now() + 60_000 } }));
        await contribution.check();
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });

    it('snoozes on Not now and does not offer the card again in this page', async () => {
        const { contribution, calls, preferences } = createHarness(status());
        await contribution.check();
        (document.querySelector('.qaap-mod-later') as HTMLButtonElement).click();
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
        expect(preferences).to.deep.equal([{ cwd: '/work/repo', snooze: true }]);
        await contribution.check();
        expect(calls).to.deep.equal(['status /work/repo', 'status /work/repo']);
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });

    it('keeps checking after Not now and syncs once auto-sync is on', async () => {
        const { contribution, calls, setCurrent } = createHarness(status());
        await contribution.check();
        (document.querySelector('.qaap-mod-later') as HTMLButtonElement).click();
        setCurrent(status({ preference: { autoSync: true } }));
        await contribution.check();
        expect(calls).to.deep.equal(['status /work/repo', 'status /work/repo', 'sync /work/repo']);
    });

    it('offers the card again once the dismissal window has passed', async () => {
        const { contribution } = createHarness(status());
        await contribution.check();
        (document.querySelector('.qaap-mod-later') as HTMLButtonElement).click();
        contribution.clock += 24 * 60 * 60 * 1000 + 1;
        await contribution.check();
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.not.equal(null);
        contribution.onStop();
    });

    it('closes the open card and syncs when auto-sync gets turned on elsewhere', async () => {
        const { contribution, calls, setCurrent } = createHarness(status());
        await contribution.check();
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.not.equal(null);
        setCurrent(status({ autoSyncAll: true }));
        await contribution.check();
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
        expect(calls).to.deep.equal(['status /work/repo', 'status /work/repo', 'sync /work/repo']);
    });

    it('turns auto-sync on and syncs when the card is accepted', async () => {
        const { contribution, calls, preferences } = createHarness(status(), status({ state: 'up-to-date', behind: 0, synced: true, syncedCommits: 5 }));
        await contribution.check();
        (document.querySelector('.qaap-mod-primary') as HTMLButtonElement).click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(preferences).to.deep.equal([{ cwd: '/work/repo', autoSync: true }]);
        expect(calls).to.deep.equal(['status /work/repo', 'sync /work/repo']);
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });

    it('swallows backend errors', async () => {
        const { contribution } = createHarness(status());
        Object.assign(contribution, { client: { status: async () => { throw new Error('404'); } } });
        const debug = console.debug;
        console.debug = () => undefined;
        try {
            await contribution.check();
        } finally {
            console.debug = debug;
        }
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });

    it('drops the card when the project changes', async () => {
        const { contribution } = createHarness(status());
        await contribution.check();
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.not.equal(null);
        contribution.cwd = undefined;
        await contribution.check();
        expect(document.querySelector('.qaap-default-branch-sync-notice')).to.equal(null);
    });
});

describe('QaapDefaultBranchSyncContribution.resolveProjectCwd', () => {

    class Exposed extends QaapDefaultBranchSyncContribution {
        resolve(): string | undefined {
            return this.resolveProjectCwd();
        }
    }

    function build(deps: Record<string, unknown>): Exposed {
        const contribution = new Exposed();
        Object.assign(contribution, deps);
        return contribution;
    }

    const root = (path: string) => ({ path: { toString: () => path } });

    it('prefers the project the Work Hub header names over the bootstrap and workspace roots', () => {
        const contribution = build({
            hubPanels: { resolveSelectedProjectCwd: () => '/clones/dominiq' },
            bootstrap: { hubPinnedWorkspaceRoot: root('/pinned') },
        });
        expect(contribution.resolve()).to.equal('/clones/dominiq');
    });

    it('falls back to the pinned root, then the active root, then the workspace root', () => {
        const hubPanels = { resolveSelectedProjectCwd: () => undefined };
        expect(build({ hubPanels, bootstrap: { hubPinnedWorkspaceRoot: root('/pinned'), activeWorkspaceRoot: root('/active') } }).resolve()).to.equal('/pinned');
        expect(build({ hubPanels, bootstrap: { activeWorkspaceRoot: root('/active') } }).resolve()).to.equal('/active');
        expect(build({ hubPanels, bootstrap: {}, workspace: { tryGetRoots: () => [{ resource: root('/ws') }] } }).resolve()).to.equal('/ws');
        expect(build({ hubPanels, bootstrap: {}, workspace: { tryGetRoots: () => [] } }).resolve()).to.equal(undefined);
    });
});
