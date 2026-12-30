// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect, test, type Browser, type BrowserContext, type Page, type PlaywrightWorkerArgs } from '@playwright/test';
import { TheiaAppLoader } from '../theia-app-loader';
import { TheiaWorkspace } from '../theia-workspace';

/**
 * "Qaap was updated (…). Reload to get the latest version." after a deploy that kept the user's backend on the previous
 * build (`QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY`). The control plane is faked at its three routes; the page is the real one.
 */
const RELOAD_TEXT = /Qaap was updated \(def5678\)\. Reload to get the latest version\./;
const TURNS_TEXT = 'This will stop 2 running agent turn(s) and close open terminals and previews. Update anyway?';
const FAILED_TEXT = 'Could not update Qaap. Check your connection and try again.';
const APPLY_DELAY_MS = 1_000;
const SCREENSHOT_DIR = path.resolve(__dirname, '../../update-now-screenshots');
const DEVICES = {
    desktop: { viewport: { width: 1200, height: 953 } },
    phone: { viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true },
};

interface ControlPlane {
    /** Whether a deploy happened since the page loaded. */
    deployed: boolean;
    kept: boolean;
    /** `undefined`: the backend does not say. */
    runningTasks: number | undefined;
    /** The status route never answers. */
    mute?: boolean;
    failApply: boolean;
    posts: number;
    /** When the new backend answered (epoch ms). */
    appliedAt: number;
}

async function fakeControlPlane(page: Page): Promise<ControlPlane> {
    const state: ControlPlane = { deployed: false, kept: true, runningTasks: 0, failApply: false, posts: 0, appliedAt: 0 };
    await page.route('**/qaap/api/auth/config', async route => {
        const real = await route.fetch();
        await route.fulfill({ status: 200, contentType: 'application/json', json: { ...await real.json(), build: state.deployed ? 'def5678' : 'abc1234' } });
    });
    await page.route('**/qaap/api/cloud/runtime/status', async route => {
        if (state.mute) {
            return;
        }
        const pending = state.deployed && !state.appliedAt;
        await route.fulfill({
            status: 200, contentType: 'application/json', json: {
                update: { updatePending: pending, runningTasks: pending && state.runningTasks || 0,
                    ...(pending && state.runningTasks === undefined ? { runningTasksUnknown: true } : {}), ...(pending && state.kept ? { reloadKeepsBuild: true } : {}) },
            },
        });
    });
    await page.route('**/qaap/api/tenant-update', async route => {
        state.posts += 1;
        await new Promise<void>(resolve => setTimeout(resolve, APPLY_DELAY_MS));
        if (state.failApply) {
            await route.fulfill({ status: 500, contentType: 'application/json', json: { error: 'no' } });
            return;
        }
        state.appliedAt = Date.now();
        await route.fulfill({ status: 200, contentType: 'application/json', json: { applied: true } });
    });
    return state;
}

async function open(
    args: PlaywrightWorkerArgs, device: keyof typeof DEVICES, workspace?: TheiaWorkspace,
): Promise<{ page: Page; context: BrowserContext; state: ControlPlane; loads: () => number }> {
    const context = await args.browser.newContext(DEVICES[device]);
    const page = await context.newPage();
    const state = await fakeControlPlane(page);
    await TheiaAppLoader.load({ playwright: args.playwright, browser: { newPage: async () => page } as unknown as Browser }, workspace);
    let loads = 0;
    page.on('load', () => { loads += 1; });
    return { page, context, state, loads: () => loads };
}

/** The deploy, then the user returns to the tab: that is when the page compares builds. */
async function deployAndReturn(page: Page, state: ControlPlane): Promise<void> {
    state.deployed = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByText(RELOAD_TEXT)).toBeVisible({ timeout: 15_000 });
}

const clickReload = (page: Page): Promise<void> => page.locator('.theia-mobile-snackbar-action', { hasText: 'Reload' }).click();

async function screenshot(page: Page, name: string): Promise<void> {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `reload-${name}.png`) });
}

