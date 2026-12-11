// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { ILogger } from '@theia/core/lib/common/logger';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import { ApplicationConnectionStatusContribution, ConnectionStatusService } from '@theia/core/lib/browser/connection-status-service';
import { StatusBar, StatusBarAlignment } from '@theia/core/lib/browser/status-bar/status-bar';
import { QaapBackendReachability, QaapBackendReachabilityService } from './qaap-backend-reachability-service';
import { QaapBackendRestartBanner } from './qaap-backend-restart-banner';

/**
 * Replaces the upstream "Offline" status with an "Updating…" banner while the backend restarts
 * (deploys), and keeps upstream behaviour when the network itself is down. Upstream's `statusbarId`
 * is private, so the restarting item uses its own id; the offline item stays upstream's.
 */
@injectable()
export class QaapApplicationConnectionStatusContribution extends ApplicationConnectionStatusContribution {

    static readonly RESTARTING_STATUSBAR_ID = 'qaap-backend-restarting';
    static readonly RESTARTING_BODY_CLASS = 'qaap-mod-backend-restarting';

    protected readonly toDisposeOnRestarting = new DisposableCollection();
    protected readonly toDisposeOnReachability = new DisposableCollection();
    protected presented: QaapBackendReachability = 'online';

    // Upstream injects through the constructor, so a subclass has to repeat the parameters.
    constructor(
        @inject(ConnectionStatusService) connectionStatusService: ConnectionStatusService,
        @inject(StatusBar) statusBar: StatusBar,
        @inject(ILogger) logger: ILogger,
        @inject(QaapBackendReachabilityService) protected readonly reachability: QaapBackendReachabilityService,
        @inject(QaapBackendRestartBanner) protected readonly banner: QaapBackendRestartBanner
    ) {
        super(connectionStatusService, statusBar, logger);
    }

    /** Waits for the reachability classification instead of showing "Offline" immediately. */
    protected override handleOffline(): void {
        this.toDisposeOnReachability.dispose();
        this.toDisposeOnReachability.push(this.reachability.onDidChange(state => this.present(state)));
        this.present(this.reachability.state);
    }

    protected override handleOnline(): void {
        this.toDisposeOnReachability.dispose();
        this.clearPresentation();
        super.handleOnline();
    }

    protected present(state: QaapBackendReachability): void {
        if (state === this.presented) {
            return;
        }
        this.clearPresentation();
        this.presented = state;
        if (state === 'restarting') {
            this.showRestarting();
        } else if (state === 'network-offline') {
            super.handleOffline();
        }
    }

    protected clearPresentation(): void {
        this.toDisposeOnRestarting.dispose();
        this.toDisposeOnOnline.dispose();
        this.presented = 'online';
    }

    protected showRestarting(): void {
        const id = QaapApplicationConnectionStatusContribution.RESTARTING_STATUSBAR_ID;
        const bodyClass = QaapApplicationConnectionStatusContribution.RESTARTING_BODY_CLASS;
        this.statusBar.setElement(id, {
            alignment: StatusBarAlignment.LEFT,
            text: '$(sync~spin) ' + nls.localize('qaap/connection/updatingStatus', 'Updating'),
            tooltip: nls.localize('qaap/connection/updatingDetail', 'Your work is saved. Reconnecting automatically.'),
            priority: 5000
        });
        this.toDisposeOnRestarting.push(Disposable.create(() => this.statusBar.removeElement(id)));
        document.body.classList.add(bodyClass);
        this.toDisposeOnRestarting.push(Disposable.create(() => document.body.classList.remove(bodyClass)));
        this.toDisposeOnRestarting.push(this.banner.show(document));
    }
}
