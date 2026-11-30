// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { buildBootstrapInstallCommand, wrapBootstrapInstallWithLock } from './qaap-project-bootstrap-install';

describe('qaap-project-bootstrap-install', () => {

    it('buildBootstrapInstallCommand forces dev dependencies for npm', () => {
        expect(buildBootstrapInstallCommand('npm')).to.equal(
            'NODE_ENV=development HUSKY=0 CI=true npm install --include=dev --include=optional --force --no-package-lock',
        );
    });

    it('buildBootstrapInstallCommand installs from the npm lockfile with npm ci, falling back to the unlocked repair', () => {
        expect(buildBootstrapInstallCommand('npm', { npmLockfile: true })).to.equal(
            'NODE_ENV=development HUSKY=0 CI=true npm ci --include=dev --include=optional --no-audit --no-fund'
            + ' || NODE_ENV=development HUSKY=0 CI=true npm install --include=dev --include=optional --force --no-package-lock',
        );
    });

    it('wrapBootstrapInstallWithLock holds the project install lock on POSIX hosts only, and only for installs', () => {
        const wrapped = wrapBootstrapInstallWithLock('NODE_ENV=development npm install', false);
        expect(wrapped).to.contain('qaap-install.lock').and.contain('\nNODE_ENV=development npm install\n');
        expect(wrapBootstrapInstallWithLock('NODE_ENV=development npm install', true)).to.equal('NODE_ENV=development npm install');
        expect(wrapBootstrapInstallWithLock('node -e ""', false)).to.equal('node -e ""');
    });

    it('buildBootstrapInstallCommand forces dev dependencies for pnpm/yarn/bun', () => {
        expect(buildBootstrapInstallCommand('pnpm')).to.equal('NODE_ENV=development HUSKY=0 CI=true pnpm install');
        expect(buildBootstrapInstallCommand('yarn')).to.equal('NODE_ENV=development HUSKY=0 CI=true yarn install');
        expect(buildBootstrapInstallCommand('bun')).to.equal('NODE_ENV=development HUSKY=0 CI=true bun install');
    });
});
