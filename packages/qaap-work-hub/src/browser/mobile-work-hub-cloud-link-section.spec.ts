// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type {
    QaapCloudLinkPending,
    QaapCloudLinkPollResult,
    QaapCloudLinkStatus,
    QaapCloudLinkUnlinkResult,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileWorkHubCloudLinkSection, type MobileWorkHubCloudLinkScheduler } from './mobile-work-hub-cloud-link-section';

disableImportJSDOM();

const PENDING: QaapCloudLinkPending = {
    userCode: 'BCDF-GHJK',
    verificationUri: 'https://qaaq.dev/qaap/handoff/link',
    verificationUriComplete: 'https://qaaq.dev/qaap/handoff/link?code=BCDF-GHJK',
    expiresIn: 600,
    interval: 5,
};

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

/** Timers that only fire when the test says so. */
class ManualScheduler implements MobileWorkHubCloudLinkScheduler {
    readonly timers = new Map<number, { callback: () => void; ms: number }>();
    protected next = 1;
    setTimeout(callback: () => void, ms: number): unknown {
        const handle = this.next++;
        this.timers.set(handle, { callback, ms });
        return handle;
    }
    clearTimeout(handle: unknown): void {
        this.timers.delete(handle as number);
    }
    /** Fires every pending timer once; returns their delays. */
    fire(): number[] {
        const due = [...this.timers.entries()];
        this.timers.clear();
        due.forEach(([, timer]) => timer.callback());
        return due.map(([, timer]) => timer.ms);
    }
}

