// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ApplicationPackage } from '@theia/core/shared/@theia/application-package';
import { inject, injectable } from '@theia/core/shared/inversify';
import { RemoteCopyContribution, RemoteCopyRegistry } from '@theia/core/lib/node/remote/remote-copy-contribution';
import * as fs from 'fs';
import * as path from 'path';
import { QaapRemoteCopyRegistry } from './qaap-remote-copy-registry';

/** A file to upload: where it is on this machine and where it goes inside the remote application directory. */
export interface QaapRemoteCopyFile {
    /** Absolute path on this machine. */
    readonly source: string;
    /** POSIX path relative to the remote application directory. */
    readonly target: string;
}

/** What Qaap adds to the remote application directory, and the rules for it. */
export namespace QaapRemoteCopyList {

    /** The scope folder inside a `node_modules` that holds the Qaap packages. */
    export const SCOPE_DIRECTORY = path.posix.join('node_modules', '@theia');

    export const PACKAGE_PREFIX = 'qaap-';

    /** Folders of each Qaap package that are copied (same as `files` in `examples/electron/electron-builder.yml`). */
    export const PACKAGE_FOLDERS = ['lib', 'resources'];

    /** Repository-level helper scripts `findQaapRepositoryFile` resolves from the backend (shipped as `app/scripts/…`). */
    export const SCRIPT_FILES = ['scripts/qaap-guarded-bash.mjs'];

    /**
     * Same exclusions as the desktop installer: specs (`*.spec.js`, `*.slow-spec.js`, `*.ui-spec.js`, `*.spec.cjs`),
     * type declarations and source maps are never read at run time.
     */
    export function isRuntimeFile(relativePath: string): boolean {
        return !/\.(slow-|ui-)?spec\.c?js$/.test(relativePath) && !/\.d\.ts$/.test(relativePath) && !/\.map$/.test(relativePath);
    }

    /**
     * Folders never copied: a Qaap package's own `node_modules`, which the desktop installer also leaves out, and
     * the `test/` folders of `lib` (spec helpers and fixtures). `target` is the POSIX path of the folder in the remote.
     */
    export function isIgnoredFolder(name: string, target: string = name): boolean {
        return name === 'node_modules' || (name === 'test' && /\/lib\//.test(`/${target}`));
    }
}

/**
 * Copies to the remote what the Qaap backend needs next to Theia's own `lib/backend`, `lib/frontend` and
 * `lib/webview`:
 *
 * - `node_modules/@theia/qaap-STAR/package.json`, `lib/**` and `resources/**` (minus specs, `*.d.ts`, `*.map` and the `test` folders under `lib`),
 *   which the backend locates with `findQaapPackageFile` (login page, media, system skills, tool-gate hooks,
 *   sandbox helpers). On the remote they sit under `~/.<app>-remote/node_modules/@theia/…`, where the walk-up from
 *   `lib/backend` finds them;
 * - `scripts/qaap-guarded-bash.mjs`.
 *
 * Where they come from: the installed app (`<app>/node_modules/@theia/qaap-*`, laid out by electron-builder) or,
 * running from a source checkout, the repository's hoisted `node_modules` (found by walking up from the
 * application directory, as the backend itself does).
 *
 * The list mirrors `files` in `examples/electron/electron-builder.yml`; keep the two in sync.
 */
@injectable()
export class QaapRemoteCopyContribution implements RemoteCopyContribution {

    @inject(ApplicationPackage)
    protected readonly applicationPackage: ApplicationPackage;

    async copy(registry: RemoteCopyRegistry): Promise<void> {
        if (!(registry instanceof QaapRemoteCopyRegistry)) {
            throw new Error('The remote copy registry is not the Qaap one; QaapRemoteCopyRegistry must be bound for RemoteCopyRegistryImpl.');
        }
        for (const file of await this.collectFiles(this.applicationPackage.projectPath)) {
            registry.addFile(file.source, file.target);
        }
    }

