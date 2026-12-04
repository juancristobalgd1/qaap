// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapRemoteSshHostList, QaapRemoteSshHostSummary, QaapRemoteSshTestResult } from '@theia/qaap-remote/lib/common/qaap-remote-ssh-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileWorkHubRemoteServersSection } from './mobile-work-hub-remote-servers-section';

disableImportJSDOM();

const ID = '11111111-2222-4333-8444-555555555555';
const LINE = 'restrict,pty ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGjhyq5YxQienUAafpjo2T0UGvIqcTEZp3yD61KNIo3v qaaq:alice';

const PIN = { algorithm: 'ssh-ed25519', fingerprint: `SHA256:${'B'.repeat(43)}` };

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
        state: { hosts: QaapRemoteSshHostSummary[]; failList: boolean; createError?: string; testResult: QaapRemoteSshTestResult | Error; confirmError?: string; testGate?: Promise<void> };
    }

    const createHarness = (hosts: QaapRemoteSshHostSummary[] = []): Harness => {
        const calls: string[] = [];
        const copied: string[] = [];
        const state: Harness['state'] = { hosts, failList: false, testResult: { status: 'ok', hostKey: PIN } };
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
                async test(id): Promise<QaapRemoteSshTestResult> {
                    calls.push(`test:${id}`);
                    await state.testGate;
                    if (state.testResult instanceof Error) {
                        throw state.testResult;
                    }
                    return state.testResult;
                },
                async confirmHostKey(id, token): Promise<QaapRemoteSshHostSummary> {
                    calls.push(`confirm:${id}:${token}`);
                    if (state.confirmError) {
                        throw new Error(state.confirmError);
                    }
                    state.hosts = state.hosts.map(entry => ({ ...entry, status: 'host-key-confirmed', hostKey: { ...PIN, confirmedAt: 1 } }));
                    return host({ status: 'host-key-confirmed' });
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

    describe('test connection', () => {
        const testBox = (section: MobileWorkHubRemoteServersSection): HTMLElement | null => section.node.querySelector('.qaap-remote-servers-test');

        it('offers "Test connection" as an enabled action', async () => {
            const { section } = createHarness([host()]);
            await section.show();
            const test = button(section.node, 'test')!;
            expect(test.disabled).to.equal(false);
            expect(test.textContent).to.equal('Test connection');
            expect(section.node.textContent).to.not.contain('Coming soon');
        });

        it('shows "connecting" while the test runs and does not start a second one', async () => {
            const harness = createHarness([host()]);
            let release!: () => void;
            harness.state.testGate = new Promise<void>(resolve => { release = resolve; });
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            expect(testBox(harness.section)?.dataset.test).to.equal('connecting');
            expect(testBox(harness.section)?.textContent).to.contain('Connecting to build.example.com');
            expect(button(harness.section.node, 'test')!.disabled).to.equal(true);
            release();
            await flush();
            expect(harness.calls.filter(call => call.startsWith('test:'))).to.have.length(1);
        });

        it('shows a new fingerprint to compare and pins it only on Confirm, sending just the token', async () => {
            const harness = createHarness([host()]);
            harness.state.testResult = { status: 'host-key-unconfirmed', hostKey: PIN, confirmToken: 'one-use-token-value', expiresInSeconds: 300 };
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            const box = testBox(harness.section)!;
            expect(box.dataset.test).to.equal('confirm');
            expect(box.querySelector('[data-role="presented-fingerprint"]')?.textContent).to.equal(`ssh-ed25519 SHA256:${'B'.repeat(43)}`);
            expect(box.textContent).to.contain('ssh-keygen -lf');
            expect(harness.calls.some(call => call.startsWith('confirm:'))).to.equal(false);
            click(button(box, 'confirm-fingerprint'));
            await flush();
            expect(harness.calls).to.include(`confirm:${ID}:one-use-token-value`);
            expect(testBox(harness.section)).to.equal(null);
            expect(harness.section.node.querySelector('.qaap-user-mcp-badge')?.textContent).to.equal('Host key confirmed');
            expect(harness.section.node.querySelector('.qaap-user-mcp-notice')?.textContent).to.contain('Fingerprint confirmed');
        });

        it('cancelling the confirmation pins nothing', async () => {
            const harness = createHarness([host()]);
            harness.state.testResult = { status: 'host-key-unconfirmed', hostKey: PIN, confirmToken: 'one-use-token-value', expiresInSeconds: 300 };
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            click(button(testBox(harness.section)!, 'cancel-fingerprint'));
            await flush();
            expect(testBox(harness.section)).to.equal(null);
            expect(harness.calls.some(call => call.startsWith('confirm:'))).to.equal(false);
        });

        it('says why a confirmation failed (for example it expired) and offers the test again', async () => {
            const harness = createHarness([host()]);
            harness.state.testResult = { status: 'host-key-unconfirmed', hostKey: PIN, confirmToken: 'one-use-token-value', expiresInSeconds: 300 };
            harness.state.confirmError = 'The fingerprint confirmation expired. Test the connection again.';
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            click(button(testBox(harness.section)!, 'confirm-fingerprint'));
            await flush();
            expect(testBox(harness.section)?.dataset.test).to.equal('error');
            expect(testBox(harness.section)?.textContent).to.contain('expired');
            expect(button(harness.section.node, 'test')!.disabled).to.equal(false);
        });

        it('reports success with the server version', async () => {
            const harness = createHarness([host({ status: 'host-key-confirmed', hostKey: { ...PIN, confirmedAt: 1 } })]);
            harness.state.testResult = { status: 'ok', hostKey: PIN, serverVersion: 'OpenSSH_9.6p1' };
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            expect(testBox(harness.section)?.dataset.test).to.equal('ok');
            expect(testBox(harness.section)?.textContent).to.equal('Connected. The server is running OpenSSH_9.6p1.');
        });

        it('blocks and explains a changed fingerprint, with no way to accept it from the test', async () => {
            const harness = createHarness([host({ status: 'host-key-confirmed', hostKey: { ...PIN, confirmedAt: 1 } })]);
            harness.state.testResult = { status: 'host-key-changed', expected: PIN, presented: { ...PIN, fingerprint: `SHA256:${'C'.repeat(43)}` } };
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            const box = testBox(harness.section)!;
            expect(box.dataset.test).to.equal('changed');
            expect(box.textContent).to.contain('Connection blocked');
            expect(box.textContent).to.contain('Forget fingerprint');
            expect(button(box, 'confirm-fingerprint')).to.equal(null);
        });

        it('tells the user what to do when the key was refused', async () => {
            const harness = createHarness([host({ status: 'host-key-confirmed', hostKey: { ...PIN, confirmedAt: 1 } })]);
            harness.state.testResult = { status: 'auth-rejected', hostKey: PIN };
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            expect(testBox(harness.section)?.textContent).to.contain('refused the key');
            expect(testBox(harness.section)?.textContent).to.contain('authorized_keys');
        });

        it('explains every unreachable reason in plain language', async () => {
            const expectations: Array<[QaapRemoteSshTestResult & { status: 'unreachable' }, string]> = [
                [{ status: 'unreachable', reason: 'timeout' }, 'did not answer in time'],
                [{ status: 'unreachable', reason: 'refused' }, 'refused the connection'],
                [{ status: 'unreachable', reason: 'unreachable' }, 'Could not reach'],
                [{ status: 'unreachable', reason: 'blocked-address' }, 'private or internal'],
                [{ status: 'unreachable', reason: 'protocol' }, 'not as an SSH server'],
                [{ status: 'unreachable', reason: 'proxy-denied' }, 'did not allow'],
                [{ status: 'unreachable', reason: 'proxy-auth' }, 'Contact support'],
            ];
            for (const [result, text] of expectations) {
                const harness = createHarness([host()]);
                harness.state.testResult = result;
                await harness.section.show();
                click(button(harness.section.node, 'test'));
                await flush();
                expect(testBox(harness.section)?.textContent, result.reason).to.contain(text);
                harness.section.dispose();
            }
        });

        it('shows the refusal (rate limit, no tenant) as the server wrote it', async () => {
            const harness = createHarness([host()]);
            harness.state.testResult = new Error('Too many connection attempts. Wait a little and try again.');
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            expect(testBox(harness.section)?.dataset.test).to.equal('error');
            expect(testBox(harness.section)?.textContent).to.equal('Too many connection attempts. Wait a little and try again.');
        });

        it('inserts text from the server as text, and a removed server loses its result', async () => {
            const harness = createHarness([host()]);
            harness.state.testResult = new Error('<img src=x onerror=alert(1)>');
            await harness.section.show();
            click(button(harness.section.node, 'test'));
            await flush();
            expect(testBox(harness.section)?.querySelector('img')).to.equal(null);
            click(button(harness.section.node, 'remove'));
            click(button(harness.section.node, 'confirm'));
            await flush();
            expect(testBox(harness.section)).to.equal(null);
        });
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