describe('MobileWorkHubCloudLinkSection', () => {

    useSuiteJSDOM();

    interface Harness {
        section: MobileWorkHubCloudLinkSection;
        scheduler: ManualScheduler;
        calls: string[];
        state: {
            status: QaapCloudLinkStatus;
            polls: QaapCloudLinkPollResult[];
            startError?: Error;
            unlink: QaapCloudLinkUnlinkResult;
        };
    }

    const createHarness = (status: Partial<QaapCloudLinkStatus> = {}): Harness => {
        const calls: string[] = [];
        const scheduler = new ManualScheduler();
        const state: Harness['state'] = {
            status: { enabled: true, storageAvailable: true, cloudUrl: 'https://qaaq.dev', ...status },
            polls: [],
            unlink: { revokedRemotely: true },
        };
        const section = new MobileWorkHubCloudLinkSection({
            scheduler,
            service: {
                async getStatus(): Promise<QaapCloudLinkStatus> {
                    calls.push('status');
                    return state.status;
                },
                async startLink(): Promise<QaapCloudLinkPending> {
                    calls.push('start');
                    if (state.startError) {
                        throw state.startError;
                    }
                    return PENDING;
                },
                async openVerificationPage(): Promise<void> {
                    calls.push('open');
                },
                async pollLink(): Promise<QaapCloudLinkPollResult> {
                    calls.push('poll');
                    return state.polls.shift() ?? { state: 'pending', interval: 5 };
                },
                async cancelLink(): Promise<void> {
                    calls.push('cancel');
                },
                async unlink(): Promise<QaapCloudLinkUnlinkResult> {
                    calls.push('unlink');
                    return state.unlink;
                },
            },
        });
        document.body.append(section.node);
        return { section, scheduler, calls, state };
    };

    const click = (harness: Harness, selector: string): void => {
        const button = harness.section.node.querySelector<HTMLButtonElement>(selector);
        expect(button, selector).to.not.equal(null);
        button!.click();
    };

    it('stays hidden while the desktop flag is off', async () => {
        const harness = createHarness({ enabled: false });
        await harness.section.show();
        expect(harness.section.currentState.kind).to.equal('hidden');
        expect(harness.section.node.hidden).to.equal(true);
    });

    it('goes not linked → pending with the code → linked', async () => {
        const harness = createHarness();
        await harness.section.show();
        expect(harness.section.currentState.kind).to.equal('not-linked');
        expect(harness.section.node.hidden).to.equal(false);
        expect(harness.section.node.textContent).to.contain('Link to qaaq.dev');

        click(harness, '.qaap-cloud-link-start');
        await flush();
        expect(harness.section.currentState.kind).to.equal('pending');
        expect(harness.section.node.querySelector('.qaap-cloud-link-code')?.textContent).to.equal('BCDF-GHJK');
        expect(harness.section.node.querySelector('.codicon-loading')).to.not.equal(null);
        // Polls at the server's interval.
        expect([...harness.scheduler.timers.values()].map(timer => timer.ms)).to.deep.equal([5000]);

        harness.state.polls.push({ state: 'pending', interval: 10 });
        harness.scheduler.fire();
        await flush();
        expect(harness.section.currentState.kind).to.equal('pending');
        expect([...harness.scheduler.timers.values()].map(timer => timer.ms)).to.deep.equal([10_000]);

        click(harness, '.qaap-cloud-link-open');
        await flush();
        expect(harness.calls).to.include('open');

        harness.state.polls.push({ state: 'linked', account: { login: 'alice', deviceName: 'Laptop' } });
        harness.scheduler.fire();
        await flush();
        expect(harness.section.currentState.kind).to.equal('linked');
        expect(harness.section.node.textContent).to.contain('Linked as @alice · Laptop');
        expect(harness.scheduler.timers.size).to.equal(0);
        expect(harness.calls.filter(call => call === 'poll')).to.have.length(2);
    });

    it('offers to try again when the code expires or is denied, and starts a fresh flow', async () => {
        const harness = createHarness();
        await harness.section.show();
        click(harness, '.qaap-cloud-link-start');
        await flush();
        harness.state.polls.push({ state: 'expired' });
        harness.scheduler.fire();
        await flush();
        expect(harness.section.currentState.kind).to.equal('expired');
        expect(harness.section.node.textContent).to.contain('expired');

        click(harness, '.qaap-cloud-link-retry');
        await flush();
        expect(harness.section.currentState.kind).to.equal('pending');
        expect(harness.calls.filter(call => call === 'start')).to.have.length(2);

        harness.state.polls.push({ state: 'denied' });
        harness.scheduler.fire();
        await flush();
        expect(harness.section.currentState.kind).to.equal('denied');
        expect(harness.section.node.querySelector('.qaap-cloud-link-retry')).to.not.equal(null);
    });

    it('keeps polling through a transient error', async () => {
        const harness = createHarness();
        await harness.section.show();
        click(harness, '.qaap-cloud-link-start');
        await flush();
        harness.state.polls.push({ state: 'error' });
        harness.scheduler.fire();
        await flush();
        expect(harness.section.currentState.kind).to.equal('pending');
        expect(harness.scheduler.timers.size).to.equal(1);
    });

    it('cancels a pending flow and stops polling', async () => {
        const harness = createHarness();
        await harness.section.show();
        click(harness, '.qaap-cloud-link-start');
        await flush();
        click(harness, '.qaap-cloud-link-cancel');
        await flush();
        expect(harness.section.currentState.kind).to.equal('not-linked');
        expect(harness.scheduler.timers.size).to.equal(0);
        expect(harness.calls).to.include('cancel');
    });

    it('shows the storage problem instead of a link button when safeStorage is unavailable', async () => {
        const harness = createHarness({ storageAvailable: false });
        await harness.section.show();
        expect(harness.section.currentState.kind).to.equal('storage-unavailable');
        expect(harness.section.node.querySelector('.qaap-cloud-link-start')).to.equal(null);

        const other = createHarness();
        other.state.startError = new Error('storage-unavailable');
        await other.section.show();
        click(other, '.qaap-cloud-link-start');
        await flush();
        expect(other.section.currentState.kind).to.equal('storage-unavailable');
    });

    it('waits for keychain permission on macOS, with Check again and no link button', async () => {
        const harness = createHarness({ unreadable: 'macos-keychain' });
        await harness.section.show();
        expect(harness.section.currentState.kind).to.equal('unreadable');
        expect(harness.section.node.textContent).to.contain(
            'Waiting for keychain permission. In the macOS window, enter your password and choose Always Allow.');
        expect(harness.section.node.querySelector('.qaap-cloud-link-start')).to.equal(null);
        expect(harness.section.node.querySelector('.qaap-cloud-link-check-again')).to.not.equal(null);
    });

    it('says the saved link cannot be read right now off macOS, with Check again and no link button', async () => {
        const harness = createHarness({ unreadable: 'other' });
        await harness.section.show();
        expect(harness.section.currentState.kind).to.equal('unreadable');
        expect(harness.section.node.textContent).to.contain('The saved link cannot be read right now.');
        expect(harness.section.node.textContent).not.to.contain('Always Allow');
        expect(harness.section.node.querySelector('.qaap-cloud-link-start')).to.equal(null);
    });

    it('checks again, and shows the account once the link can be read, without linking a second time', async () => {
        const harness = createHarness({ unreadable: 'macos-keychain' });
        await harness.section.show();
        harness.state.status = { enabled: true, storageAvailable: true, cloudUrl: 'https://qaaq.dev', linked: { login: 'alice', deviceName: 'Laptop' } };
        click(harness, '.qaap-cloud-link-check-again');
        await flush();
        expect(harness.section.currentState.kind).to.equal('linked');
        expect(harness.calls.filter(call => call === 'status')).to.have.length(2);
        expect(harness.calls).to.not.include('start');
    });

    it('unlinks an unreadable link from here, and says the cloud could not be told', async () => {
        const harness = createHarness({ unreadable: 'macos-keychain' });
        await harness.section.show();
        harness.state.unlink = { revokedRemotely: false };
        click(harness, '.qaap-cloud-link-unlink');
        await flush();
        expect(harness.calls).to.include('unlink');
        expect(harness.section.currentState.kind).to.equal('not-linked');
        expect(harness.section.node.textContent).to.contain('qaaq.dev could not be reached');
    });

    it('reports a start failure with a retry', async () => {
        const harness = createHarness();
        harness.state.startError = new Error('offline');
        await harness.section.show();
        click(harness, '.qaap-cloud-link-start');
        await flush();
        expect(harness.section.currentState.kind).to.equal('error');
        expect(harness.section.node.querySelector('.qaap-cloud-link-retry')).to.not.equal(null);
    });

    it('unlinks, and says so when the cloud could not be told', async () => {
        const harness = createHarness({ linked: { login: 'alice', deviceName: 'Laptop' } });
        await harness.section.show();
        expect(harness.section.currentState.kind).to.equal('linked');
        harness.state.unlink = { revokedRemotely: false };
        click(harness, '.qaap-cloud-link-unlink');
        await flush();
        expect(harness.section.currentState.kind).to.equal('not-linked');
        expect(harness.section.node.textContent).to.contain('qaaq.dev could not be reached');
    });

    it('tells the user when the link was revoked on qaaq.dev', async () => {
        const harness = createHarness({ revokedRemotely: true });
        await harness.section.show();
        expect(harness.section.node.textContent).to.contain('unlinked from your account on qaaq.dev');
    });

    it('cancels the pending flow when disposed', async () => {
        const harness = createHarness();
        await harness.section.show();
        click(harness, '.qaap-cloud-link-start');
        await flush();
        harness.section.dispose();
        await flush();
        expect(harness.scheduler.timers.size).to.equal(0);
        expect(harness.calls).to.include('cancel');
    });
});

