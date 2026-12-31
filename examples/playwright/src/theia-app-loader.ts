// *****************************************************************************
// Copyright (C) 2022 STMicroelectronics and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Page, PlaywrightWorkerArgs, _electron as electron } from '@playwright/test';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { QaapMenuBar } from './qaap-menu-bar';
import { skipMobileTutorial } from './qaap-mobile-tutorial-support';
import { TheiaApp } from './theia-app';
import { TheiaMenuBar } from './theia-main-menu';
import { TheiaWorkspace } from './theia-workspace';

export interface TheiaAppFactory<T extends TheiaApp> {
    new(page: Page, initialWorkspace: TheiaWorkspace, isElectron?: boolean): T;
}

// TODO this is just a sketch, we need a proper way to configure tests and pass this configuration to the `TheiaAppLoader`:
export interface TheiaPlaywrightTestConfig {
    useElectron?: {
        /** Path to the Theia Electron app package (absolute or relative to this package). */
        electronAppPath?: string,
        /** Path to the folder containing the plugins to load (absolute or relative to this package). */
        pluginsPath?: string,
        // eslint-disable-next-line max-len
        /** Electron launch options as [specified by Playwright](https://github.com/microsoft/playwright/blob/396487fc4c19bf27554eac9beea9db135e96cfb4/packages/playwright-core/types/types.d.ts#L14182). */
        launchOptions?: object,
    }
}

export interface TheiaAppLoaderArgs extends TheiaPlaywrightTestConfig, PlaywrightWorkerArgs {
    /**
     * A caller-owned page to use when loading a browser application.
     * The loader never closes a supplied page, including when loading fails.
     */
    page?: Page;
}

function theiaAppFactory<T extends TheiaApp>(factory?: TheiaAppFactory<T>): TheiaAppFactory<T> {
    return (factory ?? TheiaApp) as TheiaAppFactory<T>;
}

/**
 * Qaap: on the IDE surface `#theia:menubar` is hidden in favour of the top-bar "Open menu" button, so
 * swap in {@link QaapMenuBar}. Done at construction time because some apps (e.g. the sample app's
 * `waitForInitialized()`) already use `menuBar` while loading.
 */
function qaapIdeAppFactory<T extends TheiaApp>(factory?: TheiaAppFactory<T>): TheiaAppFactory<T> {
    const base = theiaAppFactory<T>(factory) as unknown as new (...args: ConstructorParameters<TheiaAppFactory<T>>) => TheiaApp;
    class QaapIdeApp extends base {
        protected override createMenuBar(): TheiaMenuBar {
            return new QaapMenuBar(this);
        }
    }
    return QaapIdeApp as unknown as TheiaAppFactory<T>;
}

function initializeWorkspace(initialWorkspace?: TheiaWorkspace): TheiaWorkspace {
    const workspace = initialWorkspace ? initialWorkspace : new TheiaWorkspace();
    workspace.initialize();
    initializeTemporaryWorkspaceGit(workspace);
    return workspace;
}

/**
 * Every workspace produced by {@link TheiaWorkspace} is a disposable Qaap Playwright fixture.
 * Give it a baseline commit so agent runs and checkpoint rewind have a real Git repository;
 * ordinary local folders never receive this treatment.
 */
function initializeTemporaryWorkspaceGit(workspace: TheiaWorkspace): void {
    const cwd = workspace.path;
    const git = (args: string[]): void => {
        const result = spawnSync('git', args, {
            cwd,
            encoding: 'utf8',
            timeout: 10_000,
            windowsHide: true,
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: 'Qaap Playwright',
                GIT_AUTHOR_EMAIL: 'qaap-playwright@localhost',
                GIT_COMMITTER_NAME: 'Qaap Playwright',
                GIT_COMMITTER_EMAIL: 'qaap-playwright@localhost',
            },
        });
        if (result.error || result.status !== 0) {
            const detail = result.error?.message || result.stderr || `exit ${result.status}`;
            throw new Error(`Could not initialize the disposable Qaap Playwright workspace Git baseline: ${detail}`);
        }
    };

    const repository = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd,
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
    });
    if (!repository.error && repository.status === 0) {
        return;
    }
    git(['init', '--quiet', '--initial-branch=main']);
    // Real projects gitignore their dependencies; the fixtures carry none of their own. Without
    // this, the snapshot tracks `node_modules/`, so the Vite cache Qaap's own dev preview writes
    // (`node_modules/.vite/`) shows up as agent edits and arms post-turn verification and review.
    fs.appendFileSync(path.join(cwd, '.git', 'info', 'exclude'), '\nnode_modules/\n');
    git(['add', '--all']);
    git(['-c', 'user.name=Qaap Playwright', '-c', 'user.email=qaap-playwright@localhost',
        'commit', '--quiet', '--allow-empty', '-m', 'Initial Qaap workspace snapshot']);
}

namespace TheiaBrowserAppLoader {

    export async function load<T extends TheiaApp>(
        page: Page,
        initialWorkspace?: TheiaWorkspace,
        factory?: TheiaAppFactory<T>
    ): Promise<T> {
        const workspace = initializeWorkspace(initialWorkspace);
        return createAndLoad<T>(page, workspace, factory);
    }