for (const device of ['desktop', 'phone'] as const) {
    test.describe(`@qaap-mobile Reload after a deploy that kept the backend (${device})`, () => {

        test('asks over running turns, updates, and reloads only once the new backend answers', async ({ playwright, browser }) => {
            const { page, context, state, loads } = await open({ playwright, browser }, device);
            try {
                state.runningTasks = 2;
                await deployAndReturn(page, state);
                await screenshot(page, `${device}-offer`);
                await clickReload(page);
                await expect(page.getByText(TURNS_TEXT)).toBeVisible({ timeout: 15_000 });
                await screenshot(page, `${device}-confirm`);
                expect([state.posts, loads()]).toEqual([0, 0]);
                const reloaded = page.waitForEvent('load', { timeout: 60_000 }).then(() => Date.now());
                await page.getByRole('button', { name: 'Update anyway' }).click();
                await expect(page.locator('.theia-mobile-snackbar-message', { hasText: 'Updating' })).toBeVisible();
                await screenshot(page, `${device}-updating`);
                expect(await reloaded).toBeGreaterThan(state.appliedAt);
                expect(state.appliedAt).toBeGreaterThan(0);
                expect([state.posts, loads()]).toEqual([1, 1]);
            } finally {
                await context.close();
            }
        });

        test('keeps the page when the user declines, and when the update fails', async ({ playwright, browser }) => {
            const { page, context, state, loads } = await open({ playwright, browser }, device);
            try {
                state.runningTasks = 2;
                state.failApply = true;
                await deployAndReturn(page, state);
                await page.evaluate(() => {
                    // Keep a second offer at hand: the page only compares builds once a minute.
                    const now = Date.now.bind(Date);
                    Date.now = () => now() + 120_000;
                });
                await clickReload(page);
                await page.locator('.dialogControl button', { hasText: 'Cancel' }).click();
                await expect(page.getByText(TURNS_TEXT)).toHaveCount(0);
                expect(state.posts).toBe(0);

                state.runningTasks = 0;
                await deployAndReturn(page, state);
                await clickReload(page);
                await expect(page.getByText(FAILED_TEXT)).toBeVisible({ timeout: 15_000 });
                await screenshot(page, `${device}-failed`);
                expect([state.posts, loads()]).toEqual([1, 0]);
            } finally {
                await context.close();
            }
        });

        test('only reloads when the backend was not kept', async ({ playwright, browser }) => {
            const { page, context, state, loads } = await open({ playwright, browser }, device);
            try {
                state.kept = false;
                state.runningTasks = 2;
                await deployAndReturn(page, state);
                const reloaded = page.waitForEvent('load', { timeout: 60_000 });
                await clickReload(page);
                await reloaded;
                await expect(page.getByText(TURNS_TEXT)).toHaveCount(0);
                expect([state.posts, loads()]).toEqual([0, 1]);
            } finally {
                await context.close();
            }
        });

        test('asks when the backend does not say which turns run, and only reloads when the status never comes', async ({ playwright, browser }) => {
            const { page, context, state, loads } = await open({ playwright, browser }, device);
            try {
                state.runningTasks = undefined;
                await deployAndReturn(page, state);
                await page.evaluate(() => {
                    const now = Date.now.bind(Date);
                    Date.now = () => now() + 120_000;
                });
                await clickReload(page);
                await expect(page.getByText('Could not check whether agent turns are running.', { exact: false })).toBeVisible({ timeout: 15_000 });
                await screenshot(page, `${device}-confirm-unknown`);
                await page.locator('.dialogControl button', { hasText: 'Cancel' }).click();
                expect([state.posts, loads()]).toEqual([0, 0]);

                state.mute = true;
                await deployAndReturn(page, state);
                const reloaded = page.waitForEvent('load', { timeout: 60_000 });
                const clickedAt = Date.now();
                const left = page.waitForEvent('framenavigated', { timeout: 60_000 }).then(() => Date.now());
                await clickReload(page);
                expect(await left - clickedAt).toBeLessThan(6_000);
                await reloaded;
                expect(state.posts).toBe(0);
            } finally {
                await context.close();
            }
        });
    });
}

test('@qaap-mobile the update keeps unsaved editor text, without asking to leave the page', async ({ playwright, browser }) => {
    const seed = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-reload-kept-'));
    fs.mkdirSync(path.join(seed, '.theia'));
    fs.writeFileSync(path.join(seed, '.theia', 'settings.json'), '{ "files.autoSave": "off" }');
    fs.writeFileSync(path.join(seed, 'notes.txt'), 'saved\n');
    const surface = process.env.QAAP_PLAYWRIGHT_SURFACE;
    process.env.QAAP_PLAYWRIGHT_SURFACE = 'ide';
    const { page, context, state } = await open({ playwright, browser }, 'desktop', new TheiaWorkspace([seed]));
    const dialogs: string[] = [];
    page.on('dialog', async dialog => {
        dialogs.push(dialog.type());
        await dialog.accept();
    });
    try {
        await page.keyboard.press('ControlOrMeta+p');
        await page.locator('.quick-input-widget input[type="text"]:visible, .quick-input-widget .input:visible').first().fill('notes.txt');
        await page.locator('.quick-input-list .monaco-list-row', { hasText: 'notes.txt' }).first().click();
        const editor = page.locator('.monaco-editor:visible', { hasText: 'saved' }).first();
        await editor.locator('.view-lines').click();
        await page.keyboard.type('precious ');
        await expect(page.locator('.lm-TabBar-tab.theia-mod-dirty')).toHaveCount(1);

        await deployAndReturn(page, state);
        const reloaded = page.waitForEvent('load', { timeout: 60_000 });
        await clickReload(page);
        await reloaded;
        await expect(page.getByText('Recover unsaved text')).toBeVisible({ timeout: 60_000 });
        await screenshot(page, 'desktop-recover-text');
        expect(dialogs).toEqual([]);
        await page.getByRole('button', { name: 'Open a copy' }).click();
        await expect(page.locator('.monaco-editor:visible .view-lines', { hasText: 'precious' }).first()).toBeVisible();
        expect(fs.readFileSync(path.join(seed, 'notes.txt'), 'utf8')).toBe('saved\n');
    } finally {
        if (surface === undefined) {
            delete process.env.QAAP_PLAYWRIGHT_SURFACE;
        } else {
            process.env.QAAP_PLAYWRIGHT_SURFACE = surface;
        }
        await context.close();
        fs.rmSync(seed, { recursive: true, force: true });
    }
});
