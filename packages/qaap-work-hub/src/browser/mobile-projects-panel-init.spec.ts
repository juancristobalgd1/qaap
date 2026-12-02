// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { clearPreferDesktopIde, markPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import type { MobileProjectsPanelContext } from './mobile-projects-panel-context';
import { onBootstrapPreviewOpenedHandler } from './mobile-projects-panel-init';

disableImportJSDOM();

describe('mobile-projects-panel-init — bootstrap preview opened', () => {

    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    beforeEach(() => {
        clearPreferDesktopIde();
    });

    afterEach(() => {
        clearPreferDesktopIde();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    function createPanel(selected: string[]): MobileProjectsPanelContext {
        const project = { id: 'p1', name: 'Demo' };
        const summary = { id: 'conv-1' };
        return {
            visible: true,
            agentsHubShellActive: true,
            transcriptController: { state: { transcriptOpenProject: project, transcriptOpenSummary: summary } },
            projectOwnsActiveBootstrap: () => true,
            executionSurfaceTabsUi: { activeExecutionTab: () => 'messages' },
            selectTranscriptTab: (tab: string) => { selected.push(tab); },
        } as unknown as MobileProjectsPanelContext;
    }

    const userOpened = (): Event => new CustomEvent('qaap-bootstrap-preview-opened', { detail: { url: 'http://localhost:3001/', userInitiated: true } });

    it('mirrors a user-initiated preview open into the Work Hub Preview tab', () => {
        const selected: string[] = [];

        onBootstrapPreviewOpenedHandler(createPanel(selected), userOpened());

        expect(selected).to.deep.equal(['preview']);
    });

    it('does not select the Preview tab while the classic IDE is in front (it would cover the IDE with a drawer)', () => {
        markPreferDesktopIde();
        const selected: string[] = [];

        onBootstrapPreviewOpenedHandler(createPanel(selected), userOpened());

        expect(selected).to.deep.equal([]);
    });

    it('ignores agent/auto opens, as before', () => {
        const selected: string[] = [];

        onBootstrapPreviewOpenedHandler(createPanel(selected), new CustomEvent('qaap-bootstrap-preview-opened', { detail: { userInitiated: false } }));

        expect(selected).to.deep.equal([]);
    });
});
