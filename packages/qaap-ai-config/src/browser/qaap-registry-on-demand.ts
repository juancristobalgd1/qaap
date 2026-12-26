// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Emitter, Event } from '@theia/core';
import { WidgetManager } from '@theia/core/lib/browser/widget-manager';
import { MessageLoop } from '@theia/core/shared/@lumino/messaging';
import { Widget } from '@theia/core/shared/@lumino/widgets';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { RegistryFetchService } from '@theia/ai-registry/lib/common/registry-fetch-service';
import { VSXExtensionsViewContainer } from '@theia/vsx-registry/lib/browser/vsx-extensions-view-container';
import { QaapRegistryFetchService } from './qaap-registry-fetch-service';

/**
 * Decides when the Extensions view is worth a catalog download. The view is created hidden at startup,
 * and its Installed section resolves right away.
 */
@injectable()
export class QaapRegistryDemand {

    @inject(WidgetManager)
    protected readonly widgetManager: WidgetManager;

    @inject(RegistryFetchService)
    protected readonly fetchService: QaapRegistryFetchService;

    protected readonly onDidShowViewEmitter = new Emitter<void>();
    /** The Extensions view became visible and the catalog is not loaded yet. */
    readonly onDidShowView: Event<void> = this.onDidShowViewEmitter.event;

    @postConstruct()
    protected init(): void {
        this.widgetManager.onDidCreateWidget(({ factoryId, widget }) => {
            if (factoryId === VSXExtensionsViewContainer.ID) {
                this.watch(widget);
            }
        });
        this.widgetManager.getWidgets(VSXExtensionsViewContainer.ID).forEach(widget => this.watch(widget));
    }

    /**
     * True when a section has to render without the catalog for now. If the view is visible the download
     * is started, and `onFailure` runs if it fails so the section can render its offline state.
     */
    defer(onFailure: () => void): boolean {
        if (this.fetchService.isLoaded()) {
            return false;
        }
        if (!this.isViewVisible()) {
            return true;
        }
        if (this.fetchService.hasFailed()) {
            return false;
        }
        this.fetchService.getEntries().catch(error => {
            console.warn('AI registry fetch failed.', error);
            onFailure();
        });
        return true;
    }

    protected isViewVisible(): boolean {
        return this.widgetManager.getWidgets(VSXExtensionsViewContainer.ID).some(widget => widget.isVisible);
    }

    protected watch(widget: Widget): void {
        MessageLoop.installMessageHook(widget, (_, message) => {
            if (message.type === 'after-show' || message.type === 'after-attach') {
                // Theia widgets flag themselves visible when they handle the message, which is after this hook.
                queueMicrotask(() => {
                    if (widget.isVisible && !this.fetchService.isLoaded()) {
                        this.onDidShowViewEmitter.fire();
                    }
                });
            }
            return true;
        });
    }
}
