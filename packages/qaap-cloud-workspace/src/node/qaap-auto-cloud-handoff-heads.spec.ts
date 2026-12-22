// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAutoCloudHandoffService } from './qaap-auto-cloud-handoff-service';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

const ENV_KEYS = ['QAAP_CLOUD_HANDOFF', 'QAAP_DESKTOP', 'QAAP_TENANT_BACKEND_MODE'] as const;
const T0 = 1_800_000_000_000;

/** Timers are not run: the passes under test are called directly. */
class QuietAutoCloudHandoffService extends QaapAutoCloudHandoffService {
    protected override now(): number {
        return T0;
    }
    protected override scheduleInterval(): unknown {
        return {};
    }
    protected override cancelInterval(): void { }
    protected override scheduleTimeout(): unknown {
        return {};
    }
    protected override cancelTimeout(): void { }
}

describe('QaapAutoCloudHandoffService passes over cold rows', () => {
    let saved: Record<string, string | undefined>;
    let loads: string[];
    let conversations: QaapTrackedConversationMap;
    let service: QuietAutoCloudHandoffService;

    const conversation = (id: string, overrides: Partial<QaapAgentConversation> = {}): QaapAgentConversation => ({
        id, cwd: `/work/${id}`, agentId: 'claude', title: id, status: 'idle', createdAt: 1, updatedAt: 1, ownerLogin: 'alice',
        messages: [{ id: `${id}-u1`, role: 'user', content: 'hello', createdAt: 1 }], ...overrides,
    });

    beforeEach(() => {
        saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
        process.env.QAAP_CLOUD_HANDOFF = '1';
        process.env.QAAP_DESKTOP = '1';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        loads = [];
        const disk = new Map<string, QaapAgentConversation>();
        conversations = new QaapTrackedConversationMap();
        // The cold rows are loaded first, so the hot cap of two evicts them: six cold, two hot.
        const rows = [
            conversation('cold-cloud', { handoff: { state: 'cloud', epoch: 2, auto: { reason: 'suspend', at: T0 } } }),
            ...[1, 2, 3, 4, 5].map(index => conversation(`cold-idle-${index}`)),
            conversation('hot-idle-1'),
            conversation('hot-idle-2'),
        ];
        for (const row of rows) {
            disk.set(row.id, row);
            conversations.load(row.id, row, `hash-${row.id}`);
        }
        conversations.attachColdStorage({
            maxHotEntries: 2,
            loadRow: id => {
                loads.push(id);
                return disk.get(id);
            },
        });
        const raw = new QuietAutoCloudHandoffService() as unknown as Record<string, unknown>;
        raw.store = {
            conversations,
            get: (id: string): QaapAgentConversation | undefined => conversations.get(id),
            getActiveTaskIdsForConversation: (): string[] => [],
        };
        raw.client = {};
        raw.transport = {
            status: async (): Promise<{ linked: boolean }> => ({ linked: true }),
            reportBusy: (): void => undefined,
            onPower: (): (() => void) => (): void => undefined,
        };
        raw.settingsStore = { get: (): { enabled: boolean; acceptRemoteTasks: boolean } => ({ enabled: true, acceptRemoteTasks: true }) };
        service = raw as unknown as QuietAutoCloudHandoffService;
    });

    afterEach(() => {
        service.stop();
        for (const key of ENV_KEYS) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    it('ticks and backup-ref cleanups never load a cold row', async () => {
        expect(conversations.coldSize).to.equal(6);
        await service.tick();
        await service.tick();
        await service.tick();
        await service.cleanupSuspendedRefs(T0);
        expect(loads).to.deep.equal([]);
    });

    it('still finds a cold conversation whose handoff has to be reconciled', async () => {
        await service.tick();
        await service.tick();
        const reconcilers = (service as unknown as { reconcilers: Map<string, unknown> }).reconcilers;
        expect([...reconcilers.keys()]).to.deep.equal(['cold-cloud']);
        expect(loads).to.deep.equal([]);
    });
});
