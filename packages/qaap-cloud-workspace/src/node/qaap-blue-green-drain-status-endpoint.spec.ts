// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { QaapBlueGreenDrainStatusEndpoint } from './qaap-blue-green-drain-status-endpoint';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';

describe('QaapBlueGreenDrainStatusEndpoint', () => {
    const emptyPersistenceState = () => ({ rowsReady: true, storageUnavailable: false, writeFailed: false,
        debouncePending: false, queuedWrites: 0, unsavedRows: 0, streamingConversations: 0, pending: false });
    const previous = process.env.QAAP_BG_ENABLE_DRAIN_STATUS;
    const previousBuild = process.env.QAAP_BUILD_SHA;
    const previousFence = process.env.QAAP_BG_ENABLE_ADMISSION_FENCE;
    const previousGeneration = process.env.QAAP_BG_GENERATION;
    const previousAdmissionToken = process.env.QAAP_BG_ADMISSION_TOKEN;
    afterEach(() => {
        if (previous === undefined) {
            delete process.env.QAAP_BG_ENABLE_DRAIN_STATUS;
        } else {
            process.env.QAAP_BG_ENABLE_DRAIN_STATUS = previous;
        }
        if (previousBuild === undefined) {
            delete process.env.QAAP_BUILD_SHA;
        } else {
            process.env.QAAP_BUILD_SHA = previousBuild;
        }
        if (previousFence === undefined) {
            delete process.env.QAAP_BG_ENABLE_ADMISSION_FENCE;
        } else {
            process.env.QAAP_BG_ENABLE_ADMISSION_FENCE = previousFence;
        }
        if (previousGeneration === undefined) {
            delete process.env.QAAP_BG_GENERATION;
        } else {
            process.env.QAAP_BG_GENERATION = previousGeneration;
        }
        if (previousAdmissionToken === undefined) {
            delete process.env.QAAP_BG_ADMISSION_TOKEN;
        } else {
            process.env.QAAP_BG_ADMISSION_TOKEN = previousAdmissionToken;
        }
    });

    it('does not register the internal route unless explicitly enabled', () => {
        delete process.env.QAAP_BG_ENABLE_DRAIN_STATUS;
        let routes = 0;
        new QaapBlueGreenDrainStatusEndpoint().configure({ get: () => { routes++; } } as unknown as Application);
        expect(routes).to.equal(0);
    });

    it('reports real tracked frontend contexts and runner turns on loopback only', () => {
        process.env.QAAP_BG_ENABLE_DRAIN_STATUS = '1';
        process.env.QAAP_BUILD_SHA = 'abcdef123';
        const endpoint = new QaapBlueGreenDrainStatusEndpoint();
        Object.assign(endpoint, {
            taskRunner: { tasks: new Map([['finished-task', { state: 'completed' }]]), isDrainingForDeploy: () => false, setDrainingForDeploy: () => undefined,
                isAdmissionClosedForDeploy: () => false, setAdmissionClosedForDeploy: () => undefined },
            conversationStore: { resumePendingMessagesAfterDeployRollback: () => undefined,
                getDeployDrainPersistenceState: emptyPersistenceState },
            connections: { getTrackedConnectionCount: () => 3 },
            activity: { snapshot: () => ({
                observedActiveTurns: 1, turnScope: 'local', turnSourceCoverage: 'observed',
                activeConnections: 2, activeRequests: 1,
            }) },
        });
        let handler: ((req: Request, res: Response) => void) | undefined;
        endpoint.configure({ get: (_path: string, callback: (req: Request, res: Response) => void) => { handler = callback; } } as unknown as Application);

        const response = (address: string): { status: number; body?: unknown; headers: Record<string, string> } => {
            const result = { status: 200, body: undefined as unknown, headers: {} as Record<string, string> };
            const res = {
                status: (status: number): unknown => { result.status = status; return res; },
                end: (): unknown => res,
                setHeader: (name: string, value: string): void => { result.headers[name] = value; },
                json: (body: unknown): unknown => { result.body = body; return res; },
            };
            handler!({ socket: { remoteAddress: address } } as unknown as Request, res as unknown as Response);
            return result;
        };

        const denied = response('10.0.0.2');
        expect(denied.status).to.equal(404);
        expect(denied.body).to.equal(undefined);
        const local = response('::ffff:127.0.0.1');
        expect(local.status).to.equal(200);
        expect(local.headers['Cache-Control']).to.equal('no-store');
        expect(local.body).to.deep.equal({ ready: true, build: 'abcdef123', activeConnections: 2,
            activeRequests: 1, frontendConnections: 3, activeTurns: 1, turnScope: 'local',
            turnCoverage: 'observed', retirementAuthorized: false, generation: undefined,
            admissionFence: false, fenceOperation: undefined, fenceScope: 'agent-task-runner-and-conversations',
            drainEvidence: { trackedFinishedTasks: 1, pendingConversationSave: false, persistence: emptyPersistenceState(),
                persistenceAtFence: undefined, streamingConversationsBeforeFlush: 0,
                persistenceCoverage: 'typed-store-state-including-debounce-queue-sweeps-and-unsaved-rows',
                taskCountCoverage: 'snapshot-only; task records may be deleted', complete: false } });
    });

    it('reports completion, deferred and failed persistence evidence without authorizing retirement', () => {
        process.env.QAAP_BG_ENABLE_DRAIN_STATUS = '1';
        const endpoint = new QaapBlueGreenDrainStatusEndpoint();
        const tasks = new Map<string, { state: string }>([['running', { state: 'running' }]]);
        let state = emptyPersistenceState();
        Object.assign(endpoint, {
            taskRunner: { tasks, isDrainingForDeploy: () => false, isAdmissionClosedForDeploy: () => false },
            conversationStore: { getDeployDrainPersistenceState: () => state },
            activity: { snapshot: () => ({ observedActiveTurns: 1, turnScope: 'local', turnSourceCoverage: 'observed', activeConnections: 0, activeRequests: 0 }) },
            connections: { getTrackedConnectionCount: () => 0 },
        });
        let handler: ((req: Request, res: Response) => void) | undefined;
        endpoint.configure({ get: (_path: string, callback: (req: Request, res: Response) => void) => { handler = callback; } } as unknown as Application);
        const sample = (): any => {
            const result: { body?: any } = {};
            handler!({ socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
                { setHeader: () => undefined, json: (body: unknown) => { result.body = body; } } as unknown as Response);
            return result.body;
        };
        expect(sample().drainEvidence.pendingConversationSave).to.equal(false);
        tasks.set('running', { state: 'completed' });
        state = { ...state, streamingConversations: 1, queuedWrites: 1, pending: true };
        expect(sample().drainEvidence.pendingConversationSave).to.equal(true);
        expect(sample().drainEvidence.streamingConversationsBeforeFlush).to.equal(1);
        state = { ...state, queuedWrites: 0, debouncePending: true, pending: true };
        expect(sample().drainEvidence.persistence.debouncePending).to.equal(true);
        state = { ...state, debouncePending: false, queuedWrites: 0, pending: false };
        expect(sample().drainEvidence.pendingConversationSave).to.equal(false);
        state = { ...state, writeFailed: true, pending: true };
        const final = sample();
        expect(final.drainEvidence.persistence.writeFailed).to.equal(true);
        expect(final.retirementAuthorized).to.equal(false);
        state = emptyPersistenceState();
        expect(sample().drainEvidence.pendingConversationSave).to.equal(false);
        expect(sample().drainEvidence.persistence.writeFailed).to.equal(false);
    });

    it('fails closed when the store cannot provide persistence coverage', () => {
        process.env.QAAP_BG_ENABLE_DRAIN_STATUS = '1';
        const endpoint = new QaapBlueGreenDrainStatusEndpoint();
        Object.assign(endpoint, {
            taskRunner: { isAdmissionClosedForDeploy: () => false },
            conversationStore: {},
            connections: { getTrackedConnectionCount: () => 0 },
            activity: { snapshot: () => ({ observedActiveTurns: 0, turnScope: 'local', turnSourceCoverage: 'observed', activeConnections: 0, activeRequests: 0 }) },
        });
        let handler: ((req: Request, res: Response) => void) | undefined;
        endpoint.configure({ get: (_path: string, callback: (req: Request, res: Response) => void) => { handler = callback; } } as unknown as Application);
        const result: { body?: any } = {};
        handler!({ socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
            { setHeader: () => undefined, json: (body: unknown) => { result.body = body; } } as unknown as Response);
        expect(result.body.drainEvidence.persistenceCoverage).to.equal('unavailable');
        expect(result.body.drainEvidence.pendingConversationSave).to.equal(true);
        expect(result.body.retirementAuthorized).to.equal(false);
    });

    it('tracks a delayed queued write until settlement and exposes recovered state', async () => {
        const store = Object.create(QaapAgentConversationStore.prototype) as QaapAgentConversationStore;
        Object.assign(store, {
            persistChainPendingCount: 0,
            conversations: { pendingWrites: () => ({ upserts: [], deletes: [] }), values: () => [] },
            persistTimer: undefined,
            conversationRowsReady: true,
            conversationStorageFailure: undefined,
            conversationWriteFailed: false,
        });
        let resolveWrite!: () => void;
        store.persistChain = new Promise<void>(resolve => { resolveWrite = resolve; });
        const waiting = store.getDeployDrainPersistenceState();
        expect(waiting.queuedWrites).to.equal(1);
        expect(waiting.pending).to.equal(true);
        resolveWrite();
        await store.persistChain;
        await Promise.resolve();
        expect(store.getDeployDrainPersistenceState().pending).to.equal(false);

        store.persistChain = Promise.reject(new Error('disk full')).catch(() => undefined);
        store.conversationWriteFailed = true;
        await store.persistChain;
        await Promise.resolve();
        const failed = store.getDeployDrainPersistenceState();
        expect(failed.queuedWrites).to.equal(0);
        expect(failed.writeFailed).to.equal(true);
        expect(failed.pending).to.equal(true);
        store.conversationWriteFailed = false;
        expect(store.getDeployDrainPersistenceState().pending).to.equal(false);
    });

    it('fences the isolated runner before a later sample, verifies generation and operation, and rolls back idempotently', () => {
        process.env.QAAP_BG_ENABLE_DRAIN_STATUS = '1';
        process.env.QAAP_BG_ENABLE_ADMISSION_FENCE = '1';
        process.env.QAAP_BG_GENERATION = 'candidate-123';
        process.env.QAAP_BG_ADMISSION_TOKEN = 'rehearsal-secret-token';
        process.env.QAAP_BUILD_SHA = 'abcdef123';
        let draining = false;
        let admissionClosed = false;
        let calls = 0;
        const tasks = new Map<string, { state: string }>([['turn', { state: 'running' }]]);
        let persistence = { ...emptyPersistenceState(), streamingConversations: 1, pending: true };
        const endpoint = new QaapBlueGreenDrainStatusEndpoint();
        Object.assign(endpoint, {
            taskRunner: { tasks, isDrainingForDeploy: () => draining, setDrainingForDeploy: (value: boolean) => {
                if (draining !== value) {
                    draining = value;
                    calls++;
                }
            }, isAdmissionClosedForDeploy: () => admissionClosed,
            setAdmissionClosedForDeploy: (value: boolean) => { admissionClosed = value; } },
            conversationStore: { resumePendingMessagesAfterDeployRollback: () => undefined,
                getDeployDrainPersistenceState: () => persistence },
            connections: { getTrackedConnectionCount: () => 0 },
            activity: { snapshot: () => ({ observedActiveTurns: 0, turnScope: 'local', turnSourceCoverage: 'observed', activeConnections: 0, activeRequests: 0 }) },
        });
        const handlers = new Map<string, (req: Request, res: Response) => void>();
        endpoint.configure({
            use: () => undefined,
            get: (route: string, handler: (req: Request, res: Response) => void) => handlers.set(route, handler),
            post: (route: string, ...args: unknown[]) => handlers.set(route, args[args.length - 1] as (req: Request, res: Response) => void),
        } as unknown as Application);
        expect(process.env.QAAP_BG_ADMISSION_TOKEN).to.equal(undefined);
        const send = (body: object, token = 'rehearsal-secret-token'): { status: number; body?: any } => {
            const result: { status: number; body?: any } = { status: 200 };
            const res = { status: (status: number) => { result.status = status; return res; }, end: () => res,
                setHeader: () => undefined, json: (value: unknown) => { result.body = value; return res; } };
            handlers.get('/qaap/internal/deploy/admission-fence')!({
                socket: { remoteAddress: '127.0.0.1' }, headers: token ? { 'x-qaap-admission-token': token } : {}, body,
            } as unknown as Request, res as unknown as Response);
            return result;
        };
        const operationId = '12345678-1234-1234-1234-123456789abc';
        expect(send({ build: 'abcdef123', generation: 'candidate-123', operationId, fenced: true }, '').status).to.equal(404);
        expect(admissionClosed).to.equal(false);
        expect(send({ build: 'wrong', generation: 'candidate-123', operationId, fenced: true }).status).to.equal(409);
        expect(draining).to.equal(false);
        expect(send({ build: 'abcdef123', generation: 'candidate-123', operationId, fenced: true }).body.fenced).to.equal(true);
        // This is the first point at which the caller may take its activity sample.
        expect(draining).to.equal(true);
        tasks.set('turn', { state: 'completed' });
        persistence = { ...persistence, streamingConversations: 0, queuedWrites: 1, unsavedRows: 1, pending: true };
        const statusResult: { body?: any } = {};
        handlers.get('/qaap/internal/deploy/drain-status')!({ socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
            { setHeader: () => undefined, json: (body: unknown) => { statusResult.body = body; } } as unknown as Response);
        expect(statusResult.body.drainEvidence.pendingConversationSave).to.equal(true);
        expect(statusResult.body.drainEvidence.streamingConversationsBeforeFlush).to.equal(0);
        expect(statusResult.body.drainEvidence.persistenceAtFence.streamingConversations).to.equal(1);
        persistence = { ...persistence, queuedWrites: 0, unsavedRows: 0, writeFailed: true };
        const failedResult: { body?: any } = {};
        handlers.get('/qaap/internal/deploy/drain-status')!({ socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
            { setHeader: () => undefined, json: (body: unknown) => { failedResult.body = body; } } as unknown as Response);
        expect(failedResult.body.drainEvidence.persistence.writeFailed).to.equal(true);
        expect(failedResult.body.retirementAuthorized).to.equal(false);
        persistence = { ...emptyPersistenceState() };
        expect(send({ build: 'abcdef123', generation: 'candidate-123', operationId, fenced: true }).status).to.equal(200);
        expect(calls).to.equal(1);
        expect(send({ build: 'abcdef123', generation: 'candidate-123', operationId: '87654321-4321-4321-4321-cba987654321', fenced: true }).status).to.equal(409);
        expect(send({ build: 'abcdef123', generation: 'candidate-123', operationId, fenced: false }).body.fenced).to.equal(false);
        expect(admissionClosed).to.equal(false);
        expect(calls).to.equal(2);
        expect(send({ build: 'abcdef123', generation: 'candidate-123', operationId, fenced: false }).status).to.equal(200);
        expect(calls).to.equal(2);
        expect(send({ build: 'abcdef123', generation: 'candidate-123', operationId, fenced: true }).body.fenced).to.equal(true);
    });

    it('refuses fence requests arriving through a proxy even if the proxy peer is loopback', () => {
        process.env.QAAP_BG_ENABLE_DRAIN_STATUS = '1';
        process.env.QAAP_BG_ENABLE_ADMISSION_FENCE = '1';
        process.env.QAAP_BG_GENERATION = 'candidate-123';
        process.env.QAAP_BG_ADMISSION_TOKEN = 'rehearsal-secret-token';
        process.env.QAAP_BUILD_SHA = 'abcdef123';
        const endpoint = new QaapBlueGreenDrainStatusEndpoint();
        let draining = false;
        Object.assign(endpoint, {
            taskRunner: { isDrainingForDeploy: () => draining, setDrainingForDeploy: (value: boolean) => { draining = value; },
                isAdmissionClosedForDeploy: () => draining, setAdmissionClosedForDeploy: (value: boolean) => { draining = value; } },
            conversationStore: { resumePendingMessagesAfterDeployRollback: () => undefined },
            connections: { getTrackedConnectionCount: () => 0 },
            activity: { snapshot: () => ({ observedActiveTurns: 0, turnScope: 'local', turnSourceCoverage: 'observed', activeConnections: 0, activeRequests: 0 }) },
        });
        const handlers = new Map<string, (req: Request, res: Response) => void>();
        endpoint.configure({ use: () => undefined, get: (route: string, handler: (req: Request, res: Response) => void) => handlers.set(route, handler),
            post: (route: string, ...args: unknown[]) => handlers.set(route, args[args.length - 1] as (req: Request, res: Response) => void),
        } as unknown as Application);
        const result: { status: number } = { status: 200 };
        const res = { status: (status: number) => { result.status = status; return res; }, end: () => res, json: () => res, setHeader: () => undefined };
        handlers.get('/qaap/internal/deploy/admission-fence')!({
            socket: { remoteAddress: '127.0.0.1' }, headers: {
                'x-forwarded-for': '198.51.100.10', 'x-qaap-admission-token': 'rehearsal-secret-token',
            },
            body: { build: 'abcdef123', generation: 'candidate-123', operationId: '12345678-1234-1234-1234-123456789abc', fenced: true },
        } as unknown as Request, res as unknown as Response);
        expect(result.status).to.equal(404);
        expect(draining).to.equal(false);
    });
});