    async function createAndLoad<T extends TheiaApp>(
        page: Page,
        workspace: TheiaWorkspace,
        factory?: TheiaAppFactory<T>
    ): Promise<T> {
        const appFactory = theiaAppFactory<T>(factory);
        const app = new appFactory(page, workspace, false);
        await loadOrReload(app, '/#' + app.workspace.pathAsPathComponent);
        await app.waitForShellAndInitialized();
        return app;
    }

    async function loadOrReload(app: TheiaApp, url: string): Promise<void> {
        if (app.page.url() === url) {
            await app.page.reload();
        } else {
            const wasLoadedAlready = await app.isShellVisible();
            await app.page.goto(url);
            if (wasLoadedAlready) {
                // Theia doesn't refresh on URL change only
                // So we need to reload if the app was already loaded before
                await app.page.reload();
            }
        }
    }
}

namespace TheiaElectronAppLoader {

    export async function load<T extends TheiaApp>(
        args: TheiaPlaywrightTestConfig & PlaywrightWorkerArgs,
        initialWorkspace?: TheiaWorkspace,
        factory?: TheiaAppFactory<T>,
    ): Promise<T> {
        const workspace = initializeWorkspace(initialWorkspace);
        const electronConfig = args.useElectron ?? {
            electronAppPath: '../electron',
            pluginsPath: '../../plugins'
        };
        if (electronConfig === undefined || electronConfig.launchOptions === undefined && electronConfig.electronAppPath === undefined) {
            throw Error('The Theia Playwright configuration must either specify `useElectron.electronAppPath` or `useElectron.launchOptions`');
        }
        const appPath = electronConfig.electronAppPath!;
        const pluginsPath = electronConfig.pluginsPath;
        const launchOptions = electronConfig.launchOptions ?? {
            additionalArgs: ['--no-sandbox', '--no-cluster'],
            electronAppPath: appPath,
            pluginsPath: pluginsPath
        };
        const playwrightOptions = toPlaywrightOptions(launchOptions, workspace);
        console.log(`Launching Electron with options: ${JSON.stringify(playwrightOptions)}`);
        const electronApp = await electron.launch(playwrightOptions);
        const page = await electronApp.firstWindow();

        const appFactory = theiaAppFactory<T>(factory);
        const app = new appFactory(page, workspace, true);
        await app.waitForShellAndInitialized();
        return app;
    }

    export function toPlaywrightOptions(
        electronLaunchOptions: { additionalArgs: string[], electronAppPath: string, pluginsPath?: string } | object,
        workspace?: TheiaWorkspace
    ): {
        args: string[]
    } | object {
        if ('additionalArgs' in electronLaunchOptions && 'electronAppPath' in electronLaunchOptions) {
            const args = [
                electronLaunchOptions.electronAppPath,
                ...electronLaunchOptions.additionalArgs,
                `--app-project-path=${electronLaunchOptions.electronAppPath}`
            ];
            if (electronLaunchOptions.pluginsPath) {
                args.push(`--plugins=local-dir:${electronLaunchOptions.pluginsPath}`);
            }
            if (workspace) {
                args.push(workspace.path);
            }

            return {
                args: args
            };
        }
        return electronLaunchOptions;
    }
}

export namespace TheiaAppLoader {

    /**
     * Loads a Theia application.
     *
     * In browser mode, the loader creates a page when none is supplied. If loading succeeds,
     * the caller owns that page and must close `app.page`. If loading fails, the loader closes
     * only pages it created itself.
     */
    export async function load<T extends TheiaApp>(
        args: TheiaAppLoaderArgs,
        initialWorkspace?: TheiaWorkspace,
        factory?: TheiaAppFactory<T>,
    ): Promise<T> {
        if (process.env.USE_ELECTRON === 'true') {
            // disable native elements and early window to avoid issues with the electron app
            process.env.THEIA_ELECTRON_DISABLE_NATIVE_ELEMENTS = '1';
            process.env.THEIA_ELECTRON_NO_EARLY_WINDOW = '1';
            process.env.THEIA_NO_SPLASH = 'true';
            return TheiaElectronAppLoader.load(args, initialWorkspace, factory);
        }
        const ownsPage = args.page === undefined;
        const page = args.page ?? await args.browser.newPage();
        try {
            await skipMobileTutorial(page);
            // Qaap: a fresh tab boots into the Work Hub, which hides the classic IDE chrome the upstream
            // suite drives. `QAAP_PLAYWRIGHT_SURFACE=ide` opts into the per-tab "Open IDE" preference
            // (sessionStorage, same contract as the product's markPreferDesktopIde()) before first load.
            if (process.env.QAAP_PLAYWRIGHT_SURFACE === 'ide') {
                await page.addInitScript(() => {
                    window.sessionStorage.setItem('qaap.mobileProjects.preferDesktopIde', '1');
                    window.sessionStorage.setItem('qaap.mobileProjects.explicitDesktopIde', '1');
                });
                return await TheiaBrowserAppLoader.load(page, initialWorkspace, qaapIdeAppFactory(factory));
            }
            return await TheiaBrowserAppLoader.load(page, initialWorkspace, factory);
        } catch (error) {
            if (ownsPage) {
                try {
                    await page.close();
                } catch (closeError) {
                    console.error('Failed to close the page after loading the Theia application failed.', closeError);
                }
            }
            throw error;
        }
    }
}
