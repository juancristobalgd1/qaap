// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_INSTALL_LOCK_BUSY_EXIT_CODE,
    formatQaapInstallBusyMessage,
    guardQaapInstallCommand,
    isQaapDependencyInstallCommand,
} from './qaap-project-install-lock';

describe('qaap-project-install-lock', () => {

    it('recognises dependency installs of every package manager, behind env, wrappers and chains', () => {
        for (const command of [
            'npm install', 'npm i -D vite', 'npm ci', 'pnpm install --frozen-lockfile', 'pnpm add zod', 'yarn', 'yarn --frozen-lockfile',
            'yarn add react', 'bun install', 'bun add hono', 'NODE_ENV=development CI=true npm install --include=dev',
            'cd web && npm install', 'npm run build; npm ci', 'env HUSKY=0 /usr/bin/npm install', 'corepack pnpm install',
            'npm uninstall left-pad', 'pnpm update',
        ]) {
            expect(isQaapDependencyInstallCommand(command), command).to.equal(true);
        }
    });

    it('leaves non-install commands alone (scripts, tests, global installs, other tools)', () => {
        for (const command of [
            'npm run build', 'npm test', 'pnpm dev', 'yarn build', 'bun run test', 'npx vitest', 'npm install -g typescript',
            'node -e ""', 'pip install -r requirements.txt', 'cargo build', 'echo npm install', 'git commit -m "npm"',
        ]) {
            expect(isQaapDependencyInstallCommand(command), command).to.equal(false);
        }
    });

    it('tells the agent who installs and that it must wait for node_modules/.bin', () => {
        expect(formatQaapInstallBusyMessage('bootstrap')).to.equal(
            'Qaap is already installing dependencies in this project (bootstrap). Wait for it to finish; '
            + 'you will see node_modules/.bin when it is done — do not start another install.');
        expect(formatQaapInstallBusyMessage('qaaq-bg')).to.contain('qaaq-bg job');
        expect(formatQaapInstallBusyMessage(undefined)).to.contain('Another dependency install');
    });

    it('wraps the command in one brace group that runs it and exits with its status', () => {
        const refuse = guardQaapInstallCommand('npm install', 'refuse', 'qaaq-bg');
        expect(refuse.startsWith('{ ')).to.equal(true);
        expect(refuse.endsWith('\n}')).to.equal(true);
        expect(refuse).to.contain('\nnpm install\n__qaap_rc=$?; exit "$__qaap_rc"');
        expect(refuse).to.contain(`exit ${QAAP_INSTALL_LOCK_BUSY_EXIT_CODE}`);
        expect(refuse).to.contain('qaap-install.lock');
        const wait = guardQaapInstallCommand('npm ci', 'wait', 'bootstrap');
        expect(wait).to.contain('Waiting for another dependency install').and.not.contain(`exit ${QAAP_INSTALL_LOCK_BUSY_EXIT_CODE}`);
        expect(wait).to.contain(' bootstrap" > ');
    });
});
