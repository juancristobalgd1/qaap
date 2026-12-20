// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { QaapCloudHandoffNewTaskTarget, QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import { resolveQaapCloudHandoffUiState } from '@theia/qaap-shared-core/lib/common/qaap-cloud-handoff-ui-model';
import { buildCloudHandoffMenuItem, createCloudHandoffRowBadge, QAAP_CLOUD_HANDOFF_ROW_BADGE_CLASS } from './mobile-projects-cloud-handoff-menu';
import { createCloudHandoffTargetChip, QAAP_CLOUD_HANDOFF_TARGET_CHIP_CLASS, syncCloudHandoffTargetChips } from './mobile-projects-cloud-handoff-target-chip';
import { buildWorkHubSessionsSidebarRowFingerprint } from '../common/qaap-work-hub-sessions-sidebar-fingerprint';
import { buildWorkHubInboxRowFingerprintFromSummary } from '../common/qaap-work-hub-inbox-fingerprint';

disableImportJSDOM();

interface FakeService {
    readonly service: QaapCloudHandoffService;
    readonly calls: string[];
    available: boolean;
    inFlight: Map<string, 'moving' | 'returning'>;
    linked: boolean;
    targets: Map<string, QaapCloudHandoffNewTaskTarget>;
}

function fakeService(): FakeService {
    const fake: Partial<FakeService> & { calls: string[] } = { calls: [], available: true, inFlight: new Map(), linked: true, targets: new Map() };
    const service = {
        isAvailable: () => fake.available,
        stateOf: (conversation: { id: string; handoff?: { state: 'local' | 'moving' | 'cloud' | 'returning' } }) =>
            resolveQaapCloudHandoffUiState(conversation.handoff, fake.inFlight!.get(conversation.id)),
        moveToCloud: async (request: { conversationId: string; projectKey: string }) => {
            fake.calls.push(`move:${request.conversationId}:${request.projectKey}`);
            return 'moved';
        },
        bringBack: async (id: string) => { fake.calls.push(`bring-back:${id}`); return 'returned'; },
        newTaskTarget: (projectId: string) => fake.targets!.get(projectId) ?? 'local',
        chooseNewTaskTarget: async (projectId: string, target: QaapCloudHandoffNewTaskTarget) => {
            fake.calls.push(`choose:${projectId}:${target}`);
            const chosen = target === 'cloud' && !fake.linked ? 'local' : target;
            fake.targets!.set(projectId, chosen);
            return chosen;
        },
    } as unknown as QaapCloudHandoffService;
    return Object.assign(fake, { service }) as FakeService;
}

