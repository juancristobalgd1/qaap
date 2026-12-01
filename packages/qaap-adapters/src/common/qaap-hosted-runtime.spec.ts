// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isQaapHostedEnvironment, isQaapHostedOrTenantBackendRuntime, isQaapTenantBackendRuntime, readQaapHostedRuntime, rememberQaapHostedRuntime,
} from './qaap-hosted-runtime';
import { isQaapTenantBackendMode } from './qaap-tenant-backend-auth';

describe('qaap-hosted-runtime', () => {
    afterEach(() => {
        rememberQaapHostedRuntime(false);
    });

    it('defaults to a local/dev runtime', () => {
        expect(readQaapHostedRuntime()).to.equal(false);
    });

    it('remembers an explicit hosted flag', () => {
        rememberQaapHostedRuntime(true);
        expect(readQaapHostedRuntime()).to.equal(true);
        rememberQaapHostedRuntime(false);
        expect(readQaapHostedRuntime()).to.equal(false);
    });
});

describe('isQaapHostedOrTenantBackendRuntime', () => {
    // The env a per-tenant backend really runs with (prod, 1 Dec 2026).
    const tenantBackend: NodeJS.ProcessEnv = { NODE_ENV: 'development', QAAP_CLOUD_MODE: 'local', QAAP_TENANT_BACKEND_MODE: '1' };

    it('is true in a per-tenant backend, where isQaapHostedEnvironment is false', () => {
        expect(isQaapHostedEnvironment(tenantBackend)).to.equal(false);
        expect(isQaapTenantBackendRuntime(tenantBackend)).to.equal(true);
        expect(isQaapHostedOrTenantBackendRuntime(tenantBackend)).to.equal(true);
    });

    it('is true on a hosted control plane', () => {
        expect(isQaapHostedOrTenantBackendRuntime({ NODE_ENV: 'production' })).to.equal(true);
        expect(isQaapHostedOrTenantBackendRuntime({ QAAP_CLOUD_MODE: 'docker' })).to.equal(true);
    });

    it('is false in local development and on the desktop', () => {
        expect(isQaapHostedOrTenantBackendRuntime({})).to.equal(false);
        expect(isQaapHostedOrTenantBackendRuntime({ NODE_ENV: 'development', QAAP_CLOUD_MODE: 'local' })).to.equal(false);
        expect(isQaapHostedOrTenantBackendRuntime({ QAAP_TENANT_BACKEND_MODE: '0' })).to.equal(false);
    });

    it('agrees with isQaapTenantBackendMode', () => {
        for (const value of ['1', 'true', 'TRUE', ' 1 ', '0', 'false', 'yes', '']) {
            const env = { QAAP_TENANT_BACKEND_MODE: value };
            expect(isQaapTenantBackendRuntime(env), value).to.equal(isQaapTenantBackendMode(env));
        }
    });
});
