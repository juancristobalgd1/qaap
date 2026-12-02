// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapUserMcpConnectResult, QaapUserMcpStatus } from '../common/qaap-user-mcp-protocol';
import { QaapUserMcpConnectFlow } from './qaap-user-mcp-connect-flow';

const status = (state: QaapUserMcpStatus['state'], extra: Partial<QaapUserMcpStatus> = {}): QaapUserMcpStatus => ({ id: 'id', state, updatedAt: 1, ...extra });

interface FakeWindow {
    closed: boolean;
    opener: unknown;
    location: { href: string };
    close(): void;
}

function setup(result: () => Promise<QaapUserMcpConnectResult>, options: { block?: boolean } = {}): {
    flow: QaapUserMcpConnectFlow;
    log: string[];
    opened: FakeWindow[];
} {
    const log: string[] = [];
    const opened: FakeWindow[] = [];
    const win = {
        open: (url?: string | URL, target?: string): Window | null => {
            log.push(`open:${String(url)}:${target}`);
            if (options.block) {
                return null;
            }
            const fake: FakeWindow = {
                closed: false,
                opener: 'app',
                location: { href: String(url) },
                close: () => { fake.closed = true; log.push('close'); },
            };
            opened.push(fake);
            return fake as unknown as Window;
        },
    };
    const client = {
        connect: async (id: string): Promise<QaapUserMcpConnectResult> => {
            log.push(`connect:${id}`);
            return result();
        },
    };
    return { flow: new QaapUserMcpConnectFlow(client, win), log, opened };
}

describe('QaapUserMcpConnectFlow', () => {

    it('opens about:blank synchronously inside the click, before the gateway is asked', async () => {
        const { flow, log, opened } = setup(async () => ({
            kind: 'authorization', authorizationUrl: 'https://auth.example.com/authorize?state=s', expiresAt: 9, status: status('connecting'),
        }));

        const outcome = flow.start('id');
        // Nothing awaited yet: the window is already reserved and the request not yet answered.
        expect(log[0]).to.equal('open:about:blank:_blank');
        expect(opened).to.have.length(1);
        expect(opened[0].location.href).to.equal('about:blank');

        const result = await outcome;
        expect(log).to.deep.equal(['open:about:blank:_blank', 'connect:id']);
        expect(opened[0].location.href).to.equal('https://auth.example.com/authorize?state=s');
        // `null`, not `undefined`: only null severs the opener (HTML spec), anything else shadows it.
        expect(opened[0].opener).to.equal(null);
        expect(result).to.deep.include({ kind: 'opened', expiresAt: 9 });
    });

    it('runs the preparation (allowing a host) after the window is reserved and before connecting', async () => {
        const { flow, log } = setup(async () => ({ kind: 'connected', status: status('connected') }));
        await flow.start('id', async () => { log.push('prepare'); });
        expect(log).to.deep.equal(['open:about:blank:_blank', 'prepare', 'connect:id', 'close']);
    });

    it('closes the reserved window when the server connects without a sign-in', async () => {
        const { flow, opened } = setup(async () => ({ kind: 'connected', status: status('connected') }));
        expect(await flow.start('id')).to.deep.include({ kind: 'connected' });
        expect(opened[0].closed).to.equal(true);
    });

    it('closes the reserved window and reports why when the server cannot connect', async () => {
        const { flow, opened } = setup(async () => ({ kind: 'unavailable', status: status('needs-attention', { detail: 'secrets-unreadable' }) }));
        const outcome = await flow.start('id');
        expect(outcome.kind).to.equal('unavailable');
        expect(opened[0].closed).to.equal(true);
    });

    it('closes the reserved window when the request fails, and rethrows', async () => {
        const { flow, opened } = setup(async () => { throw new Error('offline'); });
        let thrown: unknown;
        try {
            await flow.start('id');
        } catch (error) {
            thrown = error;
        }
        expect((thrown as Error).message).to.equal('offline');
        expect(opened[0].closed).to.equal(true);
    });

    it('hands the URL back as a link when the browser blocked the window', async () => {
        const { flow } = setup(async () => ({
            kind: 'authorization', authorizationUrl: 'https://auth.example.com/authorize', expiresAt: 5, status: status('connecting'),
        }), { block: true });
        const outcome = await flow.start('id');
        expect(outcome).to.deep.include({ kind: 'blocked', authorizationUrl: 'https://auth.example.com/authorize' });
    });

    it('never navigates to a URL that is not a plain https URL on a public-looking host', async () => {
        for (const bad of [
            'javascript:alert(1)',
            'data:text/html,<script>alert(1)</script>',
            'http://auth.example.com/authorize',
            'https://user:pass@auth.example.com/authorize',
            'https://127.0.0.1/authorize',
            'https://[::1]/authorize',
            'https://localhost/authorize',
            'https://internal/authorize',
            '//evil.example/authorize',
            'not a url',
            '',
        ]) {
            const { flow, opened } = setup(async () => ({ kind: 'authorization', authorizationUrl: bad, expiresAt: 5, status: status('connecting') }));
            const outcome = await flow.start('id');
            expect(outcome.kind, bad).to.equal('unavailable');
            expect(opened[0].location.href, bad).to.equal('about:blank');
            expect(opened[0].closed, bad).to.equal(true);
        }
    });

    it('normalizes the URL it navigates to', () => {
        expect(QaapUserMcpConnectFlow.safeAuthorizationUrl('HTTPS://Auth.Example.com:443/a b?x=1')).to.equal('https://auth.example.com/a%20b?x=1');
        expect(QaapUserMcpConnectFlow.safeAuthorizationUrl('https://' + 'a'.repeat(5000) + '.example.com')).to.equal(undefined);
    });
});
