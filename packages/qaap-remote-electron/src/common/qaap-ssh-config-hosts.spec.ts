// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import SshConfig from 'ssh-config';
import { qaapSshConfigHostDetail, qaapSshConfigHosts } from './qaap-ssh-config-hosts';

describe('qaap ssh config hosts', () => {

    const hostsOf = (text: string) => qaapSshConfigHosts(SshConfig.parse(text));

    it('lists concrete Host entries with HostName, User and Port', () => {
        const hosts = hostsOf([
            'Host prod',
            '  HostName 203.0.113.7',
            '  User deploy',
            '  Port 2222',
            '',
            'Host dev',
            '  HostName dev.example.com',
            '',
            'Host bare',
            '  User me'
        ].join('\n'));
        expect(hosts).to.deep.equal([
            { alias: 'prod', hostName: '203.0.113.7', user: 'deploy', port: '2222' },
            { alias: 'dev', hostName: 'dev.example.com', user: undefined, port: undefined },
            { alias: 'bare', hostName: undefined, user: 'me', port: undefined }
        ]);
    });

    it('skips wildcard, negated and tokenised patterns, including "Host *"', () => {
        const hosts = hostsOf([
            'Host *',
            '  ServerAliveInterval 30',
            'Host *.example.com',
            '  User x',
            'Host web?',
            'Host !internal',
            'Host %h-jump',
            'Host real',
            '  HostName real.example.com'
        ].join('\n'));
        expect(hosts.map(host => host.alias)).to.deep.equal(['real']);
    });

    it('expands "Host a b" into both aliases and skips the patterns in the same line', () => {
        const hosts = hostsOf('Host alpha beta *.corp\n  User u\n');
        expect(hosts.map(host => host.alias)).to.deep.equal(['alpha', 'beta']);
        expect(hosts.every(host => host.user === 'u')).to.equal(true);
    });

    it('lists an alias once', () => {
        expect(hostsOf('Host dup\n  HostName a\nHost dup\n  HostName b\n').map(host => host.hostName)).to.deep.equal(['a']);
    });

    it('is case-insensitive about directive names and ignores Match blocks and comments', () => {
        const hosts = hostsOf([
            '# comment',
            'host lower',
            '  hostname lower.example.com',
            '  user u',
            'Match host foo',
            '  User ignored'
        ].join('\n'));
        expect(hosts).to.deep.equal([{ alias: 'lower', hostName: 'lower.example.com', user: 'u', port: undefined }]);
    });

    it('does not list the HostName as a separate host when it equals the alias', () => {
        expect(hostsOf('Host same\n  HostName same\n')[0].hostName).to.equal(undefined);
    });

    it('is empty for an empty config', () => {
        expect(hostsOf('')).to.deep.equal([]);
    });

    it('formats user@host:port, hiding the default port', () => {
        expect(qaapSshConfigHostDetail({ alias: 'a', hostName: 'h.example.com', user: 'u', port: '2222' })).to.equal('u@h.example.com:2222');
        expect(qaapSshConfigHostDetail({ alias: 'a', hostName: 'h.example.com', user: 'u', port: '22' })).to.equal('u@h.example.com');
        expect(qaapSshConfigHostDetail({ alias: 'a' })).to.equal('a');
    });
});
