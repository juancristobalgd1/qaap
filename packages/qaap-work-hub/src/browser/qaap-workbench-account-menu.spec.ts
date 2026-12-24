// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { CommandRegistry } from '@theia/core/lib/common/command';
import type { QaapAppearanceMode } from '@theia/qaap-shared-core/lib/common/qaap-appearance-mode';
import {
    buildQaapAccountMenuEntries,
    createQaapViewModeSwitch,
    dismissQaapAccountMenu,
    openQaapAccountMenu,
    QAAP_WORK_HUB_OVERVIEW_COMMAND,
    QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND,
    type QaapAccountMenuAppearanceOptions,
} from './qaap-workbench-account-menu';

disableImportJSDOM();

/** Stand-in for QaapAppearanceModeService: records every pick the menu makes. */
function fakeAppearance(initial: QaapAppearanceMode): { options: QaapAccountMenuAppearanceOptions; picks: QaapAppearanceMode[] } {
    let mode = initial;
    const picks: QaapAppearanceMode[] = [];
    return {
        picks,
        options: {
            getMode: () => mode,
            setMode: (next: QaapAppearanceMode) => {
                mode = next;
                picks.push(next);
            },
        },
    };
}

describe('buildQaapAccountMenuEntries', () => {
    describe('signed-in menu', () => {
        let entries: ReturnType<typeof buildQaapAccountMenuEntries>;

        before(() => {
            entries = buildQaapAccountMenuEntries(true);
        });

        it('does not include Work Hub overview', () => {
            const found = entries.some(e => e.commandId === QAAP_WORK_HUB_OVERVIEW_COMMAND);
            expect(found).to.equal(false);
        });

        it('does not include Open IDE', () => {
            const found = entries.some(e => e.commandId === QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND);
            expect(found).to.equal(false);
        });

        it('includes Command Palette as first action', () => {
            const actions = entries.filter(e => e.kind === 'action');
            expect(actions[0].commandId).to.equal('workbench.action.showCommands');
        });

        it('includes Settings on the IDE menu', () => {
            const found = entries.some(e => e.kind === 'action' && e.label === 'Settings');
            expect(found).to.equal(true);
        });

        it('includes Billing when openBilling is provided', () => {
            const withBilling = buildQaapAccountMenuEntries(true, {
                workHub: true,
                openBilling: () => undefined,
            });
            const found = withBilling.some(e => e.kind === 'action' && e.label === 'Billing');
            expect(found).to.equal(true);
        });

        it('runs the Work Hub command search instead of the IDE palette when provided', async () => {
            let opened = 0;
            const hub = buildQaapAccountMenuEntries(true, {
                workHub: true,
                openCommandSearch: () => { opened++; },
            });
            const palette = hub.find(e => e.kind === 'action' && e.iconClass === 'codicon-terminal-cmd');
            expect(palette?.commandId).to.equal(undefined);
            await palette?.run?.();
            expect(opened).to.equal(1);
        });

        it('omits Settings on the Work Hub menu', () => {
            const hub = buildQaapAccountMenuEntries(true, {
                workHub: true,
                openBilling: () => undefined,
            });
            const settings = hub.find(e => e.kind === 'action' && e.label === 'Settings');
            expect(settings).to.equal(undefined);
        });

        it('offers the Work Hub Settings sheet and Feedback (no Usage) on the Work Hub menu', async () => {
            let opened = 0;
            const hub = buildQaapAccountMenuEntries(true, {
                workHub: true,
                openBilling: () => undefined,
                openSettings: () => { opened++; },
                openFeedback: () => { opened += 10; },
            });
            expect(hub.filter(e => e.kind === 'action').map(e => e.label)).to.deep.equal([
                'Command Palette…',
                'Billing',
                'Feedback',
                'Settings',
                'Sign Out',
            ]);
            await hub.find(e => e.kind === 'action' && e.label === 'Feedback')?.run?.();
            expect(opened).to.equal(10);
            opened = 0;
            const settings = hub.find(e => e.kind === 'action' && e.label === 'Settings');
            expect(settings?.commandId).to.equal(undefined);
            await settings?.run?.();
            expect(opened).to.equal(1);
        });

        it('separators only appear between non-empty groups', () => {
            // No consecutive separators
            for (let i = 0; i < entries.length - 1; i++) {
                if (entries[i].kind === 'separator') {
                    expect(entries[i + 1].kind).to.not.equal('separator',
                        'Found two consecutive separators');
                }
            }
            // First entry is not a separator
            expect(entries[0].kind).to.not.equal('separator', 'First entry should not be a separator');
            // Last entry is not a separator
            expect(entries[entries.length - 1].kind).to.not.equal('separator', 'Last entry should not be a separator');
        });

        it('preserves order: Command Palette → Settings → Extensions → Keyboard Shortcuts → Sign Out', () => {
            const actions = entries.filter(e => e.kind === 'action').map(e => e.label);
            expect(actions).to.deep.equal([
                'Command Palette…',
                'Settings',
                'Extensions',
                'Keyboard Shortcuts',
                'Sign Out',
            ]);
        });

        it('places Billing after Command Palette on Work Hub', () => {
            const withBilling = buildQaapAccountMenuEntries(true, {
                workHub: true,
                openBilling: () => undefined,
            });
            const actions = withBilling.filter(e => e.kind === 'action').map(e => e.label);
            expect(actions).to.deep.equal([
                'Command Palette…',
                'Billing',
                'Sign Out',
            ]);
        });

        it('omits Extensions and Keybindings on the Work Hub menu', () => {
            const hub = buildQaapAccountMenuEntries(true, {
                workHub: true,
            });
            const labels = hub.filter(e => e.kind === 'action').map(e => e.label);
            expect(labels).to.not.include('Extensions');
            expect(labels).to.not.include('Keyboard Shortcuts');
            expect(labels).to.not.include('Settings');
            expect(labels).to.deep.equal([
                'Command Palette…',
                'Sign Out',
            ]);
        });
    });

    describe('signed-out menu', () => {
        let entries: ReturnType<typeof buildQaapAccountMenuEntries>;

        before(() => {
            entries = buildQaapAccountMenuEntries(false);
        });

        it('offers to sign in where a signed-in menu offers to sign out, and the rest alike', () => {
            const labels = (list: typeof entries): (string | undefined)[] => list.filter(entry => entry.kind === 'action').map(entry => entry.label);
            expect(labels(entries)).to.deep.equal(labels(buildQaapAccountMenuEntries(true)).map(label => label === 'Sign Out' ? 'Sign in with GitHub' : label));
        });

        it('does not include Work Hub overview', () => {
            const found = entries.some(e => e.commandId === QAAP_WORK_HUB_OVERVIEW_COMMAND);
            expect(found).to.equal(false);
        });

        it('does not include Open IDE in signed-out menu', () => {
            const found = entries.some(e => e.commandId === QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND);
            expect(found).to.equal(false);
        });
    });
});

