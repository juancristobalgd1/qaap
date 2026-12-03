// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapRemoteSshHostList, QaapRemoteSshHostSummary } from '@theia/qaap-remote/lib/common/qaap-remote-ssh-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileWorkHubRemoteServersSection } from './mobile-work-hub-remote-servers-section';

disableImportJSDOM();

const ID = '11111111-2222-4333-8444-555555555555';
const LINE = 'restrict,pty ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGjhyq5YxQienUAafpjo2T0UGvIqcTEZp3yD61KNIo3v qaaq:alice';

const host = (extra: Partial<QaapRemoteSshHostSummary> = {}): QaapRemoteSshHostSummary => ({
    id: ID, label: 'Build box', host: 'build.example.com', port: 22, username: 'deploy', status: 'pending-host-key',
    publicKey: 'ssh-ed25519 AAAA', keyFingerprint: `SHA256:${'A'.repeat(43)}`, authorizedKeysLine: LINE, importedKey: false,
    keyCreatedAt: 1, createdAt: 1, updatedAt: 1, ...extra,
});

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

describe('MobileWorkHubRemoteServersSection', () => {

    useSuiteJSDOM();

    interface Harness {
        section: MobileWorkHubRemoteServersSection;
        calls: string[];
        copied: string[];
        state: { hosts: QaapRemoteSshHostSummary[]; failList: boolean; createError?: string };
    }

    const createHarness = (hosts: QaapRemoteSshHostSummary[] = []): Harness => {
        const calls: string[] = [];
        const copied: string[] = [];
        const state: Harness['state'] = { hosts, failList: false };
        const list = (): QaapRemoteSshHostList => ({ hosts: state.hosts, max: 10, creationsLeftToday: 10 - state.hosts.length });
        const section = new MobileWorkHubRemoteServersSection({
            client: {
                async list(): Promise<QaapRemoteSshHostList> {
                    if (state.failList) {
                        throw new Error('offline');
                    }
                    return list();
                },
                async create(input): Promise<QaapRemoteSshHostSummary> {
                    calls.push(`create:${input.label}:${input.host}:${input.username}`);
                    if (state.createError) {
                        throw new Error(state.createError);
                    }
                    const created = host({ label: input.label, host: input.host, username: input.username });
                    state.hosts = [...state.hosts, created];
                    return created;
                },
                async regenerateKey(id): Promise<QaapRemoteSshHostSummary> {
                    calls.push(`regenerate:${id}`);
                    return host({ authorizedKeysLine: LINE.replace('AAAAC3Nz', 'BBBBC3Nz') });
                },
                async forgetHostKey(id): Promise<QaapRemoteSshHostSummary> {
                    calls.push(`forget:${id}`);
                    state.hosts = state.hosts.map(entry => ({ ...entry, status: 'pending-host-key', hostKey: undefined }));
                    return host();
                },
                async remove(id): Promise<void> {
                    calls.push(`remove:${id}`);
                    state.hosts = state.hosts.filter(entry => entry.id !== id);
                },
            },
            copyText: async text => { copied.push(text); },
        });
        document.body.append(section.node);
        return { section, calls, copied, state };
    };

    const click = (element: Element | null | undefined): void => {
        if (!element) {
            throw new Error('missing element');
        }
        (element as HTMLElement).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    };
    const button = (root: ParentNode, action: string): HTMLButtonElement | null => root.querySelector(`button[data-action="${action}"]`);
    const type = (root: ParentNode, selector: string, value: string): void => {
        (root.querySelector(selector) as HTMLInputElement).value = value;
    };
    const submit = (section: MobileWorkHubRemoteServersSection): void => {
        section.node.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    };

    afterEach(() => document.body.replaceChildren());

    it('shows an empty state and the limits', async () => {
        const { section } = createHarness();
        await section.show();
        expect(section.node.querySelector('.qaap-user-mcp-empty')?.textContent).to.contain('No servers yet');
        expect(section.node.querySelector('.qaap-remote-servers-limits')?.textContent).to.equal('0 of 10 servers. 10 more can be added today.');
    });

    it('says so when the list cannot be loaded, instead of an empty list', async () => {
        const harness = createHarness();
        harness.state.failList = true;
        await harness.section.show();
        expect(harness.section.node.querySelector('.qaap-user-mcp-empty')?.textContent).to.contain('not available');
    });

    it('lists servers with their pending or confirmed host key', async () => {
        const confirmed = host({ id: '22222222-2222-4333-8444-555555555555', label: 'Prod', status: 'host-key-confirmed', hostKey: { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${'B'.repeat(43)}`, confirmedAt: 5 } });
        const { section } = createHarness([host(), confirmed]);
        await section.show();
        const rows = [...section.node.querySelectorAll<HTMLElement>('.qaap-remote-servers-row')];
        expect(rows.map(row => row.dataset.status)).to.deep.equal(['pending-host-key', 'host-key-confirmed']);
        expect(rows[0].querySelector('.qaap-user-mcp-badge')?.textContent).to.equal('Host key pending');
        expect(rows[0].querySelector('.qaap-user-mcp-host')?.textContent).to.equal('deploy@build.example.com');
        expect(rows[1].querySelector('.qaap-user-mcp-badge')?.textContent).to.equal('Host key confirmed');
        expect(rows[1].querySelector('.qaap-user-mcp-detail')?.textContent).to.contain(`SHA256:${'B'.repeat(43)}`);
        // Forgetting a fingerprint is only offered where there is one.
        expect(button(rows[0], 'forget')).to.equal(null);
        expect(button(rows[1], 'forget')).to.not.equal(null);
    });

    it('keeps "Test connection" disabled with "Coming soon"', async () => {
        const { section } = createHarness([host()]);
        await section.show();
        const test = button(section.node, 'test')!;
        expect(test.disabled).to.equal(true);
        expect(test.textContent).to.equal('Test connection');
        expect(test.title).to.equal('Coming soon');
        expect(section.node.querySelector('.qaap-user-mcp-actions')?.textContent).to.contain('Coming soon');
    });

    describe('adding', () => {
        it('creates the server, closes the form and opens the authorized_keys line to copy', async () => {
            const harness = createHarness();
            const { section } = harness;
            await section.show();
            click(section.node.querySelector('.qaap-user-mcp-add'));
            expect(section.node.querySelector('form')!.hidden).to.equal(false);
            type(section.node, '.qaap-remote-servers-label-input', ' Build box ');
            type(section.node, '.qaap-remote-servers-host-input', 'build.example.com');
            type(section.node, '.qaap-remote-servers-username-input', 'deploy');
            submit(section);
            await flush();
            expect(harness.calls).to.deep.equal(['create:Build box:build.example.com:deploy']);
            expect(section.node.querySelector('form')!.hidden).to.equal(true);
            expect(section.node.querySelector('[data-role="authorized-keys-line"]')?.textContent).to.equal(LINE);
            click(button(section.node, 'copy'));
            await flush();
            expect(harness.copied).to.deep.equal([LINE]);
            expect(section.node.querySelector('.qaap-user-mcp-notice')?.textContent).to.contain('Copied');
        });

        it('asks for every field before calling the server', async () => {
            const harness = createHarness();
            await harness.section.show();
            click(harness.section.node.querySelector('.qaap-user-mcp-add'));
            type(harness.section.node, '.qaap-remote-servers-label-input', 'x');
            submit(harness.section);
            await flush();
            expect(harness.calls).to.deep.equal([]);
            expect(harness.section.node.querySelector('.qaap-user-mcp-form-status')?.textContent).to.contain('Enter a name');
        });

        it('shows why the server refused (for example a blocked host) and keeps the form open', async () => {
            const harness = createHarness();
            harness.state.createError = 'That address is private or reserved. Use the public address of your server.';
            await harness.section.show();
            click(harness.section.node.querySelector('.qaap-user-mcp-add'));
            type(harness.section.node, '.qaap-remote-servers-label-input', 'Metadata');
            type(harness.section.node, '.qaap-remote-servers-host-input', '169.254.169.254');
            type(harness.section.node, '.qaap-remote-servers-username-input', 'root');
            submit(harness.section);
            await flush();
            const status = harness.section.node.querySelector('.qaap-user-mcp-form-status')!;
            expect(status.textContent).to.contain('private or reserved');
            expect(status.classList.contains('theia-mod-error')).to.equal(true);
            expect(harness.section.node.querySelector('form')!.hidden).to.equal(false);
        });

        it('disables Add once the limit is reached', async () => {
            const many = Array.from({ length: 10 }, (_, index) => host({ id: `00000000-0000-4000-8000-00000000000${index % 10}`.slice(0, 36), label: `h${index}` }));
            const { section } = createHarness(many);
            await section.show();
            expect((section.node.querySelector('.qaap-user-mcp-add') as HTMLButtonElement).disabled).to.equal(true);
        });
    });

    describe('row actions', () => {
        it('shows and hides the key of an existing server', async () => {
            const { section } = createHarness([host()]);
            await section.show();
            expect(section.node.querySelector('[data-role="authorized-keys-line"]')).to.equal(null);
            click(button(section.node, 'show-key'));
            expect(section.node.querySelector('[data-role="authorized-keys-line"]')?.textContent).to.equal(LINE);
            click(button(section.node, 'show-key'));
            expect(section.node.querySelector('[data-role="authorized-keys-line"]')).to.equal(null);
        });

        it('asks before regenerating, then opens the new line', async () => {
            const harness = createHarness([host()]);
            await harness.section.show();
            click(button(harness.section.node, 'regenerate'));
            expect(harness.calls).to.deep.equal([]);
            expect(harness.section.node.querySelector('.qaap-user-mcp-prompt-text')?.textContent).to.contain('stops working');
            click(button(harness.section.node, 'cancel'));
            expect(harness.section.node.querySelector('.qaap-user-mcp-prompt')).to.equal(null);
            click(button(harness.section.node, 'regenerate'));
            click(button(harness.section.node, 'confirm'));
            await flush();
            expect(harness.calls).to.deep.equal([`regenerate:${ID}`]);
            expect(harness.section.node.querySelector('[data-role="authorized-keys-line"]')).to.not.equal(null);
        });

        it('asks before forgetting a fingerprint and before removing a server', async () => {
            const harness = createHarness([host({ status: 'host-key-confirmed', hostKey: { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${'B'.repeat(43)}`, confirmedAt: 5 } })]);
            await harness.section.show();
            click(button(harness.section.node, 'forget'));
            expect(harness.calls).to.deep.equal([]);
            click(button(harness.section.node, 'confirm'));
            await flush();
            expect(harness.calls).to.deep.equal([`forget:${ID}`]);
            expect(harness.section.node.querySelector('.qaap-remote-servers-row')?.getAttribute('data-status')).to.equal('pending-host-key');

            click(button(harness.section.node, 'remove'));
            expect(harness.section.node.querySelector('.qaap-user-mcp-prompt-text')?.textContent).to.contain('Remove Build box?');
            click(button(harness.section.node, 'confirm'));
            await flush();
            expect(harness.calls).to.deep.equal([`forget:${ID}`, `remove:${ID}`]);
            expect(harness.section.node.querySelector('.qaap-remote-servers-row')).to.equal(null);
        });
    });

    it('inserts server-provided text as text, never as markup', async () => {
        const { section } = createHarness([host({ label: '<img src=x onerror=alert(1)>', host: 'a.example.com', username: 'u' })]);
        await section.show();
        expect(section.node.querySelector('img')).to.equal(null);
        expect(section.node.querySelector('.qaap-user-mcp-name')?.textContent).to.equal('<img src=x onerror=alert(1)>');
    });
});
