// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { OS } from '@theia/core';
import { RemoteFile } from '@theia/core/lib/node/remote/remote-copy-contribution';
import { RemoteCopyService } from '@theia/remote/lib/electron-node/setup/remote-copy-service';
import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapRemoteCopyContribution } from './qaap-remote-copy-contribution';
import { QaapRemoteCopyRegistry } from './qaap-remote-copy-registry';

/** Theia's real archive step, minus the native-dependency download. */
class OfflineRemoteCopyService extends RemoteCopyService {
    protected override async loadNativeDependencies(): Promise<RemoteFile[]> {
        return [];
    }
}

describe('qaap remote copy: the archive Theia uploads', () => {

    let root: string;

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-archive-')));
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('contains the Qaap packages at node_modules/@theia/qaap-* next to Theia\'s own files, also when run from a source checkout', async function (): Promise<void> {
        if (process.platform === 'win32') {
            this.skip(); // relies on the system `tar`
        }
        // A source checkout: the app is examples/electron, the packages are symlinked in the root node_modules.
        const project = path.join(root, 'examples', 'electron');
        fs.mkdirSync(path.join(project, 'lib', 'backend'), { recursive: true });
        fs.writeFileSync(path.join(project, 'package.json'), '{}');
        fs.writeFileSync(path.join(project, 'lib', 'backend', 'main.js'), '//');
        fs.writeFileSync(path.join(project, 'lib', 'backend', 'main.js.map'), '{}');
        fs.mkdirSync(path.join(project, 'lib', 'frontend'), { recursive: true });
        fs.writeFileSync(path.join(project, 'lib', 'frontend', 'bundle.js'), '//');
        fs.writeFileSync(path.join(project, 'lib', 'frontend', 'bundle.js.map'), '{}');
        const real = path.join(root, 'packages', 'qaap-adapters');
        fs.mkdirSync(path.join(real, 'lib'), { recursive: true });
        fs.writeFileSync(path.join(real, 'package.json'), '{}');
        fs.writeFileSync(path.join(real, 'lib', 'a.js'), '//a');
        fs.writeFileSync(path.join(real, 'lib', 'a.spec.js'), '//spec');
        fs.mkdirSync(path.join(root, 'node_modules', '@theia'), { recursive: true });
        fs.symlinkSync(real, path.join(root, 'node_modules', '@theia', 'qaap-adapters'), 'dir');

        const applicationPackage = { projectPath: project };
        const registry = new QaapRemoteCopyRegistry();
        Object.assign(registry, { applicationPackage });
        const contribution = new QaapRemoteCopyContribution();
        Object.assign(contribution, { applicationPackage });
        const service = new OfflineRemoteCopyService();
        Object.assign(service, {
            applicationPackage,
            copyRegistry: registry,
            copyContributions: { getContributions: () => [
                { copy: async (r: QaapRemoteCopyRegistry) => { r.file('package.json'); await r.glob('lib/backend/**/*'); await r.directory('lib/frontend'); } },
                contribution
            ] }
        });

        let uploaded: string | undefined;
        const remote = {
            copy: async (localPath: string): Promise<void> => {
                // Theia calls this right after `archive.finalize()`, before the file stream has flushed (a real
                // SFTP upload takes longer to start); wait until the archive on disk stops growing.
                let size = -1;
                while (fs.statSync(localPath).size !== size) {
                    size = fs.statSync(localPath).size;
                    await new Promise(resolve => setTimeout(resolve, 50));
                }
                uploaded = path.join(root, 'uploaded.tar.gz');
                fs.copyFileSync(localPath, uploaded);
            }
        };
        await service.copyToRemote(remote as never, { os: OS.Type.Linux, arch: 'x64' }, '/remote/app.tar');

        expect(uploaded).to.not.equal(undefined);
        const entries = execFileSync('tar', ['-tzf', uploaded!], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();
        // Source maps stay on the desktop: they are most of the archive and the remote window does not need them.
        expect(entries).to.deep.equal([
            'lib/backend/main.js',
            'lib/frontend/bundle.js',
            'node_modules/@theia/qaap-adapters/lib/a.js',
            'node_modules/@theia/qaap-adapters/package.json',
            'package.json'
        ]);
    });
});
