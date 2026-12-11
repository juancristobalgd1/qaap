// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import { Disposable } from '@theia/core/lib/common/disposable';
import { ILogger } from '@theia/core/lib/common/logger';
import { ConnectionStatus, ConnectionStatusService } from '@theia/core/lib/browser/connection-status-service';
import { StatusBar, StatusBarEntry } from '@theia/core/lib/browser/status-bar/status-bar';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QaapApplicationConnectionStatusContribution } from './qaap-application-connection-status-contribution';
import { QaapBackendReachability, QaapBackendReachabilityService } from './qaap-backend-reachability-service';
import { QaapBackendRestartBanner } from './qaap-backend-restart-banner';

disableImportJSDOM();

class FakeConnectionStatusService {
    protected readonly emitter = new Emitter<ConnectionStatus>();
    readonly onStatusChange = this.emitter.event;
    readonly currentStatus = ConnectionStatus.ONLINE;

    set(status: ConnectionStatus): void {
        this.emitter.fire(status);
    }
}

class FakeReachability {
    state: QaapBackendReachability = 'online';
    protected readonly emitter = new Emitter<QaapBackendReachability>();
    readonly onDidChange = this.emitter.event;

    set(state: QaapBackendReachability): void {
        this.state = state;
        this.emitter.fire(state);
    }
}

class FakeStatusBar {
    readonly elements = new Map<string, StatusBarEntry>();

    setElement(id: string, entry: StatusBarEntry): Promise<void> {
        this.elements.set(id, entry);
        return Promise.resolve();
    }

    removeElement(id: string): void {
        this.elements.delete(id);
    }
}

class FakeBanner extends QaapBackendRestartBanner {
    shown = 0;
    removed = 0;

    override show(): Disposable {
        this.shown++;
        return Disposable.create(() => this.removed++);
    }
}

describe('QaapApplicationConnectionStatusContribution', () => {

    useSuiteJSDOM();

    let connection: FakeConnectionStatusService;
    let reachability: FakeReachability;
    let statusBar: FakeStatusBar;
    let banner: FakeBanner;

    beforeEach(() => {
        connection = new FakeConnectionStatusService();
        reachability = new FakeReachability();
        statusBar = new FakeStatusBar();
        banner = new FakeBanner();
        // Constructing subscribes to the connection status, exactly like the upstream contribution.
        new QaapApplicationConnectionStatusContribution(
            connection as unknown as ConnectionStatusService,
            statusBar as unknown as StatusBar,
            {} as ILogger,
            reachability as unknown as QaapBackendReachabilityService,
            banner
        );
    });

    afterEach(() => {
        connection.set(ConnectionStatus.ONLINE);
        document.body.className = '';
    });

    it('shows nothing until the reachability service has classified the outage', () => {
        connection.set(ConnectionStatus.OFFLINE);
        expect(statusBar.elements.size).to.equal(0);
        expect(document.body.classList.contains('theia-mod-offline')).to.equal(false);
        expect(banner.shown).to.equal(0);
    });

    it('shows the restarting item, class and banner without the offline styling', () => {
        connection.set(ConnectionStatus.OFFLINE);
        reachability.set('restarting');
        const item = statusBar.elements.get('qaap-backend-restarting');
        expect(item?.text).to.contain('$(sync~spin)');
        expect(document.body.classList.contains('qaap-mod-backend-restarting')).to.equal(true);
        expect(document.body.classList.contains('theia-mod-offline')).to.equal(false);
        expect(statusBar.elements.has('connection-status')).to.equal(false);
        expect(banner.shown).to.equal(1);
    });

    it('delegates network-offline to the upstream offline presentation', () => {
        connection.set(ConnectionStatus.OFFLINE);
        reachability.set('network-offline');
        expect(statusBar.elements.has('connection-status')).to.equal(true);
        expect(document.body.classList.contains('theia-mod-offline')).to.equal(true);
        expect(document.body.classList.contains('qaap-mod-backend-restarting')).to.equal(false);
        expect(banner.shown).to.equal(0);
    });

    it('swaps the presentation when the classification changes', () => {
        connection.set(ConnectionStatus.OFFLINE);
        reachability.set('network-offline');
        reachability.set('restarting');
        expect(statusBar.elements.has('connection-status')).to.equal(false);
        expect(document.body.classList.contains('theia-mod-offline')).to.equal(false);
        expect(statusBar.elements.has('qaap-backend-restarting')).to.equal(true);
        reachability.set('network-offline');
        expect(statusBar.elements.has('qaap-backend-restarting')).to.equal(false);
        expect(document.body.classList.contains('qaap-mod-backend-restarting')).to.equal(false);
        expect(banner.removed).to.equal(1);
        expect(statusBar.elements.has('connection-status')).to.equal(true);
    });

    it('cleans everything up when the connection comes back', () => {
        connection.set(ConnectionStatus.OFFLINE);
        reachability.set('restarting');
        connection.set(ConnectionStatus.ONLINE);
        reachability.set('online');
        expect(statusBar.elements.size).to.equal(0);
        expect(document.body.classList.contains('qaap-mod-backend-restarting')).to.equal(false);
        expect(banner.removed).to.equal(1);
    });

    it('ignores later classifications once back online', () => {
        connection.set(ConnectionStatus.OFFLINE);
        connection.set(ConnectionStatus.ONLINE);
        reachability.set('restarting');
        expect(statusBar.elements.size).to.equal(0);
        expect(banner.shown).to.equal(0);
    });
});

describe('QaapApplicationConnectionStatusContribution with a control plane that keeps answering', () => {

    useSuiteJSDOM();

    it('shows the banner once the reachability service reports restarting after a repeated 200, and cleans up on ONLINE', () => {
        const connection = new FakeConnectionStatusService();
        const reachability = new FakeReachability();
        const statusBar = new FakeStatusBar();
        const banner = new FakeBanner();
        new QaapApplicationConnectionStatusContribution(
            connection as unknown as ConnectionStatusService,
            statusBar as unknown as StatusBar,
            {} as ILogger,
            reachability as unknown as QaapBackendReachabilityService,
            banner
        );
        connection.set(ConnectionStatus.OFFLINE);
        // First 200: the service stays online (silent): no banner, no offline item.
        expect(banner.shown).to.equal(0);
        expect(statusBar.elements.size).to.equal(0);
        // Second 200 while still offline: the service now reports restarting.
        reachability.set('restarting');
        expect(banner.shown).to.equal(1);
        expect(statusBar.elements.has('qaap-backend-restarting')).to.equal(true);
        connection.set(ConnectionStatus.ONLINE);
        expect(banner.removed).to.equal(1);
        expect(statusBar.elements.size).to.equal(0);
        expect(document.body.classList.contains('qaap-mod-backend-restarting')).to.equal(false);
    });
});

describe('QaapBackendRestartBanner', () => {

    useSuiteJSDOM();

    it('renders an accessible status region with the localized text and removes it on dispose', () => {
        const banner = new QaapBackendRestartBanner();
        const handle = banner.show(document);
        const element = document.querySelector('.qaap-backend-restart-banner');
        expect(element?.getAttribute('role')).to.equal('status');
        expect(element?.getAttribute('aria-live')).to.equal('polite');
        expect(element?.textContent).to.contain('Updating');
        expect(element?.textContent).to.contain('Reconnecting automatically');
        banner.show(document).dispose();
        expect(document.querySelectorAll('.qaap-backend-restart-banner').length).to.equal(0);
        handle.dispose();
    });
});
