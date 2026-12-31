// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { EXPLORER_VIEW_CONTAINER_ID } from '@theia/navigator/lib/browser/navigator-widget-factory';
import { FILE_NAVIGATOR_ID } from '@theia/navigator/lib/browser/navigator-widget';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QAAP_MOBILE_PREFER_DESKTOP_IDE_KEY } from '../common/qaap-mobile-work-surface-preference';
import { QaapFileNavigatorContribution } from './qaap-file-navigator-contribution';

disableImportJSDOM();

describe('QaapFileNavigatorContribution', () => {

    useSuiteJSDOM();

    function createContribution(hidden: boolean): {
        contribution: QaapFileNavigatorContribution;
        activated: string[];
        revealed: string[];
    } {
        const activated: string[] = [];
        const revealed: string[] = [];
        const viewContainer = { id: EXPLORER_VIEW_CONTAINER_ID, title: { owner: { id: EXPLORER_VIEW_CONTAINER_ID } } };
        const navigatorWidget = { id: FILE_NAVIGATOR_ID };

        const contribution = Object.create(QaapFileNavigatorContribution.prototype) as QaapFileNavigatorContribution;
        const mutable = contribution as unknown as Record<string, unknown>;
        mutable.shell = {
            node: document.createElement('div'),
            pendingUpdates: Promise.resolve(),
            leftPanelHandler: {
                tabBar: { titles: [viewContainer.title] },
                dockPanel: { widgets: () => [viewContainer] },
                refresh: () => undefined,
            },
            activateWidget: async (id: string) => {
                activated.push(id);
                return viewContainer;
            },
            revealWidget: async (id: string) => {
                revealed.push(id);
                return navigatorWidget;
            },
        };
        mutable.widgetManager = {
            getOrCreateWidget: async (id: string) => id === FILE_NAVIGATOR_ID ? navigatorWidget : viewContainer,
        };
        mutable.sidePanelItemVisibility = {
            ready: Promise.resolve(),
            isHidden: (widgetId: string) => hidden && widgetId === EXPLORER_VIEW_CONTAINER_ID,
        };
        return { contribution, activated, revealed };
    }

    beforeEach(() => {
        window.matchMedia = (query: string): MediaQueryList => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        } as MediaQueryList);
        window.sessionStorage.setItem(QAAP_MOBILE_PREFER_DESKTOP_IDE_KEY, '1');
    });

    it('activates Explorer on startup when it is visible', async () => {
        const { contribution, activated, revealed } = createContribution(false);
        await contribution.initializeLayout({} as never);
        expect(activated).to.deep.equal([EXPLORER_VIEW_CONTAINER_ID]);
        expect(revealed).to.deep.equal([FILE_NAVIGATOR_ID]);
    });

    it('does not activate Explorer on startup when the user hid it', async () => {
        const { contribution, activated, revealed } = createContribution(true);
        await contribution.initializeLayout({} as never);
        expect(activated).to.deep.equal([]);
        expect(revealed).to.deep.equal([]);
    });

    it('still opens Explorer when openView is called explicitly even if hidden', async () => {
        const { contribution, activated, revealed } = createContribution(true);
        await contribution.openView({ activate: true });
        expect(activated).to.deep.equal([EXPLORER_VIEW_CONTAINER_ID]);
        expect(revealed).to.deep.equal([FILE_NAVIGATOR_ID]);
    });
});
