// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapWorkspaceDirectoryAccessService } from './qaap-workspace-directory-access-service';

describe('QaapWorkspaceDirectoryAccessService', () => {
    const envKeys = ['QAAP_REPOS_ROOT'] as const;
    const saved: Partial<Record<typeof envKeys[number], string | undefined>> = {};
    let reposRoot: string;
    let userRoot: string;
    let localDir: string;
    let target: string;

    interface FakeTenantSpawn {
        applicable: boolean;
        grants: Array<{ cwd: string; directories: readonly string[] }>;
        isAgentWorkspaceDirectoryGrantApplicable(): boolean;
        grantAgentWorkspaceDirectories(cwd: string, directories: readonly string[]): void;
    }

    function createService(applicable = true): { service: QaapWorkspaceDirectoryAccessService; fake: FakeTenantSpawn } {
        const fake: FakeTenantSpawn = {
            applicable,
            grants: [],
            isAgentWorkspaceDirectoryGrantApplicable() {
                return this.applicable;
            },
            grantAgentWorkspaceDirectories(cwd: string, directories: readonly string[]) {
                this.grants.push({ cwd, directories });
            },
        };
        const service = new QaapWorkspaceDirectoryAccessService();
        Object.assign(service, { tenantSpawn: fake });
        return { service, fake };
    }

    beforeEach(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
        }
        reposRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-dir-access-')));
        process.env.QAAP_REPOS_ROOT = reposRoot;
        userRoot = path.join(reposRoot, 'users', 'alice');
        localDir = path.join(userRoot, 'local');
        target = path.join(localDir, 'my-app');
        fs.mkdirSync(target, { recursive: true });
    });

    afterEach(() => {
        for (const key of envKeys) {
            const value = saved[key];
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('grants the given directories under the owner root, in the order given', async () => {
        const { service, fake } = createService();
        await service.grantAgentAccess('alice', [localDir, target]);
        expect(fake.grants).to.deep.equal([{ cwd: userRoot, directories: [localDir, target] }]);
    });

    it('is a no-op outside a hosted tenant backend, even for a path it would refuse', async () => {
        const { service, fake } = createService(false);
        await service.grantAgentAccess('alice', [path.join(reposRoot, 'elsewhere')]);
        expect(fake.grants).to.deep.equal([]);
    });

    it('refuses a directory of another user', async () => {
        const other = path.join(reposRoot, 'users', 'bob', 'local');
        fs.mkdirSync(other, { recursive: true });
        const { service, fake } = createService();
        let thrown: Error | undefined;
        try {
            await service.grantAgentAccess('alice', [other]);
        } catch (error) {
            thrown = error as Error;
        }
        expect(thrown?.message).to.include('outside its workspace');
        expect(fake.grants).to.deep.equal([]);
    });

    it('refuses the owner root itself and a dot-dot escape', async () => {
        const { service, fake } = createService();
        for (const directory of [userRoot, path.join(userRoot, '..', 'bob')]) {
            let thrown: Error | undefined;
            try {
                await service.grantAgentAccess('alice', [directory]);
            } catch (error) {
                thrown = error as Error;
            }
            expect(thrown?.message).to.include('outside its workspace');
        }
        expect(fake.grants).to.deep.equal([]);
    });

    it('refuses a symbolic link under the owner root that points outside it', async () => {
        const outside = path.join(reposRoot, 'outside');
        fs.mkdirSync(outside, { recursive: true });
        const link = path.join(localDir, 'escape');
        fs.symlinkSync(outside, link, 'dir');
        const { service, fake } = createService();
        let thrown: Error | undefined;
        try {
            await service.grantAgentAccess('alice', [link]);
        } catch (error) {
            thrown = error as Error;
        }
        expect(thrown?.message).to.include('symbolic link');
        expect(fake.grants).to.deep.equal([]);
    });

    it('refuses a path that does not exist', async () => {
        const { service, fake } = createService();
        let rejected = false;
        try {
            await service.grantAgentAccess('alice', [path.join(localDir, 'missing')]);
        } catch {
            rejected = true;
        }
        expect(rejected).to.equal(true);
        expect(fake.grants).to.deep.equal([]);
    });
});