describe('account menu theme row entries', () => {

    /** Kinds in menu order: action labels, `separator`, and `appearance` for the theme row. */
    const layout = (entries: ReturnType<typeof buildQaapAccountMenuEntries>): string[] =>
        entries.map(entry => entry.kind === 'action' ? entry.label ?? '' : entry.kind);

    it('sits after Settings and before the separator and Sign Out on the Work Hub menu', () => {
        const { options } = fakeAppearance('system');
        const hub = buildQaapAccountMenuEntries(true, {
            workHub: true,
            openSettings: () => undefined,
            appearance: options,
        });
        expect(layout(hub)).to.deep.equal([
            'Command Palette…',
            'separator',
            'Settings',
            'appearance',
            'separator',
            'Sign Out',
        ]);
    });

    it('sits after Settings on the IDE menu', () => {
        const { options } = fakeAppearance('dark');
        const ide = buildQaapAccountMenuEntries(true, { appearance: options });
        const settings = ide.findIndex(entry => entry.kind === 'action' && entry.label === 'Settings');
        expect(ide[settings + 1].kind).to.equal('appearance');
        expect(ide[settings + 1].appearance).to.equal(options);
    });

    it('is offered on the signed-out menu after Settings', () => {
        const { options } = fakeAppearance('light');
        const signedOut = buildQaapAccountMenuEntries(false, { appearance: options });
        expect(layout(signedOut)).to.deep.equal([
            'Command Palette…',
            'separator',
            'Settings',
            'appearance',
            'Extensions',
            'Keyboard Shortcuts',
            'separator',
            'Sign in with GitHub',
        ]);
    });

    it('is absent when the host passes no appearance option', () => {
        const hub = buildQaapAccountMenuEntries(true, { workHub: true, openSettings: () => undefined });
        const signedOut = buildQaapAccountMenuEntries(false);
        expect(hub.some(entry => entry.kind === 'appearance')).to.equal(false);
        expect(signedOut.some(entry => entry.kind === 'appearance')).to.equal(false);
    });
});