const summary = (extra: Partial<QaapAgentConversationSummaryDTO> = {}): QaapAgentConversationSummaryDTO => ({
    id: 'c1', cwd: '/wt/c1', parallelBaseCwd: '/repo', agentId: 'claude', title: 'Fix login', status: 'idle',
    createdAt: 1, updatedAt: 1, messageCount: 2, ...extra,
} as QaapAgentConversationSummaryDTO);

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('Work Hub cloud handoff entry points', () => {

    useSuiteJSDOM();

    describe('conversation menu item', () => {
        it('offers Move to cloud while local (disabled mid-turn) and moves for the source project', () => {
            const fake = fakeService();
            let closed = 0;
            const item = buildCloudHandoffMenuItem(fake.service, summary(), () => closed++)!;
            expect(item).to.include({ label: 'Move to cloud', iconClass: 'codicon-cloud-upload', disabled: false });
            item.onSelect();
            expect(fake.calls).to.deep.equal(['move:c1:/repo']);
            expect(closed).to.equal(1);
            expect(buildCloudHandoffMenuItem(fake.service, summary({ status: 'streaming' }))!.disabled).to.equal(true);
        });

        it('offers Bring back in the cloud, a disabled progress label while this window moves it, Retry after an interruption', () => {
            const fake = fakeService();
            const inCloud = buildCloudHandoffMenuItem(fake.service, summary({ handoff: { state: 'cloud', epoch: 1 } }))!;
            expect(inCloud).to.include({ label: 'Bring back', iconClass: 'codicon-cloud-download', disabled: false });
            inCloud.onSelect();
            expect(fake.calls).to.deep.equal(['bring-back:c1']);
            fake.inFlight.set('c1', 'moving');
            expect(buildCloudHandoffMenuItem(fake.service, summary())).to.include({ label: 'Moving to the cloud…', disabled: true });
            fake.inFlight.set('c1', 'returning');
            expect(buildCloudHandoffMenuItem(fake.service, summary({ handoff: { state: 'cloud', epoch: 1 } }))).to.include({ label: 'Bringing it back…', disabled: true });
            fake.inFlight.clear();
            expect(buildCloudHandoffMenuItem(fake.service, summary({ handoff: { state: 'moving', epoch: 1 } }))!.label).to.equal('Retry moving to cloud');
        });

        it('is absent off the desktop app / with the flag off, and for legacy Theia chats', () => {
            const fake = fakeService();
            expect(buildCloudHandoffMenuItem(undefined, summary())).to.equal(undefined);
            expect(buildCloudHandoffMenuItem(fake.service, summary({ source: 'theia-chat' }))).to.equal(undefined);
            fake.available = false;
            expect(buildCloudHandoffMenuItem(fake.service, summary({ handoff: { state: 'cloud', epoch: 1 } }))).to.equal(undefined);
        });
    });

    describe('sidebar row badge', () => {
        it('shows a cloud badge only while the conversation is away, and only when the handoff UI is available', () => {
            const fake = fakeService();
            const badge = createCloudHandoffRowBadge(fake.service, summary({ handoff: { state: 'cloud', epoch: 1 } }))!;
            expect(badge.classList.contains(QAAP_CLOUD_HANDOFF_ROW_BADGE_CLASS)).to.equal(true);
            expect(badge.classList.contains('codicon-cloud')).to.equal(true);
            expect(badge.getAttribute('aria-label')).to.equal('Running in Qaaq cloud');
            expect(createCloudHandoffRowBadge(fake.service, summary())).to.equal(undefined);
            expect(createCloudHandoffRowBadge(fake.service, summary({ handoff: { state: 'local', epoch: 2 } }))).to.equal(undefined);
            fake.available = false;
            expect(createCloudHandoffRowBadge(fake.service, summary({ handoff: { state: 'cloud', epoch: 1 } }))).to.equal(undefined);
            expect(createCloudHandoffRowBadge(undefined, summary({ handoff: { state: 'cloud', epoch: 1 } }))).to.equal(undefined);
        });

        it('repaints the row when the lease changes (row fingerprints include it)', () => {
            const options = { pinned: false, isCurrent: false, visualStatusId: 'idle' };
            const local = summary();
            const cloud = summary({ handoff: { state: 'cloud', epoch: 1 } });
            expect(buildWorkHubSessionsSidebarRowFingerprint(local, options)).to.not.equal(buildWorkHubSessionsSidebarRowFingerprint(cloud, options));
            const inbox = { rowKey: 'c1', visualStatusId: 'idle' };
            expect(buildWorkHubInboxRowFingerprintFromSummary(local, inbox)).to.not.equal(buildWorkHubInboxRowFingerprintFromSummary(cloud, inbox));
        });
    });

    describe('new task "This Mac | Cloud" chip', () => {
        it('starts on this computer; choosing Cloud records it for the project', async () => {
            const fake = fakeService();
            const chip = createCloudHandoffTargetChip(fake.service, 'p1')!;
            const checked = (): string | undefined => chip.querySelector('[aria-checked="true"]')?.getAttribute('data-target') ?? undefined;
            expect(checked()).to.equal('local');
            chip.querySelector<HTMLButtonElement>('button[data-target="cloud"]')!.click();
            await flush();
            expect(fake.calls).to.deep.equal(['choose:p1:cloud']);
            expect(checked()).to.equal('cloud');
            expect(fake.service.newTaskTarget('p1')).to.equal('cloud');
        });

        it('stays on this computer when Cloud needs a link first (the service shows the link prompt)', async () => {
            const fake = fakeService();
            fake.linked = false;
            const chip = createCloudHandoffTargetChip(fake.service, 'p1')!;
            chip.querySelector<HTMLButtonElement>('button[data-target="cloud"]')!.click();
            await flush();
            expect(chip.querySelector('[aria-checked="true"]')?.getAttribute('data-target')).to.equal('local');
        });

        it('is added once the handoff becomes available and removed when it is not', () => {
            const fake = fakeService();
            const root = document.createElement('div');
            const row = document.createElement('div');
            row.className = 'qaap-empty-welcome-workspace-controls';
            root.append(row);
            fake.available = false;
            expect(createCloudHandoffTargetChip(fake.service, 'p1')).to.equal(undefined);
            syncCloudHandoffTargetChips(root, fake.service, 'p1');
            expect(row.querySelector(`.${QAAP_CLOUD_HANDOFF_TARGET_CHIP_CLASS}`)).to.equal(null);
            fake.available = true;
            syncCloudHandoffTargetChips(root, fake.service, 'p1');
            syncCloudHandoffTargetChips(root, fake.service, 'p1');
            expect(row.querySelectorAll(`.${QAAP_CLOUD_HANDOFF_TARGET_CHIP_CLASS}`)).to.have.length(1);
            fake.available = false;
            syncCloudHandoffTargetChips(root, fake.service, 'p1');
            expect(row.querySelector(`.${QAAP_CLOUD_HANDOFF_TARGET_CHIP_CLASS}`)).to.equal(null);
        });
    });
});

describe('cloud handoff menu and badge for an automatic handoff', () => {

    useSuiteJSDOM();

    it('shows a disabled "Moved to the cloud when this computer slept" while it settles and "Bring back now" while the cloud finishes', () => {
        const fake = fakeService();
        const parked = buildCloudHandoffMenuItem(fake.service, summary({ handoff: { state: 'moving', epoch: 0, auto: { reason: 'suspend', at: 1 } } }))!;
        expect(parked.label).to.equal('Moved to the cloud when this computer slept');
        expect(parked.disabled).to.equal(true);
        const finishing = buildCloudHandoffMenuItem(fake.service, summary({ handoff: { state: 'cloud', epoch: 1, auto: { reason: 'suspend', at: 1 } } }))!;
        expect(finishing.label).to.equal('Bring back now');
        expect(finishing.disabled).to.equal(false);
        finishing.onSelect();
        expect(fake.calls).to.deep.equal(['bring-back:c1']);
        // A manual interrupted move keeps its retry entry.
        expect(buildCloudHandoffMenuItem(fake.service, summary({ handoff: { state: 'moving', epoch: 1 } }))!.label).to.equal('Retry moving to cloud');
    });

    it('titles the row badge with the automatic copy', () => {
        const fake = fakeService();
        const badge = createCloudHandoffRowBadge(fake.service, summary({ handoff: { state: 'cloud', epoch: 1, auto: { reason: 'suspend', at: 1 } } }))!;
        expect(badge.title).to.equal('Finishing in the cloud — comes back automatically');
        expect(createCloudHandoffRowBadge(fake.service, summary({ handoff: { state: 'cloud', epoch: 1 } }))!.title).to.equal('Running in Qaaq cloud');
    });
});