describe('MobileWorkHubCloudLinkSection automatic handoff switch', () => {

    useSuiteJSDOM();

    const create = (options: { linked?: boolean; getError?: boolean; setError?: boolean } = {}): {
        section: MobileWorkHubCloudLinkSection; saved: boolean[]; state: { enabled: boolean };
    } => {
        const state = { enabled: false };
        const saved: boolean[] = [];
        const section = new MobileWorkHubCloudLinkSection({
            scheduler: new ManualScheduler(),
            service: {
                getStatus: async () => ({
                    enabled: true, storageAvailable: true, cloudUrl: 'https://qaaq.dev',
                    ...(options.linked === false ? {} : { linked: { login: 'alice', deviceName: 'Laptop' } }),
                }),
                startLink: async () => PENDING,
                openVerificationPage: async () => undefined,
                pollLink: async () => ({ state: 'pending' as const, interval: 5 }),
                cancelLink: async () => undefined,
                unlink: async () => ({ revokedRemotely: true }),
            },
            autoHandoff: {
                get: async () => {
                    if (options.getError) {
                        throw new Error('backend down');
                    }
                    return { enabled: state.enabled };
                },
                set: async (enabled: boolean) => {
                    if (options.setError) {
                        throw new Error('refused');
                    }
                    saved.push(enabled);
                    state.enabled = enabled;
                    return { enabled };
                },
            },
        });
        document.body.append(section.node);
        return { section, saved, state };
    };

    const input = (section: MobileWorkHubCloudLinkSection): HTMLInputElement | null => section.node.querySelector<HTMLInputElement>('.qaap-cloud-link-auto-input');

    it('shows the switch with its explanation only once linked', async () => {
        const unlinked = create({ linked: false });
        await unlinked.section.show();
        await flush();
        expect(input(unlinked.section)).to.equal(null);
        const { section } = create();
        await section.show();
        await flush();
        expect(input(section)).to.not.equal(null);
        expect(input(section)!.checked).to.equal(false);
        expect(section.node.textContent).to.contain('Move running tasks to the cloud when this computer sleeps');
        expect(section.node.textContent).to.contain('GitHub').and.to.contain('Secret files').and.to.contain('5 MB');
    });

    it('saves the choice through the desktop backend and shows it on', async () => {
        const { section, saved } = create();
        await section.show();
        await flush();
        input(section)!.click();
        await flush();
        expect(saved).to.deep.equal([true]);
        expect(input(section)!.checked).to.equal(true);
        expect(input(section)!.disabled).to.equal(false);
        input(section)!.click();
        await flush();
        expect(saved).to.deep.equal([true, false]);
        expect(input(section)!.checked).to.equal(false);
    });

    it('puts the switch back and says so when the backend refuses', async () => {
        const { section, saved } = create({ setError: true });
        await section.show();
        await flush();
        input(section)!.click();
        await flush();
        expect(saved).to.deep.equal([]);
        expect(input(section)!.checked).to.equal(false);
        expect(section.node.querySelector('.qaap-cloud-link-auto-notice')?.textContent).to.equal('Could not save this setting. Try again.');
    });

    it('hides the switch when the desktop backend cannot be asked', async () => {
        const { section } = create({ getError: true });
        await section.show();
        await flush();
        expect(input(section)).to.equal(null);
        expect(section.node.textContent).to.contain('Linked as @alice');
    });

    it('says so when the opt-in is on but this computer is not linked to the configured cloud, and offers to link it', async () => {
        const state = { enabled: true };
        const section = new MobileWorkHubCloudLinkSection({
            scheduler: new ManualScheduler(),
            // A token for another cloud never counts: the status then has no `linked` account.
            service: {
                getStatus: async () => ({ enabled: true, storageAvailable: true, cloudUrl: 'https://staging.qaaq.dev' }),
                startLink: async () => PENDING,
                openVerificationPage: async () => undefined,
                pollLink: async () => ({ state: 'pending' as const, interval: 5 }),
                cancelLink: async () => undefined,
                unlink: async () => ({ revokedRemotely: true }),
            },
            autoHandoff: { get: async () => ({ enabled: state.enabled }), set: async enabled => ({ enabled }) },
        });
        document.body.append(section.node);
        await section.show();
        await flush();
        expect(section.currentState.kind).to.equal('not-linked');
        const warning = section.node.querySelector('.qaap-cloud-link-auto-not-linked');
        expect(warning?.textContent).to.contain('not linked to staging.qaaq.dev').and.to.contain('nothing will move');
        expect(section.node.querySelector('.qaap-cloud-link-auto-input'), 'no switch until linked').to.equal(null);
        expect(section.node.querySelector('.qaap-cloud-link-start')?.textContent).to.equal('Link to staging.qaaq.dev');
        // Opt-in off: nothing to warn about.
        state.enabled = false;
        await section.show();
        await flush();
        expect(section.node.querySelector('.qaap-cloud-link-auto-not-linked')).to.equal(null);
    });
});