describe('account menu controls', () => {

    let disableJSDOM: (() => void) | undefined;
    let previousRequestAnimationFrame: typeof requestAnimationFrame | undefined;
    let previousCancelAnimationFrame: typeof cancelAnimationFrame | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
        previousRequestAnimationFrame = globalThis.requestAnimationFrame;
        previousCancelAnimationFrame = globalThis.cancelAnimationFrame;
        const raf = (callback: FrameRequestCallback): number => {
            callback(0);
            return 1;
        };
        (globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame = raf;
        window.requestAnimationFrame = raf;
        const caf = (): void => undefined;
        (globalThis as unknown as { cancelAnimationFrame: typeof cancelAnimationFrame }).cancelAnimationFrame = caf;
        window.cancelAnimationFrame = caf;
    });

    after(() => {
        dismissQaapAccountMenu();
        if (previousRequestAnimationFrame) {
            globalThis.requestAnimationFrame = previousRequestAnimationFrame;
            window.requestAnimationFrame = previousRequestAnimationFrame;
        } else {
            delete (globalThis as Partial<typeof globalThis>).requestAnimationFrame;
        }
        if (previousCancelAnimationFrame) {
            globalThis.cancelAnimationFrame = previousCancelAnimationFrame;
            window.cancelAnimationFrame = previousCancelAnimationFrame;
        } else {
            delete (globalThis as Partial<typeof globalThis>).cancelAnimationFrame;
        }
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    afterEach(() => {
        dismissQaapAccountMenu();
        document.body.innerHTML = '';
    });

    const testCommands = (): CommandRegistry => ({
        getCommand: (id: string) => ({ id }),
        isEnabled: () => true,
        executeCommand: async () => undefined,
    } as unknown as CommandRegistry);

    it('renders no theme row when no appearance option is passed', () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);

        openQaapAccountMenu(anchor, testCommands(), buildQaapAccountMenuEntries(true, { workHub: true, openSettings: () => undefined }));

        const menu = document.querySelector('.theia-qaap-account-menu');
        expect(menu).to.not.equal(null);
        expect(menu?.querySelector('.theia-qaap-account-menu-theme')).to.equal(null);
        expect(menu?.querySelector('[role="radiogroup"]')).to.equal(null);
    });

    it('renders the theme row as a radio group with the current mode checked and accessible names', () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);
        const { options } = fakeAppearance('dark');

        openQaapAccountMenu(anchor, testCommands(), buildQaapAccountMenuEntries(true, { appearance: options }));

        const menu = document.querySelector('.theia-qaap-account-menu');
        const group = menu?.querySelector('.theia-qaap-account-menu-theme-switch');
        expect(group?.getAttribute('role')).to.equal('radiogroup');
        const radios = [...(group?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])];
        expect(radios.map(radio => radio.getAttribute('aria-label'))).to.deep.equal(['System', 'Light', 'Dark']);
        expect(radios.map(radio => radio.title)).to.deep.equal(['System', 'Light', 'Dark']);
        expect(radios.map(radio => radio.getAttribute('aria-checked'))).to.deep.equal(['false', 'false', 'true']);
        expect(radios.map(radio => radio.tabIndex)).to.deep.equal([-1, -1, 0]);
        expect(radios.every(radio => radio.querySelector('svg') !== null)).to.equal(true);
        expect(menu?.querySelector('.theia-qaap-account-menu-theme-label')?.textContent).to.equal('Theme');
    });

    it('applies a pick at once and keeps the menu open', () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);
        const { options, picks } = fakeAppearance('system');

        openQaapAccountMenu(anchor, testCommands(), buildQaapAccountMenuEntries(true, { appearance: options }));

        const radios = [...document.querySelectorAll<HTMLButtonElement>('.theia-qaap-account-menu-theme-option')];
        radios[1].click();

        expect(picks).to.deep.equal(['light']);
        expect(document.querySelector('.theia-qaap-account-menu')).to.not.equal(null);
        expect(radios.map(radio => radio.getAttribute('aria-checked'))).to.deep.equal(['false', 'true', 'false']);
        expect(radios[1].classList.contains('theia-mod-selected')).to.equal(true);
    });

    it('moves between options with the arrow keys and applies them, while Escape still closes the menu', () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);
        const { options, picks } = fakeAppearance('system');

        openQaapAccountMenu(anchor, testCommands(), buildQaapAccountMenuEntries(true, { appearance: options }));

        const radios = [...document.querySelectorAll<HTMLButtonElement>('.theia-qaap-account-menu-theme-option')];
        radios[0].focus();
        radios[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        expect(picks).to.deep.equal(['light']);
        expect(document.activeElement).to.equal(radios[1]);

        radios[1].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        radios[0].dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        expect(picks).to.deep.equal(['light', 'system', 'dark']);
        expect(document.activeElement).to.equal(radios[2]);

        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(document.querySelector('.theia-qaap-account-menu')).to.equal(null);
    });

    it('keeps the account menu flat: no separators, no Harnesses catalog card', () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);

        openQaapAccountMenu(anchor, testCommands(), buildQaapAccountMenuEntries(true));

        const menu = document.querySelector('.theia-qaap-account-menu');
        expect(menu?.querySelectorAll('.theia-qaap-account-menu-separator')).to.have.lengthOf(0);
        expect(menu?.querySelector('.theia-qaap-account-menu-catalog-card')).to.equal(null);
        expect(menu?.textContent).to.not.include('Harnesses');
    });

    it('renders the shared IDE/Agents switch with icons and text labels while preserving accessible names, tooltips and selection', () => {
        let selected: string | undefined;
        const field = createQaapViewModeSwitch({
            activeId: 'editor',
            onSelect: id => { selected = id; },
        });
        document.body.append(field.root);

        const bar = field.root.querySelector('.theia-qaap-segmented-bar');
        const buttons = [...field.root.querySelectorAll<HTMLButtonElement>('.theia-qaap-segmented-option')];
        expect(bar?.classList.contains('theia-mod-icon-only')).to.equal(true);
        expect(field.root.classList.contains('theia-mod-with-labels')).to.equal(true);
        expect(buttons).to.have.length(2);
        // Visible text labels (shown on desktop by CSS, hidden on mobile and narrow hosts).
        expect(buttons[0].querySelector('.theia-qaap-segmented-option-label')?.textContent).to.equal('IDE');
        expect(buttons[1].querySelector('.theia-qaap-segmented-option-label')?.textContent).to.equal('ADE');
        // Accessible names stay short; tooltips are the longer descriptions.
        expect(buttons[0].getAttribute('aria-label')).to.equal('IDE');
        expect(buttons[1].getAttribute('aria-label')).to.equal('ADE');
        expect(buttons[0].title).to.equal('Open the IDE (editor, terminal, files)');
        expect(buttons[1].title).to.equal('ADE — Agentic Development Environment (agents and tasks)');

        buttons[1].click();
        expect(field.getValue()).to.equal('agent');
        expect(selected).to.equal('agent');
    });
});

