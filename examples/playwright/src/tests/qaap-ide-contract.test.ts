// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect, Locator, Page, test } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TheiaApp } from '../theia-app';
import { TheiaAppLoader } from '../theia-app-loader';
import { TheiaWorkspace } from '../theia-workspace';

/**
 * What a Qaap user must always be able to do in the IDE, through Qaap's own buttons and shortcuts. The upstream suite
 * drives Theia's commands, so it keeps passing when the Qaap layer on top breaks.
 *
 * A Theia upgrade is not done until this file passes unchanged. If a test needs an edit because Theia moved something,
 * fix the Qaap layer first; change the test only when the product is meant to behave differently.
 */
test.describe('Qaap IDE contract', () => {

    const isMac = process.platform === 'darwin';
    const mod = isMac ? 'Meta' : 'Control';
    const problems: string[] = [];
    let app: TheiaApp;
    let page: Page;
    let fixture: string;

    test.beforeAll(async ({ playwright, browser }) => {
        fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-ide-contract-'));
        fs.mkdirSync(path.join(fixture, 'src'));
        fs.writeFileSync(path.join(fixture, 'README.md'), '# Contract\n\nHello **world**\n');
        fs.writeFileSync(path.join(fixture, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "target": "ES2022", "module": "CommonJS" } }\n');
        fs.writeFileSync(path.join(fixture, 'src', 'sum.ts'), 'export function sum(a: number, b: number): number {\n    return a + b;\n}\n');
        fs.writeFileSync(path.join(fixture, 'src', 'broken.ts'), 'export const broken: number = \'text\';\n');
        app = await TheiaAppLoader.load({ playwright, browser }, new TheiaWorkspace([fixture]));
        page = app.page;
        // The upstream CI config opens the Welcome page a moment after startup, on top of whatever is open by then.
        const welcome = page.locator('#shell-tab-getting\\.started\\.widget');
        await welcome.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => undefined);
        if (await welcome.isVisible()) {
            await welcome.locator('.lm-TabBar-tabCloseIcon').click();
        }
        page.on('pageerror', error => problems.push(error.message));
        page.on('console', message => {
            // A missing dependency-injection binding is how a changed Theia class usually shows up.
            if (message.type() === 'error' && /No matching bindings|asynchronous dependencies|is not a function|Cannot read prop/.test(message.text())) {
                problems.push(message.text().slice(0, 400));
            }
        });
    });

    test.afterAll(async () => {
        await page.close();
        fs.rmSync(fixture, { recursive: true, force: true });
    });

    test.afterEach(() => {
        expect(problems.splice(0), 'errors in the browser console').toEqual([]);
    });

    const terminalButton = (): Locator => page.getByRole('switch', { name: /^(Show|Hide) Terminal$/ }).locator('visible=true');
    const terminals = (): Locator => page.locator('.lm-Widget.terminal-container, [id^="terminal-"].lm-Widget').locator('visible=true');
    const editor = (name: string): Locator => page.locator(`.lm-Widget.theia-editor[id*="${name}"]`).locator('visible=true');

    async function openFile(name: string): Promise<void> {
        const input = page.locator('.quick-input-widget input').locator('visible=true');
        // For about a second after switching surfaces the focus still moves, which closes the picker again.
        await expect(async () => {
            if (!await input.isVisible()) {
                await page.keyboard.press(`${mod}+p`);
            }
            await input.fill(name, { timeout: 1000 });
            await page.locator('.quick-input-list .monaco-list-row', { hasText: name }).first().click({ timeout: 2000 });
            await expect(editor(name)).toBeVisible({ timeout: 3000 });
        }).toPass({ timeout: 20_000 });
    }

    /** Types a calculation into the visible terminal: only a live shell can leave the result on disk. */
    async function expectLiveShell(round: number): Promise<void> {
        await terminals().first().locator('.xterm-screen').click();
        await page.keyboard.type(`echo contract-$((${round}+1)) > shell-${round}.txt`);
        await page.keyboard.press('Enter');
        const file = path.join(app.workspace.path, `shell-${round}.txt`);
        await expect.poll(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim(), { timeout: 20_000 }).toBe(`contract-${round + 1}`);
    }

    test('the terminal button opens a terminal with a live shell, also after every terminal was closed', async () => {
        for (const round of [1, 2]) {
            // Whatever the bottom panel shows (Problems after startup), one click has to bring the terminal.
            if (await terminals().count() === 0) {
                await expect(terminalButton()).toHaveAttribute('aria-checked', 'false');
                await terminalButton().click();
            }
            await expect(terminals()).toHaveCount(1);
            await expect(terminalButton()).toHaveAttribute('aria-checked', 'true');
            await expectLiveShell(round);
            await page.locator('#theia-bottom-content-panel .lm-TabBar-tab.lm-mod-current .lm-TabBar-tabCloseIcon').click();
            const confirm = page.locator('.dialogBlock button.main');
            if (await confirm.isVisible()) {
                await confirm.click();
            }
            await expect(terminals()).toHaveCount(0);
        }
    });

    test('go to file opens it, edits are saved to disk', async () => {
        await openFile('sum.ts');
        await editor('sum.ts').locator('.view-line').last().click();
        await page.keyboard.press(`${mod}+${isMac ? 'ArrowDown' : 'End'}`);
        await page.keyboard.type('export const contract = 1;');
        await page.keyboard.press(`${mod}+s`);
        await expect.poll(() => fs.readFileSync(path.join(app.workspace.path, 'src', 'sum.ts'), 'utf8')).toContain('export const contract = 1;');
        await expect(editor('sum.ts').locator('.view-line span[class*="mtk"]').first(), 'syntax colours').toBeVisible();
    });

    test('TypeScript reports the error of a file', async () => {
        await openFile('broken.ts');
        await expect(editor('broken.ts').locator('.squiggly-error').first()).toBeVisible({ timeout: 45_000 });
    });

    test('Markdown files have a rendered preview', async () => {
        await openFile('README.md');
        await page.locator('[id="preview:open"]').locator('visible=true').click();
        await expect(page.locator('.theia-preview-widget strong', { hasText: 'world' })).toBeVisible();
    });

    test('every view of the side bar opens with its content', async () => {
        const views: [string, string][] = [
            ['explorer-view-container', 'README.md'],
            ['search-view-container', ''],
            ['scm-view-container', 'sum.ts'],
            ['debug', ''],
            ['vsx-extensions-view-container', ''],
        ];
        for (const [id, text] of views) {
            const tab = page.locator(`[id="shell-tab-${id}"]`);
            await expect(tab, `side bar icon of ${id}`).toBeVisible();
            if (!await page.locator(`[id="${id}"]`).isVisible()) {
                await tab.click();
            }
            await expect(page.locator(`[id="${id}"]`), id).toBeVisible();
            if (text) {
                await expect(page.locator(`[id="${id}"]`), id).toContainText(text, { timeout: 20_000 });
            }
        }
    });

    test('Settings keeps showing the AI preferences of Qaap', async () => {
        await page.keyboard.press(`${mod}+,`);
        const settings = page.locator('#settings_widget');
        await expect(settings).toBeVisible();
        await settings.locator('.settings-search-input').fill('ai-features.mcp');
        await expect(settings.locator('[data-pref-id^="ai-features.mcp"]').first()).toBeVisible();
    });

    test('switching to the agents and back loses no edits and leaves the IDE usable', async () => {
        await openFile('sum.ts');
        await editor('sum.ts').locator('.view-line').last().click();
        await page.keyboard.press(`${mod}+${isMac ? 'ArrowDown' : 'End'}`);
        await page.keyboard.type('// unsaved');
        await page.getByRole('tab', { name: 'ADE' }).locator('visible=true').click();
        await expect(page.getByRole('textbox', { name: /Delegate a task/ }).locator('visible=true')).toBeVisible();
        // Leaving the IDE closes its editors by design, saving them first.
        await expect.poll(() => fs.readFileSync(path.join(app.workspace.path, 'src', 'sum.ts'), 'utf8')).toContain('// unsaved');

        await page.getByRole('tab', { name: 'IDE' }).locator('visible=true').click();
        await expect(page.locator('#explorer-view-container')).toBeVisible();
        await expect(page.locator('[id="shell-tab-chat-view-widget"]'), 'icons of the right side bar').toBeVisible();
        await openFile('sum.ts');
        await expect(editor('sum.ts')).toContainText('unsaved');
        if (await terminals().count() === 0) {
            await terminalButton().click();
        }
        await expectLiveShell(3);
    });

    test('the header controls stay in place when switching between the IDE and the agents', async () => {
        const place = async (locator: Locator): Promise<number[]> => {
            const box = (await locator.locator('visible=true').first().boundingBox())!;
            return [box.x, box.y, box.width, box.height].map(Math.round);
        };
        const switchControl = page.locator('.theia-workbench-view-mode-switch');
        const ide = [await place(page.locator('.theia-workbench-left-panel-toggle')), await place(switchControl)];
        expect(await place(page.locator('#theia-top-panel'))).toEqual([0, 0, page.viewportSize()!.width, 52]);

        await page.getByRole('tab', { name: 'ADE' }).locator('visible=true').click();
        await expect(page.locator('.theia-mobile-work-hub-sessions-sidebar-head').locator('visible=true')).toBeVisible();
        await expect.poll(async () => [
            await place(page.locator('.theia-mobile-work-hub-sessions-sidebar-close')), await place(switchControl)
        ]).toEqual(ide);

        await page.getByRole('tab', { name: 'IDE' }).locator('visible=true').click();
        await expect(page.locator('#explorer-view-container')).toBeVisible();
    });

    test('the chat of the IDE opens', async () => {
        await page.locator('[id="shell-tab-chat-view-widget"]').click();
        await expect(page.locator('#chat-view-widget')).toBeVisible();
        await expect(page.locator('#chat-view-widget').getByRole('textbox', { name: /Delegate a task/ })).toBeVisible();
    });

    test('a view open in the agents panel does not cover the IDE when the IDE is entered, and comes back with the agents', async () => {
        // What covers the IDE at the centre and in its header, and whether a surface drawer is open over it.
        const coverage = (): Promise<{ centre: boolean; header: boolean; drawers: number; explorer: boolean }> => page.evaluate(() => {
            const inDrawer = (element: Element | null): boolean => !!element && !!element.closest('.theia-mobile-execution-surface-sidebar');
            const shown = (element: Element): boolean => {
                const box = element.getBoundingClientRect();
                return box.width > 0 && box.height > 0;
            };
            const explorer = document.querySelector('#explorer-view-container');
            let explorerUsable = false;
            if (explorer && shown(explorer)) {
                const box = explorer.getBoundingClientRect();
                const hit = document.elementFromPoint(box.x + box.width / 2, box.y + Math.min(box.height / 2, 120));
                explorerUsable = !!hit && explorer.contains(hit) && !inDrawer(hit);
            }
            return {
                centre: inDrawer(document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2)),
                header: inDrawer(document.elementFromPoint(200, 26)),
                drawers: [...document.querySelectorAll('.theia-mobile-execution-surface-sidebar')].filter(shown).length,
                explorer: explorerUsable,
            };
        });
        const auxPanel = (): Promise<{ tabs: string[]; activeIndex: number } | undefined> => page.evaluate(() => {
            const stored = window.sessionStorage.getItem('qaap.workHub.auxPanel');
            return stored ? JSON.parse(stored) as { tabs: string[]; activeIndex: number } : undefined;
        });

        await page.getByRole('tab', { name: 'ADE' }).locator('visible=true').click();
        await page.getByRole('button', { name: 'Toggle views panel' }).locator('visible=true').first().click();
        await page.getByRole('button', { name: 'Open Terminal', exact: true }).locator('visible=true').first().click();
        await expect.poll(async () => (await auxPanel())?.tabs, 'the terminal view is open in the panel').toContain('terminal');

        await page.getByRole('tab', { name: 'IDE' }).locator('visible=true').click();
        await expect(page.locator('#explorer-view-container')).toBeVisible();
        // The view is handed over asynchronously (its host mounts late): look again after it had the time to.
        await page.waitForTimeout(3000);
        expect(await coverage(), 'nothing covers the IDE after the switch').toEqual({ centre: false, header: false, drawers: 0, explorer: true });
        await openFile('sum.ts');
        await expect(editor('sum.ts')).toBeVisible();

        await page.getByRole('tab', { name: 'ADE' }).locator('visible=true').click();
        await expect.poll(async () => {
            const panel = await auxPanel();
            return panel ? panel.tabs[panel.activeIndex] : undefined;
        }, 'the panel comes back on the terminal view').toBe('terminal');
        await expect(page.locator('body.qaap-mod-work-hub-aux-panel-open')).toBeAttached();
        await page.getByRole('tab', { name: 'IDE' }).locator('visible=true').click();
        await expect(page.locator('#explorer-view-container')).toBeVisible();
    });
});
