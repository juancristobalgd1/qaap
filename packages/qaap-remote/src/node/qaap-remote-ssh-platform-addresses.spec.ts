// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapRemoteSshAddressClassifier } from './qaap-remote-ssh-address-classifier';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshPlatformAddresses } from './qaap-remote-ssh-platform-addresses';

/** Resolves from a table instead of the network. */
class TableResolvingAddresses extends QaapRemoteSshPlatformAddresses {
    readonly lookups: string[] = [];
    constructor(public table: Record<string, string[] | Error>) {
        super();
    }
    protected override async lookup(name: string): Promise<string[]> {
        this.lookups.push(name);
        const answer = this.table[name];
        if (!answer || answer instanceof Error) {
            throw answer ?? new Error('NXDOMAIN');
        }
        return answer;
    }
}

describe('QaapRemoteSshPlatformAddresses', () => {
    const ENV_NAMES = ['QAAP_PUBLIC_HOST', 'QAAP_PUBLIC_ALIAS_HOSTS', 'QAAP_REMOTE_SSH_BLOCKED_ADDRESSES', 'QAAP_REMOTE_SSH', 'QAAP_TENANT_BACKEND_MODE'];
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const name of ENV_NAMES) {
            saved[name] = process.env[name];
            delete process.env[name];
        }
    });

    afterEach(() => {
        for (const name of ENV_NAMES) {
            if (saved[name] === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = saved[name];
            }
        }
    });

    const validatorWith = (platformAddresses: QaapRemoteSshPlatformAddresses): QaapRemoteSshHostValidator => {
        const validator = new QaapRemoteSshHostValidator();
        Object.assign(validator, { classifier: new QaapRemoteSshAddressClassifier(), platformAddresses });
        return validator;
    };
    const rejection = (validator: QaapRemoteSshHostValidator, host: string): string | undefined => {
        const verdict = validator.validate(host);
        return verdict.ok ? undefined : verdict.code;
    };

    describe('block list (QAAP_REMOTE_SSH_BLOCKED_ADDRESSES)', () => {
        it('blocks listed IPs and CIDRs, v4 and v6, and nothing else', () => {
            process.env.QAAP_REMOTE_SSH_BLOCKED_ADDRESSES = ' 8.8.4.4 , 203.0.114.0/24, 2a00:1450::/32, nonsense, 10.0.0.0/99, 1.2.3.4/8/9 ';
            const addresses = new QaapRemoteSshPlatformAddresses();
            expect(addresses.check('8.8.4.4')).to.equal('configured');
            expect(addresses.check('203.0.114.10')).to.equal('configured');
            expect(addresses.check('203.0.114.255')).to.equal('configured');
            expect(addresses.check('2a00:1450::7')).to.equal('configured');
            expect(addresses.check('8.8.8.8')).to.equal(undefined);
            expect(addresses.check('203.0.115.1')).to.equal(undefined);
            expect(addresses.check('2a00:1451::1')).to.equal(undefined);
            expect(addresses.check('1.2.3.4')).to.equal(undefined);
            expect(addresses.check('not-an-ip')).to.equal(undefined);
        });

        it('follows the variable when it changes and blocks nothing when it is unset', () => {
            const addresses = new QaapRemoteSshPlatformAddresses();
            expect(addresses.isBlocked('203.0.114.10')).to.equal(false);
            process.env.QAAP_REMOTE_SSH_BLOCKED_ADDRESSES = '203.0.114.0/24';
            expect(addresses.isBlocked('203.0.114.10')).to.equal(true);
            process.env.QAAP_REMOTE_SSH_BLOCKED_ADDRESSES = '';
            expect(addresses.isBlocked('203.0.114.10')).to.equal(false);
        });

        it('makes the validator refuse a listed IP literal', () => {
            process.env.QAAP_REMOTE_SSH_BLOCKED_ADDRESSES = '203.0.114.0/24,8.8.4.4';
            const validator = validatorWith(new QaapRemoteSshPlatformAddresses());
            expect(rejection(validator, '203.0.114.10')).to.equal('blocked-address');
            expect(rejection(validator, '8.8.4.4')).to.equal('blocked-address');
            expect(rejection(validator, '8.8.8.8')).to.equal(undefined);
        });
    });

    describe('platform addresses (QAAP_PUBLIC_HOST)', () => {
        // 203.0.113.0/24 is documentation space: the classifier already refuses it, so a public-looking neighbour stands in.
        const PLATFORM_IP = '203.0.114.10';

        it('resolves QAAP_PUBLIC_HOST, staging.<it> and the aliases, and blocks what they resolve to', async () => {
            process.env.QAAP_PUBLIC_HOST = 'https://platform.example.org:3000';
            process.env.QAAP_PUBLIC_ALIAS_HOSTS = 'alias.example.net, www.example.org';
            const addresses = new TableResolvingAddresses({
                'platform.example.org': [PLATFORM_IP, '2a00:1450::10'],
                'staging.platform.example.org': ['203.0.114.11'],
                'alias.example.net': ['203.0.114.12'],
                'www.example.org': new Error('SERVFAIL'),
            });
            expect(addresses.check(PLATFORM_IP)).to.equal(undefined);
            await addresses.refresh();
            expect(addresses.lookups.sort()).to.deep.equal(['alias.example.net', 'platform.example.org', 'staging.platform.example.org', 'www.example.org']);
            for (const blocked of [PLATFORM_IP, '2a00:1450::10', '203.0.114.11', '203.0.114.12']) {
                expect(addresses.check(blocked), blocked).to.equal('platform');
            }
            expect(addresses.check('203.0.114.13')).to.equal(undefined);
            const validator = validatorWith(addresses);
            expect(rejection(validator, PLATFORM_IP)).to.equal('product-domain');
            expect(rejection(validator, '2a00:1450::10')).to.equal('product-domain');
            expect(rejection(validator, '203.0.114.13')).to.equal(undefined);
            // The alias names themselves are the platform's too.
            expect(rejection(validator, 'alias.example.net')).to.equal('product-domain');
            expect(rejection(validator, 'sub.alias.example.net')).to.equal('product-domain');
        });

        it('keeps the previous addresses of a name whose lookup later fails', async () => {
            process.env.QAAP_PUBLIC_HOST = 'platform.example.org';
            const addresses = new TableResolvingAddresses({ 'platform.example.org': [PLATFORM_IP], 'staging.platform.example.org': [] });
            await addresses.refresh();
            addresses.table = { 'platform.example.org': new Error('timeout'), 'staging.platform.example.org': [] };
            await addresses.refresh();
            expect(addresses.check(PLATFORM_IP)).to.equal('platform');
            addresses.table = { 'platform.example.org': ['203.0.114.99'], 'staging.platform.example.org': [] };
            await addresses.refresh();
            expect(addresses.check(PLATFORM_IP)).to.equal(undefined);
            expect(addresses.check('203.0.114.99')).to.equal('platform');
        });

        it('blocks the literal IP of QAAP_PUBLIC_HOST without any lookup', () => {
            process.env.QAAP_PUBLIC_HOST = 'http://198.51.101.5:3000';
            const addresses = new TableResolvingAddresses({});
            expect(addresses.check('198.51.101.5')).to.equal('platform');
            expect(addresses.lookups).to.deep.equal([]);
        });

        it('looks names up at startup only in the control plane with the feature on', async () => {
            process.env.QAAP_PUBLIC_HOST = 'platform.example.org';
            const off = new TableResolvingAddresses({ 'platform.example.org': [PLATFORM_IP] });
            off.onStart();
            expect(off.lookups).to.deep.equal([]);
            process.env.QAAP_REMOTE_SSH = '1';
            const on = new TableResolvingAddresses({ 'platform.example.org': [PLATFORM_IP], 'staging.platform.example.org': [] });
            on.onStart();
            expect(on.lookups).to.include('platform.example.org');
            await on.refresh();
            expect(on.check(PLATFORM_IP)).to.equal('platform');
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            const tenant = new TableResolvingAddresses({ 'platform.example.org': [PLATFORM_IP] });
            tenant.onStart();
            expect(tenant.lookups).to.deep.equal([]);
        });

        it('exposes the check F2b runs on the address a user host name resolved to', async () => {
            process.env.QAAP_PUBLIC_HOST = 'platform.example.org';
            process.env.QAAP_REMOTE_SSH_BLOCKED_ADDRESSES = '203.0.114.0/24';
            const addresses = new TableResolvingAddresses({ 'platform.example.org': ['8.8.4.4'], 'staging.platform.example.org': [] });
            await addresses.refresh();
            expect(addresses.isBlocked('8.8.4.4')).to.equal(true);
            expect(addresses.isBlocked('203.0.114.77')).to.equal(true);
            expect(addresses.isBlocked('8.8.8.8')).to.equal(false);
        });
    });

    describe('addresses for the tenant proxies (proxyAddresses)', () => {
        it('lists what the platform names resolved to, its IP literal and the single addresses of the block list, sorted', async () => {
            process.env.QAAP_PUBLIC_HOST = 'platform.example.org';
            process.env.QAAP_PUBLIC_ALIAS_HOSTS = '198.51.101.5';
            process.env.QAAP_REMOTE_SSH_BLOCKED_ADDRESSES = '8.8.4.4, 1.1.1.1/32, 2a00:1450::7/128, 2a00:1451::7';
            const addresses = new TableResolvingAddresses({ 'platform.example.org': ['203.0.114.10', '2A00:1450::10'], 'staging.platform.example.org': [] });
            expect(addresses.proxyAddresses().addresses).to.deep.equal(['1.1.1.1', '198.51.101.5', '2a00:1450::7', '2a00:1451::7', '8.8.4.4']);
            await addresses.refresh();
            expect(addresses.proxyAddresses()).to.deep.equal({
                addresses: ['1.1.1.1', '198.51.101.5', '203.0.114.10', '2a00:1450::10', '2a00:1450::7', '2a00:1451::7', '8.8.4.4'],
                skipped: [],
            });
        });

        it('reports the block-list ranges a literal-only proxy file cannot hold, and ignores junk', () => {
            process.env.QAAP_REMOTE_SSH_BLOCKED_ADDRESSES = '203.0.114.0/24, 2a00:1450::/32, nonsense, 10.0.0.0/99, 1.2.3.4/8/9, 8.8.4.4';
            expect(new QaapRemoteSshPlatformAddresses().proxyAddresses()).to.deep.equal({
                addresses: ['8.8.4.4'],
                skipped: ['203.0.114.0/24', '2a00:1450::/32'],
            });
        });

        it('is empty when nothing is configured', () => {
            expect(new QaapRemoteSshPlatformAddresses().proxyAddresses()).to.deep.equal({ addresses: [], skipped: [] });
        });

        it('fires onDidChangeAddresses only when a refresh changed the set', async () => {
            process.env.QAAP_PUBLIC_HOST = 'platform.example.org';
            const addresses = new TableResolvingAddresses({ 'platform.example.org': ['203.0.114.10'], 'staging.platform.example.org': [] });
            let fired = 0;
            addresses.onDidChangeAddresses(() => fired++);
            await addresses.refresh();
            expect(fired).to.equal(1);
            await addresses.refresh();
            expect(fired).to.equal(1);
            addresses.table = { 'platform.example.org': new Error('timeout'), 'staging.platform.example.org': [] };
            await addresses.refresh();
            expect(fired).to.equal(1);
            addresses.table = { 'platform.example.org': ['203.0.114.99'], 'staging.platform.example.org': [] };
            await addresses.refresh();
            expect(fired).to.equal(2);
        });

        it('whenResolved starts the first lookup once, waits for it and never retries a failed one', async () => {
            process.env.QAAP_REMOTE_SSH = '1';
            process.env.QAAP_PUBLIC_HOST = 'platform.example.org';
            const addresses = new TableResolvingAddresses({ 'platform.example.org': new Error('SERVFAIL'), 'staging.platform.example.org': [] });
            await addresses.whenResolved();
            const afterFirst = addresses.lookups.length;
            expect(afterFirst).to.equal(2);
            await addresses.whenResolved();
            expect(addresses.lookups.length).to.equal(afterFirst);
        });

        it('whenResolved does nothing with the feature off or in a tenant backend', async () => {
            process.env.QAAP_PUBLIC_HOST = 'platform.example.org';
            const off = new TableResolvingAddresses({ 'platform.example.org': ['203.0.114.10'] });
            await off.whenResolved();
            expect(off.lookups).to.deep.equal([]);
            process.env.QAAP_REMOTE_SSH = '1';
            process.env.QAAP_TENANT_BACKEND_MODE = '1';
            const tenant = new TableResolvingAddresses({ 'platform.example.org': ['203.0.114.10'] });
            await tenant.whenResolved();
            expect(tenant.lookups).to.deep.equal([]);
        });
    });
});
