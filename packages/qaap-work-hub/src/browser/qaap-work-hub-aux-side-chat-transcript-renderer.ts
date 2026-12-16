// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    MobileProjectsTranscriptMessagesUi,
    type MobileProjectsTranscriptMessagesHost,
} from '@theia/qaap-transcript/lib/browser/mobile-projects-transcript-messages-ui';
import {
    bindTranscriptOverlayStateAccessors,
    TranscriptOverlayState,
} from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-overlay-state';
import { MobileProjectsTranscriptUi } from '@theia/qaap-transcript-overlay/lib/browser/mobile-projects-transcript-ui';
import type { WorkHubTranscriptBridge } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapWorkHubSideChatTranscriptRenderer } from './qaap-work-hub-aux-side-chat-view';
import { ensureTranscriptSurfaceCss } from './ensure-transcript-surface-css';

/**
 * Renders the side chat with the main transcript's own renderer (thinking, tool timeline, markdown, errors,
 * streaming), so both read the same.
 *
 * The renderer reads and writes the open-transcript state on its host (`transcriptLastConv`, rendered ids,
 * stream clocks…). On the panel those are accessors into the main conversation's state, so the side chat's
 * host derives from the panel (markdown, services and label helpers are shared, read-only) but gets its own
 * `TranscriptOverlayState` bound the same way: nothing the side chat renders can touch the main transcript.
 * Actions that act on "the open conversation" (stop, retry, turn result card, settled chrome) are removed,
 * since on this host they would hit the main task. The virtual-list controller (`transcriptUi`) is the side
 * chat's own too: rendering mounts or disposes the list it holds, and the panel's holds the main transcript's.
 */
export function createQaapWorkHubSideChatTranscriptRenderer(
    panel: MobileProjectsTranscriptMessagesHost & WorkHubTranscriptBridge,
): QaapWorkHubSideChatTranscriptRenderer {
    void ensureTranscriptSurfaceCss();
    const host = Object.create(panel) as MobileProjectsTranscriptMessagesHost;
    bindTranscriptOverlayStateAccessors(host, new TranscriptOverlayState());
    const own = (key: string, value: unknown): void => {
        Object.defineProperty(host, key, { value, writable: true, enumerable: true, configurable: true });
    };
    own('projects', [...panel.projects]);
    own('conversations', undefined);
    own('turnResultApi', undefined);
    own('cancelOpenTranscriptStream', undefined);
    own('retryOpenTranscriptStream', undefined);
    own('retryOpenFailedConversationTask', undefined);
    own('retryOpenTranscriptConversation', undefined);
    own('resolveFallbackHarnessForOpenConversation', undefined);
    own('continueOpenFailedConversationWithHarness', undefined);
    own('requestTranscriptPreview', undefined);
    own('maybeSyncTranscriptVisuallySettledChrome', () => undefined);
    own('transcriptUserScrollPinDispose', { dispose: () => undefined });
    const transcriptUi = new MobileProjectsTranscriptUi();
    own('transcriptUi', transcriptUi);
    const messages = new MobileProjectsTranscriptMessagesUi(host, panel);
    return {
        render(container: HTMLElement, conversation: QaapAgentConversationDTO): void {
            host.transcriptChatHost = container;
            messages.renderTranscriptMessages(container, conversation);
        },
        dispose(): void {
            messages.dispose();
            // Scroll chrome (observers and a document-level selectionchange listener) and the virtual list.
            host.transcriptUserScrollPinDispose.dispose();
            host.transcriptUserScrollPinDispose = { dispose: () => undefined };
            transcriptUi.disposeList();
            host.transcriptChatHost = undefined;
            host.transcriptLastConv = undefined;
        },
    };
}
