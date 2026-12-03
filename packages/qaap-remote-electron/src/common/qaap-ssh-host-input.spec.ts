// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { qaapIsValidSshUser, qaapParseSshHostInput } from './qaap-ssh-host-input';

describe('qaapParseSshHostInput ("Other host" form validation)', () => {

    it('accepts host, host:port, an IP address, an alias and a bracketed IPv6 address', () => {
        expect(qaapParseSshHostInput('example.com', 'root')).to.deep.equal({ ok: true, host: 'example.com', port: undefined, user: 'root', target: 'example.com' });
        expect(qaapParseSshHostInput('example.com:2222', 'root')).to.deep.equal({ ok: true, host: 'example.com', port: 2222, user: 'root', target: 'example.com:2222' });
        expect(qaapParseSshHostInput('203.0.113.7', '')).to.deep.equal({ ok: true, host: '203.0.113.7', port: undefined, user: undefined, target: '203.0.113.7' });
        expect(qaapParseSshHostInput('qaap-vps', 'deploy')).to.include({ ok: true, host: 'qaap-vps' });
        expect(qaapParseSshHostInput('[::1]:2200', 'me')).to.include({ ok: true, host: '[::1]', port: 2200, target: '[::1]:2200' });
        expect(qaapParseSshHostInput('[2001:db8::1]', 'me')).to.include({ ok: true, host: '[2001:db8::1]', target: '[2001:db8::1]' });
    });

    it('takes the user from user@host, and trims whitespace around the fields', () => {
        expect(qaapParseSshHostInput('  me@example.com:22  ', '')).to.include({ ok: true, host: 'example.com', port: 22, user: 'me', target: 'example.com:22' });
        expect(qaapParseSshHostInput('me@example.com', ' me ')).to.include({ ok: true, user: 'me' });
    });

    it('does not guess when the host text and the user field name different users', () => {
        expect(qaapParseSshHostInput('me@example.com', 'root')).to.deep.equal({ ok: false, field: 'user', problem: 'user-conflict' });
    });

    it('asks for a host', () => {
        expect(qaapParseSshHostInput('', 'root')).to.deep.equal({ ok: false, field: 'host', problem: 'host-required' });
        expect(qaapParseSshHostInput('   ', '')).to.deep.equal({ ok: false, field: 'host', problem: 'host-required' });
        expect(qaapParseSshHostInput(':22', '')).to.deep.equal({ ok: false, field: 'host', problem: 'host-required' });
    });

    const badHosts = [
        'exa mple.com', 'example.com/path', '-oProxyCommand=x', 'host_name!', '.example.com', 'example.com.', '@example.com',
        '[::1', '[::1]x', '[nope]', 'a'.repeat(254), 'a\u0000b'
    ];
    for (const bad of badHosts) {
        it(`rejects the host ${JSON.stringify(bad.length > 30 ? `${bad.slice(0, 12)}…` : bad)}`, () => {
            const result = qaapParseSshHostInput(bad, 'root');
            expect(result.ok).to.equal(false);
            expect((result as { field: string }).field).to.equal('host');
        });
    }

    for (const port of ['0', '65536', '99999', '-1', 'ssh', '22a', '', '123456']) {
        it(`rejects the port ${JSON.stringify(port)}`, () => {
            expect(qaapParseSshHostInput(`example.com:${port}`, 'root')).to.deep.equal({ ok: false, field: 'host', problem: 'port-invalid' });
        });
    }

    it('accepts the port range limits', () => {
        expect(qaapParseSshHostInput('example.com:1', 'root')).to.include({ ok: true, port: 1 });
        expect(qaapParseSshHostInput('example.com:65535', 'root')).to.include({ ok: true, port: 65535 });
    });

    it('rejects user names that are not users', () => {
        for (const user of ['bad user', '-oProxyCommand=x', 'a:b', 'a/b', 'a@b', 'x'.repeat(129)]) {
            expect(qaapIsValidSshUser(user), user).to.equal(false);
        }
        expect(qaapParseSshHostInput('example.com', '-oProxyCommand=x')).to.deep.equal({ ok: false, field: 'user', problem: 'user-invalid' });
        for (const user of ['root', 'deploy', 'first.last', 'DOMAIN\\me', 'user-1', 'u_2']) {
            expect(qaapIsValidSshUser(user), user).to.equal(true);
        }
    });
});
