// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapRemoteCopyContribution, QaapRemoteCopyList } from './qaap-remote-copy-contribution';
import { QaapRemoteCopyRegistry } from './qaap-remote-copy-registry';

describe('qaap remote copy contribution', () => {

    let root: string;
    /** The application directory (the app's `projectPath`); may sit below `root` as in a source checkout. */
    let project: string;

    const write = (file: string, content = 'x'): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    };

    function createContribution(): QaapRemoteCopyContribution {
        const contribution = new QaapRemoteCopyContribution();
        Object.assign(contribution, { applicationPackage: { projectPath: project } });
        return contribution;
    }

    const targets = async (): Promise<string[]> => (await createContribution().collectFiles(project)).map(file => file.target);

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-remote-copy-')));
        project = root;
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    describe('installed app (node_modules inside the application directory)', () => {

        it('copies package.json, lib and resources of every @theia/qaap-* package, and nothing else under node_modules', async () => {
            const scope = path.join(project, 'node_modules/@theia');
            write(path.join(scope, 'qaap-shared-core/package.json'));
            write(path.join(scope, 'qaap-shared-core/lib/node/qaap-package-file.js'));
            write(path.join(scope, 'qaap-shared-core/resources/skills/review/SKILL.md'));
            write(path.join(scope, 'qaap-adapters/package.json'));
            write(path.join(scope, 'qaap-adapters/lib/common/x.js'));
            write(path.join(scope, 'core/package.json'));
            write(path.join(scope, 'core/lib/common/index.js'));
            write(path.join(project, 'node_modules/ssh2/package.json'));
            write(path.join(scope, 'qaap-shared-core/src/node/qaap-package-file.ts'));
            write(path.join(scope, 'qaap-shared-core/README.md'));

            expect(await targets()).to.deep.equal([
                'node_modules/@theia/qaap-adapters/package.json',
                'node_modules/@theia/qaap-adapters/lib/common/x.js',
                'node_modules/@theia/qaap-shared-core/package.json',
                'node_modules/@theia/qaap-shared-core/lib/node/qaap-package-file.js',
                'node_modules/@theia/qaap-shared-core/resources/skills/review/SKILL.md'
            ]);
        });

        it('pairs each target with the absolute source file', async () => {
            const scope = path.join(project, 'node_modules/@theia');
            write(path.join(scope, 'qaap-adapters/package.json'));
            write(path.join(scope, 'qaap-adapters/lib/a.js'));
            const files = await createContribution().collectFiles(project);
            expect(files).to.deep.equal([
                { source: path.join(scope, 'qaap-adapters/package.json'), target: 'node_modules/@theia/qaap-adapters/package.json' },
                { source: path.join(scope, 'qaap-adapters/lib/a.js'), target: 'node_modules/@theia/qaap-adapters/lib/a.js' }
            ]);
        });

        it('leaves out specs, declarations, source maps and a package\'s own node_modules (as the desktop installer does)', async () => {
            const pkg = path.join(project, 'node_modules/@theia/qaap-adapters');
            write(path.join(pkg, 'package.json'));
            write(path.join(pkg, 'lib/a.js'));
            write(path.join(pkg, 'lib/a.spec.js'));
            write(path.join(pkg, 'lib/a.d.ts'));
            write(path.join(pkg, 'lib/a.js.map'));
            write(path.join(pkg, 'lib/node_modules/dep/index.js'));
            expect(await targets()).to.deep.equal([
                'node_modules/@theia/qaap-adapters/package.json',
                'node_modules/@theia/qaap-adapters/lib/a.js'
            ]);
        });

        it('leaves out slow/ui specs, .spec.cjs and the test/ folders of lib, but keeps a test folder elsewhere', async () => {
            const pkg = path.join(project, 'node_modules/@theia/qaap-adapters');
            write(path.join(pkg, 'package.json'));
            write(path.join(pkg, 'lib/a.js'));
            write(path.join(pkg, 'lib/a.slow-spec.js'));
            write(path.join(pkg, 'lib/a.ui-spec.js'));
            write(path.join(pkg, 'lib/a.spec.cjs'));
            write(path.join(pkg, 'lib/browser/test/qaap-jsdom-suite.js'));
            write(path.join(pkg, 'lib/node/test/fixtures/data.json'));
            write(path.join(pkg, 'resources/test/keep.json'));
            expect(await targets()).to.deep.equal([
                'node_modules/@theia/qaap-adapters/package.json',
                'node_modules/@theia/qaap-adapters/lib/a.js',
                'node_modules/@theia/qaap-adapters/resources/test/keep.json'
            ]);
        });

        it('does not loop on a symlink that points back to a directory it is inside of', async () => {
            const pkg = path.join(project, 'node_modules/@theia/qaap-adapters');
            write(path.join(pkg, 'package.json'));
            write(path.join(pkg, 'lib/a.js'));
            fs.symlinkSync(path.join(pkg, 'lib'), path.join(pkg, 'lib/self'), 'dir');
            fs.symlinkSync(pkg, path.join(pkg, 'lib/up'), 'dir');
            expect(await targets()).to.deep.equal([
                'node_modules/@theia/qaap-adapters/package.json',
                'node_modules/@theia/qaap-adapters/lib/a.js'
            ]);
        });

        it('still copies a directory that is linked from two places (a link is not a loop)', async () => {
            const pkg = path.join(project, 'node_modules/@theia/qaap-adapters');
            write(path.join(pkg, 'package.json'));
            write(path.join(pkg, 'lib/shared/b.js'));
            fs.symlinkSync(path.join(pkg, 'lib/shared'), path.join(pkg, 'lib/alias'), 'dir');
            expect(await targets()).to.deep.equal([
                'node_modules/@theia/qaap-adapters/package.json',
                'node_modules/@theia/qaap-adapters/lib/alias/b.js',
                'node_modules/@theia/qaap-adapters/lib/shared/b.js'
            ]);
        });

        it('ships the guarded-bash script beside the application', async () => {
            write(path.join(project, 'node_modules/@theia/qaap-adapters/package.json'));
            write(path.join(project, 'scripts/qaap-guarded-bash.mjs'));
            expect(await targets()).to.include('scripts/qaap-guarded-bash.mjs');
        });
    });

    describe('source checkout (workspace packages hoisted to the repository root)', () => {

        beforeEach(() => {
            project = path.join(root, 'examples', 'electron');
            fs.mkdirSync(project, { recursive: true });
        });

        it('finds the hoisted packages by walking up from the application directory and follows their symlinks', async () => {
            const real = path.join(root, 'packages', 'qaap-adapters');
            write(path.join(real, 'package.json'));
            write(path.join(real, 'lib', 'a.js'));
            fs.mkdirSync(path.join(root, 'node_modules', '@theia'), { recursive: true });
            fs.symlinkSync(real, path.join(root, 'node_modules', '@theia', 'qaap-adapters'), 'dir');
            expect(await targets()).to.deep.equal([
                'node_modules/@theia/qaap-adapters/package.json',
                'node_modules/@theia/qaap-adapters/lib/a.js'
            ]);
        });

        it('skips a nearer node_modules/@theia that holds no Qaap package', async () => {
            write(path.join(project, 'node_modules/@theia/core/package.json'));
            write(path.join(root, 'node_modules/@theia/qaap-adapters/package.json'));
            expect(await targets()).to.deep.equal(['node_modules/@theia/qaap-adapters/package.json']);
        });

        it('finds the guarded-bash script at the repository root', async () => {
            write(path.join(root, 'scripts/qaap-guarded-bash.mjs'));
            const files = await createContribution().collectFiles(project);
            expect(files).to.deep.equal([{ source: path.join(root, 'scripts/qaap-guarded-bash.mjs'), target: 'scripts/qaap-guarded-bash.mjs' }]);
        });
    });

    it('registers each file with the Qaap registry using the absolute source and exact target', async () => {
        const pkg = path.join(project, 'node_modules/@theia/qaap-adapters');
        write(path.join(pkg, 'package.json'));
        write(path.join(pkg, 'lib/a.js'));
        const registry = new QaapRemoteCopyRegistry();
        await createContribution().copy(registry);
        expect(registry.getFiles()).to.deep.equal([
            { path: path.join(pkg, 'package.json'), target: 'node_modules/@theia/qaap-adapters/package.json' },
            { path: path.join(pkg, 'lib/a.js'), target: 'node_modules/@theia/qaap-adapters/lib/a.js' }
        ]);
    });

    it('refuses a registry that cannot take absolute paths (the binding is missing)', async () => {
        let failure: Error | undefined;
        try {
            await createContribution().copy({ file: () => undefined } as never);
        } catch (error) {
            failure = error as Error;
        }
        expect(failure?.message).to.contain('QaapRemoteCopyRegistry must be bound');
    });

    it('does not fail when the application has no Qaap packages', async () => {
        expect(await targets()).to.deep.equal([]);
    });

    it('classifies runtime files like the installer', () => {
        expect(QaapRemoteCopyList.isRuntimeFile('lib/a.js')).to.equal(true);
        expect(QaapRemoteCopyList.isRuntimeFile('resources/login.html')).to.equal(true);
        expect(QaapRemoteCopyList.isRuntimeFile('lib/a.spec.js')).to.equal(false);
        expect(QaapRemoteCopyList.isRuntimeFile('lib/a.d.ts')).to.equal(false);
        expect(QaapRemoteCopyList.isRuntimeFile('lib/a.js.map')).to.equal(false);
        expect(QaapRemoteCopyList.isRuntimeFile('lib/a.slow-spec.js')).to.equal(false);
        expect(QaapRemoteCopyList.isRuntimeFile('lib/a.ui-spec.js')).to.equal(false);
        expect(QaapRemoteCopyList.isRuntimeFile('lib/a.spec.cjs')).to.equal(false);
        expect(QaapRemoteCopyList.isIgnoredFolder('test', 'node_modules/@theia/qaap-x/lib/browser/test')).to.equal(true);
        expect(QaapRemoteCopyList.isIgnoredFolder('test', 'node_modules/@theia/qaap-x/resources/test')).to.equal(false);
    });
});
