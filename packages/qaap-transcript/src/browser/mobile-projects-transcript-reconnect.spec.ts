// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { MobileProjectsTranscriptLiveUi, type MobileProjectsTranscriptLiveHost } from './mobile-projects-transcript-live-ui';

describe('MobileProjectsTranscriptLiveUi.handleTranscriptTransportReconnected', () => {
    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
    });
    function buildUi(resumable: boolean): {
        ui: MobileProjectsTranscriptLiveUi;
        forcePolls: number;
        activePollArmed: number;
    } {
        let forcePolls = 0;
        let activePollArmed = 0;
        const host = {
            transcriptOpenSummaryId: 'conv-1',
            conversations: {
                canResumeThreadIncrementally: (id: string) => resumable && id === 'conv-1',
            },
        } as unknown as MobileProjectsTranscriptLiveHost;
        const ui = new MobileProjectsTranscriptLiveUi(host);
        ui.ensureTranscriptConversationRefresh = () => undefined;
        ui.ensureTranscriptLiveController = () => ({
            ensureActivePoll: () => { activePollArmed++; },
        }) as ReturnType<MobileProjectsTranscriptLiveUi['ensureTranscriptLiveController']>;
        ui.refreshOpenTranscriptConversation = async () => { forcePolls++; };
        return {
            ui,
            get forcePolls(): number { return forcePolls; },
            get activePollArmed(): number { return activePollArmed; },
        };
    }

    it('skips full GET /:id rehydration when WS protocol v2 can resume the open thread incrementally', () => {
        const harness = buildUi(true);
        harness.ui.handleTranscriptTransportReconnected();
        expect(harness.activePollArmed).to.equal(1);
        expect(harness.forcePolls).to.equal(0);
    });

    it('falls back to full GET /:id rehydration when incremental WS v2 resume is unavailable', () => {
        const harness = buildUi(false);
        harness.ui.handleTranscriptTransportReconnected();
        expect(harness.activePollArmed).to.equal(1);
        expect(harness.forcePolls).to.equal(1);
    });
});
