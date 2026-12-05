// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { MobileProjectsTranscriptMessagesHost } from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-messages-ui';
import type { WorkHubTranscriptBridge } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';
import { MobileProjectsTranscriptUi } from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-ui';
import {
    bindTranscriptOverlayStateAccessors,
    TranscriptOverlayState,
} from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-overlay-state';
import { createQaapWorkHubSideChatTranscriptRenderer } from './qaap-work-hub-aux-side-chat-transcript-renderer';

disableImportJSDOM();

describe('qaap-work-hub-aux-side-chat-transcript-renderer', () => {

    let disableJSDOM: (() => void) | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    /** The panel as the renderer sees it: the main transcript's state behind accessors, its own list controller. */
    function fakePanel(): { panel: MobileProjectsTranscriptMessagesHost & WorkHubTranscriptBridge; state: TranscriptOverlayState; panelUi: MobileProjectsTranscriptUi } {
        const state = new TranscriptOverlayState();
        const panelUi = new MobileProjectsTranscriptUi();
        const panel = { projects: [], transcriptUi: panelUi } as unknown as MobileProjectsTranscriptMessagesHost & WorkHubTranscriptBridge;
        bindTranscriptOverlayStateAccessors(panel, state);
        return { panel, state, panelUi };
    }

    it('never shares the panel\'s virtual-list controller or open-transcript state', () => {
        const { panel, state, panelUi } = fakePanel();
        createQaapWorkHubSideChatTranscriptRenderer(panel);
        // Creating a side chat renderer must leave the panel's own objects untouched.
        expect(panel.transcriptUi).to.equal(panelUi);
        expect(state.transcriptLastConv).to.equal(undefined);
    });

    it('releases the scroll chrome the transcript renderer attached when disposed', () => {
        const { panel } = fakePanel();
        const created: MobileProjectsTranscriptMessagesHost[] = [];
        const originalCreate = Object.create;
        Object.create = ((proto: object | null, props?: PropertyDescriptorMap) => {
            const value = props ? originalCreate(proto, props) : originalCreate(proto);
            if (proto === panel) {
                created.push(value as MobileProjectsTranscriptMessagesHost);
            }
            return value;
        }) as typeof Object.create;
        let renderer: ReturnType<typeof createQaapWorkHubSideChatTranscriptRenderer>;
        try {
            renderer = createQaapWorkHubSideChatTranscriptRenderer(panel);
        } finally {
            Object.create = originalCreate;
        }
        const host = created[0];
        expect(host, 'the side chat host derives from the panel').to.exist;
        expect(host.transcriptUi).to.not.equal(panel.transcriptUi);
        let released = 0;
        // What attachTranscriptScrollChrome stores after a render: observers and a document listener.
        host.transcriptUserScrollPinDispose = { dispose: () => { released += 1; } };
        renderer!.dispose();
        expect(released).to.equal(1);
        expect(panel.transcriptUserScrollPinDispose).to.not.equal(host.transcriptUserScrollPinDispose);
    });
});