describe('account menu profile row and Feedback entry', () => {

    const profile = {
        name: 'Ada Lovelace',
        login: 'ada',
        renderAvatar: (host: HTMLElement): void => {
            host.textContent = 'AL';
        },
    };

    it('puts the profile first, also that of the GitHub CLI while signed out of Qaap', () => {
        for (const signedIn of [true, false]) {
            const entries = buildQaapAccountMenuEntries(signedIn, { profile });
            expect(entries[0].kind).to.equal('profile');
            expect(entries[0].profile).to.equal(profile);
        }
        expect(buildQaapAccountMenuEntries(false).some(entry => entry.kind === 'profile')).to.equal(false);
    });

    it('offers Feedback on the Work Hub and the IDE menu of a host that has it, signed in or in local mode', () => {
        const openFeedback = (): void => undefined;
        const hub = buildQaapAccountMenuEntries(true, { workHub: true, openFeedback });
        const ide = buildQaapAccountMenuEntries(true, { openFeedback });
        const feedback = (entries: ReturnType<typeof buildQaapAccountMenuEntries>): unknown =>
            entries.find(entry => entry.kind === 'action' && entry.label === 'Feedback');
        expect(feedback(hub)).to.not.equal(undefined);
        expect(feedback(ide)).to.not.equal(undefined);
        expect(feedback(buildQaapAccountMenuEntries(false, { openFeedback }))).to.not.equal(undefined);
        expect(feedback(buildQaapAccountMenuEntries(true))).to.equal(undefined);
    });

    it('no longer lists Usage in the menu', () => {
        const entries = buildQaapAccountMenuEntries(true, { workHub: true, openBilling: () => undefined, openSettings: () => undefined, openFeedback: () => undefined, profile });
        expect(entries.some(entry => entry.label === 'Usage')).to.equal(false);
    });

    describe('rendering', () => {
        let disableJSDOM: (() => void) | undefined;
        let previousRequestAnimationFrame: typeof requestAnimationFrame | undefined;

        before(() => {
            disableJSDOM = enableJSDOM();
            previousRequestAnimationFrame = globalThis.requestAnimationFrame;
            const raf = (callback: FrameRequestCallback): number => {
                callback(0);
                return 1;
            };
            (globalThis as unknown as { requestAnimationFrame: typeof requestAnimationFrame }).requestAnimationFrame = raf;
            window.requestAnimationFrame = raf;
        });

        after(() => {
            dismissQaapAccountMenu();
            if (previousRequestAnimationFrame) {
                globalThis.requestAnimationFrame = previousRequestAnimationFrame;
                window.requestAnimationFrame = previousRequestAnimationFrame;
            }
            disableJSDOM?.();
            disableJSDOM = undefined;
        });

        afterEach(() => {
            dismissQaapAccountMenu();
            document.body.innerHTML = '';
        });

        const commands = (): CommandRegistry => ({
            getCommand: (id: string) => ({ id }),
            isEnabled: () => true,
            executeCommand: async () => undefined,
        } as unknown as CommandRegistry);

        const open = (entries: ReturnType<typeof buildQaapAccountMenuEntries>): HTMLElement => {
            const anchor = document.createElement('button');
            document.body.append(anchor);
            openQaapAccountMenu(anchor, commands(), entries);
            return document.querySelector<HTMLElement>('.theia-qaap-account-menu')!;
        };

        it('draws the account row with the bold name and the @login line, and no separator element', () => {
            const menu = open(buildQaapAccountMenuEntries(true, { profile, openFeedback: () => undefined }));
            const row = menu.querySelector('.theia-qaap-account-menu-profile');
            expect(row?.getAttribute('role')).to.equal('group');
            expect(row?.getAttribute('aria-label')).to.equal('Ada Lovelace, @ada');
            expect(row?.querySelector('.theia-qaap-account-menu-profile-name')?.textContent).to.equal('Ada Lovelace');
            expect(row?.querySelector('.theia-qaap-account-menu-profile-login')?.textContent).to.equal('@ada');
            expect(row?.querySelector('.theia-qaap-account-menu-profile-avatar')?.textContent).to.equal('AL');
            expect(row?.tagName).to.not.equal('BUTTON');
            expect(menu.querySelectorAll('.theia-qaap-account-menu-separator')).to.have.lengthOf(0);
            expect(menu.querySelector('[role="separator"]')).to.equal(null);
            // The row is the first child, before the first menu item.
            expect(menu.firstElementChild).to.equal(row);
        });

        it('leaves out the login line when it equals the name or is empty', () => {
            const menu = open(buildQaapAccountMenuEntries(true, { profile: { name: 'ada', login: 'ada', renderAvatar: () => undefined } }));
            expect(menu.querySelector('.theia-qaap-account-menu-profile-login')).to.equal(null);
            expect(menu.querySelector('.theia-qaap-account-menu-profile')?.getAttribute('aria-label')).to.equal('ada');
        });

        it('shows Feedback as a menu item with its icon and no Usage item', () => {
            const menu = open(buildQaapAccountMenuEntries(true, { workHub: true, openSettings: () => undefined, openFeedback: () => undefined }));
            const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
            const feedback = items.find(item => item.textContent === 'Feedback');
            expect(feedback).to.not.equal(undefined);
            expect(feedback?.querySelector('.codicon-feedback')).to.not.equal(null);
            expect(items.some(item => item.textContent === 'Usage')).to.equal(false);
        });

        it('renders a hostile account name as text, never as markup', () => {
            const hostile = { name: '<img src=x onerror="window.__pwned=1">', login: 'x', renderAvatar: () => undefined };
            const menu = open(buildQaapAccountMenuEntries(true, { profile: hostile }));
            expect(menu.querySelector('.theia-qaap-account-menu-profile img:not([aria-hidden])')).to.equal(null);
            expect(menu.querySelector('.theia-qaap-account-menu-profile-name')?.textContent).to.equal(hostile.name);
        });
    });
});
