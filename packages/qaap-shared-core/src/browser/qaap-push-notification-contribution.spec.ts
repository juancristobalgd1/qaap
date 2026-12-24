// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
FrontendApplicationConfigProvider.set({});

// Loaded first: the preview content and the bootstrap service import each other.
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { expect } from 'chai';
import type { QaapNotificationKind } from '../common/qaap-notification-kinds';
import { QaapPushNotificationContribution } from './qaap-push-notification-contribution';

disableJSDOM();

class TestContribution extends QaapPushNotificationContribution {
    protected override readonly blink = { blinkWindow: async () => undefined } as never;
    protected override readonly completionSound = { play: () => undefined } as never;
    protected override readonly notificationSettings: never;

    constructor(disabled: readonly QaapNotificationKind[]) {
        super();
        this.notificationSettings = { systemNotifications: true, allows: (kind: QaapNotificationKind) => !disabled.includes(kind) } as never;
    }

    fireBoth(): void {
        this.notifyAgentNeedsConfirmation('Codex', 'c1');
        this.notifyBootstrapFailed('install', 'npm failed');
    }
}

describe('QaapPushNotificationContribution', () => {

    let disposeJSDOM: () => void;
    before(() => {
        disposeJSDOM = enableJSDOM();
        // The configuration lives on the window of this suite.
        FrontendApplicationConfigProvider.set({});
    });
    after(() => disposeJSDOM());

    const scope = globalThis as { Notification?: unknown };
    let original: unknown;
    let shown: string[];

    beforeEach(() => {
        original = scope.Notification;
        shown = [];
        scope.Notification = class {
            static permission = 'granted';
            constructor(title: string) { shown.push(title); }
        };
    });
    afterEach(() => { scope.Notification = original; });

    it('shows only the kinds the account did not turn off', () => {
        new TestContribution([]).fireBoth();
        expect(shown).to.deep.equal(['Agent needs your confirmation', 'Build failed']);
        shown = [];
        new TestContribution(['attention']).fireBoth();
        expect(shown).to.deep.equal(['Build failed']);
        shown = [];
        new TestContribution(['preview']).fireBoth();
        expect(shown).to.deep.equal(['Agent needs your confirmation']);
    });
});