    /** Every file to copy, sorted by target. */
    async collectFiles(projectPath: string): Promise<QaapRemoteCopyFile[]> {
        const files: QaapRemoteCopyFile[] = [];
        const scopeDirectory = await this.findUpward(projectPath, QaapRemoteCopyList.SCOPE_DIRECTORY, async directory => {
            const names = await fs.promises.readdir(directory);
            return names.some(name => name.startsWith(QaapRemoteCopyList.PACKAGE_PREFIX));
        });
        if (scopeDirectory) {
            const packages = (await fs.promises.readdir(scopeDirectory)).filter(name => name.startsWith(QaapRemoteCopyList.PACKAGE_PREFIX));
            for (const name of packages.sort()) {
                const packageTarget = path.posix.join(QaapRemoteCopyList.SCOPE_DIRECTORY, name);
                const packageSource = path.join(scopeDirectory, name);
                if (await this.exists(path.join(packageSource, 'package.json'))) {
                    files.push({ source: path.join(packageSource, 'package.json'), target: path.posix.join(packageTarget, 'package.json') });
                }
                // The package directory itself counts as an ancestor, so a link from `lib` back to it is not followed.
                const packageReal = await fs.promises.realpath(packageSource).catch(() => packageSource);
                for (const folder of QaapRemoteCopyList.PACKAGE_FOLDERS) {
                    await this.walk(path.join(packageSource, folder), path.posix.join(packageTarget, folder), files, new Set([packageReal]));
                }
            }
        }
        for (const script of QaapRemoteCopyList.SCRIPT_FILES) {
            const source = await this.findUpward(projectPath, script);
            if (source) {
                files.push({ source, target: script });
            }
        }
        return files;
    }

    /** The first `<ancestor>/<relativePath>` that exists (and passes `accept`), starting at `startDirectory`. */
    protected async findUpward(startDirectory: string, relativePath: string, accept?: (candidate: string) => Promise<boolean>): Promise<string | undefined> {
        let directory = path.resolve(startDirectory);
        for (;;) {
            const candidate = path.join(directory, relativePath);
            if (await this.exists(candidate)) {
                try {
                    if (!accept || await accept(candidate)) {
                        return candidate;
                    }
                } catch {
                    // Unreadable: keep walking up.
                }
            }
            const parent = path.dirname(directory);
            if (parent === directory) {
                return undefined;
            }
            directory = parent;
        }
    }

    /**
     * `ancestors` holds the real path of every directory on the way down: a symlink back to one of them (a package
     * linked into its own `lib`, say) would otherwise be followed forever.
     */
    protected async walk(sourceDirectory: string, targetDirectory: string, files: QaapRemoteCopyFile[], ancestors: Set<string>): Promise<void> {
        let real: string;
        let entries: fs.Dirent[];
        try {
            real = await fs.promises.realpath(sourceDirectory);
            if (ancestors.has(real)) {
                return;
            }
            entries = await fs.promises.readdir(sourceDirectory, { withFileTypes: true });
        } catch {
            return;
        }
        ancestors.add(real);
        try {
            for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
                const source = path.join(sourceDirectory, entry.name);
                const target = path.posix.join(targetDirectory, entry.name);
                // `Dirent` does not follow symlinks; Qaap packages are symlinked into node_modules in a source checkout.
                const stat = entry.isSymbolicLink() ? await fs.promises.stat(source).catch(() => undefined) : undefined;
                if (entry.isDirectory() || stat?.isDirectory()) {
                    if (!QaapRemoteCopyList.isIgnoredFolder(entry.name, target)) {
                        await this.walk(source, target, files, ancestors);
                    }
                } else if ((entry.isFile() || stat?.isFile()) && QaapRemoteCopyList.isRuntimeFile(target)) {
                    files.push({ source, target });
                }
            }
        } finally {
            ancestors.delete(real);
        }
    }

    protected async exists(file: string): Promise<boolean> {
        try {
            await fs.promises.access(file);
            return true;
        } catch {
            return false;
        }
    }
}
