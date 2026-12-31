// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
let disableJSDOM = enableJSDOM();
import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import { environment } from '@theia/core/lib/common';
import type { QaapTenantBackendUpdate } from '@theia/qaap-shared-core/lib/browser/qaap-tenant-update-client';
import { QaapBuildUpdateContribution } from './qaap-build-update-contribution';
import type { QaapTenantUpdateOutcome } from './qaap-tenant-update-service';
disableJSDOM();

class FakeUpdate {
    status: QaapTenantBackendUpdate | undefined | Error;
    outcome: QaapTenantUpdateOutcome = 'applied';
    readonly asked: number[] = [];
    readonly starting = new Emitter<void>();
    readonly onDidStartApplying = this.starting.event;
    toastWhileApplying: string | undefined;

    async readBackendUpdateSoon(): Promise<QaapTenantBackendUpdate | undefined> {
        if (this.status instanceof Error) {
            throw this.status;
        }
        return this.status;
    }

    async updateNow(update: QaapTenantBackendUpdate): Promise<QaapTenantUpdateOutcome> {
        this.asked.push(update.runningTasks);
        if (this.outcome !== 'cancelled') {
            this.starting.fire();
            this.toastWhileApplying = toast();
        }
        return this.outcome;
    }
}

class TestContribution extends QaapBuildUpdateContribution {
    protected override readonly tenantUpdate: never;
    reloads = 0;

    constructor(update: FakeUpdate) {
        super();
        (this as unknown as { tenantUpdate: unknown }).tenantUpdate = update;
    }

    click(): Promise<void> {
        return this.reload();
    }

    protected override reloadPage(): void {
        this.reloads += 1;
    }
}

const toast = (): string | undefined => document.querySelector('.theia-mobile-snackbar-message')?.textContent ?? undefined;
const kept = (runningTasks = 0): QaapTenantBackendUpdate => ({ updatePending: true, runningTasks, reloadKeepsBuild: true });

describe('QaapBuildUpdateContribution', () => {

    let update: FakeUpdate;
    let contribution: TestContribution;

    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => disableJSDOM());
    beforeEach(() => {
        document.body.replaceChildren();
        update = new FakeUpdate();
        contribution = new TestContribution(update);
    });

    const plainReloads: Array<[string, FakeUpdate['status']]> = [
        ['nothing is pending', { updatePending: false, runningTasks: 0 }],
        ['an update waits but the switch is off, even with turns running', { updatePending: true, runningTasks: 2, reason: 'agent-turns-running' }],
        ['the control plane is older and says nothing', undefined],
        ['the status cannot be read in time', new Error('took too long')],
    ];
    for (const [label, status] of plainReloads) {
        it(`only reloads when ${label}`, async () => {
            update.status = status;
            await contribution.click();
            expect([contribution.reloads, update.asked]).to.deep.equal([1, []]);
        });
    }

    it('the desktop app reloads at once, without asking for a tenant status it does not have (point 2)', async () => {
        const electron = environment.electron as unknown as { is: () => boolean };
        const isElectron = electron.is;
        electron.is = () => true;
        try {
            update.status = kept(2);
            let asked = 0;
            update.readBackendUpdateSoon = async (): Promise<QaapTenantBackendUpdate | undefined> => {
                asked += 1;
                return kept(2);
            };
            const started = Date.now();
            await contribution.click();
            expect([contribution.reloads, asked, update.asked]).to.deep.equal([1, 0, []]);
            expect(Date.now() - started).to.be.below(200);
        } finally {
            electron.is = isElectron;
        }
    });

    it('runs "Update now" with the running turns when the backend was kept, and leaves the reload to it', async () => {
        update.status = kept(2);
        await contribution.click();
        expect([contribution.reloads, update.asked]).to.deep.equal([0, [2]]);
        expect(update.toastWhileApplying).to.contain('Updating');
    });

    it('changes nothing when the user declines to stop the turns', async () => {
        update.status = kept(1);
        update.outcome = 'cancelled';
        await contribution.click();
        expect(contribution.reloads).to.equal(0);
        expect(toast()).to.equal(undefined);
    });

    it('keeps the page and says so when the update fails', async () => {
        update.status = kept();
        update.outcome = 'failed';
        await contribution.click();
        expect(contribution.reloads).to.equal(0);
        expect(toast()).to.contain('Could not update Qaap');
    });

    it('reloads when the update had already been applied elsewhere', async () => {
        update.status = kept();
        update.outcome = 'nothing';
        await contribution.click();
        expect(contribution.reloads).to.equal(1);
    });
});
