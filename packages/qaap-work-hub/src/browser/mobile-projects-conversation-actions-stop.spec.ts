// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileProjectsConversationActionsUi, type MobileProjectsConversationActionsHost } from './mobile-projects-conversation-actions-ui';

disableImportJSDOM();

type Handoff = QaapAgentConversationSummaryDTO['handoff'];

const MOVED = { state: 'local', epoch: 2, movedToDevice: { deviceId: 'pc-1', at: 20 } } as Handoff;
const MOVING = { state: 'cloud', epoch: 1, pendingDevice: { deviceId: 'pc-1', requestId: 'r', requestedAt: 10 } } as unknown as Handoff;

/** Stop goes where the task runs, also when the composer was built before the move to the computer was known. */
describe('MobileProjectsConversationActionsUi stop target', () => {

    interface Leases { readonly mounted?: Handoff; readonly stored?: Handoff; readonly open?: Handoff; readonly cloudSide?: boolean }

    let savedFetch: typeof globalThis.fetch;
    let cloudStops: number;

    beforeEach(() => {
        savedFetch = globalThis.fetch;
        cloudStops = 0;
        globalThis.fetch = (async () => {
            cloudStops += 1;
            return new Response('{}', { status: 200 });
        }) as typeof globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = savedFetch;
    });

    function stop(id: string, leases: Leases): string[] {
        const remoteStops: string[] = [];
        const summary = (handoff: Handoff): QaapAgentConversationSummaryDTO =>
            ({ id, cwd: '/p', title: 't', status: 'streaming', createdAt: 1, updatedAt: 1, handoff } as unknown as QaapAgentConversationSummaryDTO);
        const host = {
            cardMenuUi: { closeCardMenu: () => undefined },
            cloudHandoff: {
                isCloudSide: () => leases.cloudSide !== false,
                stopRemoteAndReport: async (stopped: string) => { remoteStops.push(stopped); return true; },
            },
            conversations: { findSummaryById: () => leases.stored && summary(leases.stored), recordSnapshot: () => undefined },
            transcriptLiveUi: {
                readOpenTranscriptRollbackSnapshot: () => leases.open && { id, handoff: leases.open, messages: [] },
                applyOptimisticConversationCancel: () => undefined,
                refreshOpenTranscriptAfterStop: () => undefined,
            },
            renderList: () => undefined,
        } as unknown as MobileProjectsConversationActionsHost;
        new MobileProjectsConversationActionsUi(host).onCancelConversation({ id: 'p' } as never, summary(leases.mounted));
        return remoteStops;
    }

    it('goes to the computer when only the open transcript knows about the move', () => {
        expect(stop('a', { mounted: MOVING, stored: MOVING, open: MOVED })).to.deep.equal(['a']);
        expect(cloudStops).to.equal(0);
    });

    it('goes to the computer when only the task list knows about the move', () => {
        expect(stop('b', { mounted: undefined, stored: MOVED })).to.deep.equal(['b']);
        expect(cloudStops).to.equal(0);
    });

    it('stays in the cloud for an ordinary conversation', () => {
        expect(stop('c', {})).to.deep.equal([]);
        expect(cloudStops).to.equal(1);
    });

    it('stays in the cloud after the task came back, whatever an older copy says', () => {
        expect(stop('d', { mounted: MOVED, open: { state: 'cloud', epoch: 3 } as Handoff })).to.deep.equal([]);
        expect(cloudStops).to.equal(1);
    });

    it('stops locally on the computer itself', () => {
        expect(stop('e', { mounted: MOVED, cloudSide: false })).to.deep.equal([]);
        expect(cloudStops).to.equal(1);
    });
});
