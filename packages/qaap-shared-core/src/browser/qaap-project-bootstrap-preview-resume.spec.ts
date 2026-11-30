// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import URI from '@theia/core/lib/common/uri';
import type { QaapProjectBootstrapServiceContext } from './qaap-project-bootstrap-service-context';
import type { PersistedEntry } from './qaap-project-bootstrap-service';
import type { QaapBootstrapPhase } from './qaap-project-bootstrap-types';

const APP_NAME = 'resume-app';
const PLAN = { command: 'npm run dev', cwd: URI.fromFilePath('/ws/resume-app'), expectedPort: 5173, kind: 'node-vite' as const };
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/** Each test gets its own root: the once-per-load guard is module-level and must not leak between tests. */
let rootCounter = 0;
function freshRoot(): URI {
    rootCounter++;
    return URI.fromFilePath(`/workspace/resume-${rootCounter}`);
}

class MemoryStorage {
    private readonly items = new Map<string, string>();
    getItem(key: string): string | null {
        return this.items.get(key) ?? null;
    }
    setItem(key: string, value: string): void {
        this.items.set(key, String(value));
    }
    removeItem(key: string): void {
        this.items.delete(key);
    }
    clear(): void {
        this.items.clear();
    }
}

interface Harness {
    readonly ctx: QaapProjectBootstrapServiceContext;
    /** Roots for which `startDevServer` ran. */
    readonly starts: string[];
    /** Phases set through the stubbed `setPhase`. */
    readonly phases: string[];
}

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe('QaapProjectBootstrapService preview resume after a restart', () => {
    let disableJSDOM: (() => void) | undefined;
    let streaming: typeof import('./qaap-project-bootstrap-service-streaming');
    let pills: typeof import('./qaap-project-bootstrap-service-tool-pills');
    let timeline: typeof import('./qaap-project-bootstrap-service-timeline');
    let dismissal: typeof import('./qaap-preview-user-dismissal');
    let storageKey: string;
    let storage: MemoryStorage;
    let originalStorage: PropertyDescriptor | undefined;

    before(() => {
        disableJSDOM = enableJSDOM();
        const frameModule = require.resolve('@theia/qaap-adapters/lib/browser/qaap-mini-browser-preview-frame');
        require.cache[frameModule] = {
            id: frameModule,
            filename: frameModule,
            loaded: true,
            exports: { syncQaapMiniBrowserPreviewSuspension: () => undefined },
        } as NodeJS.Module;
        streaming = require('./qaap-project-bootstrap-service-streaming');
        pills = require('./qaap-project-bootstrap-service-tool-pills');
        timeline = require('./qaap-project-bootstrap-service-timeline');
        dismissal = require('./qaap-preview-user-dismissal');
        storageKey = require('./qaap-project-bootstrap-service').STORAGE_KEY;
    });

    beforeEach(() => {
        storage = new MemoryStorage();
        originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: storage });
    });

    afterEach(() => {
        if (originalStorage) {
            Object.defineProperty(globalThis, 'localStorage', originalStorage);
        } else {
            delete (globalThis as { localStorage?: unknown }).localStorage;
        }
    });

    after(() => disableJSDOM?.());

    function asCtx(ctx: Record<string, unknown>): QaapProjectBootstrapServiceContext {
        return ctx as unknown as QaapProjectBootstrapServiceContext;
    }

    /** A bootstrap session whose detection reads `nodeModulesPresent` and whose dev start is counted. */
    function harness(root: URI, nodeModulesPresent: boolean): Harness {
        const starts: string[] = [];
        const phases: string[] = [];
        const state: Record<string, unknown> = {
            _phase: 'idle',
            _lastPort: undefined,
            devRunGeneration: 1,
            installGeneration: 1,
            refreshGeneration: 0,
            detector: {
                detect: async () => ({ rootUri: root, name: APP_NAME, nodeModulesPresent, apps: [], packageManager: 'npm' }),
            },
            getMissingDescriptorHint: async () => undefined,
            resetBootstrapSessionForWorkspace: () => undefined,
            clearForwardedPorts: () => undefined,
            readAllPersisted: () => pills.readAllPersistedExtracted(asCtx(state)),
            readPersisted: (key: string) => pills.readAllPersistedExtracted(asCtx(state))[key],
            persistPhase: (phase: QaapBootstrapPhase) => pills.persistPhaseExtracted(asCtx(state), phase),
            scheduleDevPreviewWarmup: () => undefined,
            resolveDevPlan: () => PLAN,
            collectProbePorts: () => [5173],
            tryAttachToExistingServer: async () => false,
            startDevServer: async () => {
                starts.push(root.toString());
            },
            setPhase: (phase: string) => {
                phases.push(phase);
                state._phase = phase;
            },
            startDevPreviewHealthMonitor: () => undefined,
            cancelDevPreviewHealthMonitor: () => undefined,
            stateEmitter: { fire: () => undefined },
            buildStateChange: () => ({}),
            syncHubSession: () => undefined,
        };
        return { ctx: asCtx(state), starts, phases };
    }

    function setDescriptor(h: Harness, root: URI, nodeModulesPresent: boolean): void {
        (h.ctx as unknown as { _descriptor: unknown })._descriptor = {
            rootUri: root, name: APP_NAME, nodeModulesPresent, apps: [], packageManager: 'npm',
        };
    }

    function seedEntry(root: URI, entry: Partial<PersistedEntry>): void {
        const record: Record<string, PersistedEntry> = {
            [root.toString()]: { root: root.toString(), phase: 'running', name: APP_NAME, lastPort: 5173, ...entry },
        };
        storage.setItem(storageKey, JSON.stringify(record));
    }

    function readEntry(root: URI): PersistedEntry | undefined {
        const raw = storage.getItem(storageKey);
        return raw ? (JSON.parse(raw) as Record<string, PersistedEntry>)[root.toString()] : undefined;
    }

    it('restarts a preview that was running before the restart, once', async () => {
        const root = freshRoot();
        seedEntry(root, { resumeOnRestore: true, runningSince: Date.now() });
        const h = harness(root, true);

        await streaming.refreshFromRootExtracted(h.ctx, root);
        await flush();

        expect(h.starts).to.deep.equal([root.toString()]);
        expect(h.phases).to.deep.equal(['ready-to-run']);
    });

    it('does not restart the same root again on a second restore in the same page load', async () => {
        const root = freshRoot();
        seedEntry(root, { resumeOnRestore: true, runningSince: Date.now() });

        const first = harness(root, true);
        await streaming.refreshFromRootExtracted(first.ctx, root);
        await flush();
        const second = harness(root, true);
        await streaming.refreshFromRootExtracted(second.ctx, root);
        await flush();

        expect(first.starts).to.have.length(1);
        expect(second.starts).to.deep.equal([]);
    });

    it('does not restart a preview the user dismissed', async () => {
        const root = freshRoot();
        seedEntry(root, { resumeOnRestore: true, runningSince: Date.now() });
        dismissal.markQaapPreviewDismissedByUser(timeline.bootstrapPreviewDismissalDirectory({ _descriptor: { rootUri: root } } as never));
        const h = harness(root, true);

        await streaming.refreshFromRootExtracted(h.ctx, root);
        await flush();

        expect(h.starts).to.deep.equal([]);
    });

    it('does not restart a preview the user stopped (skip clears the flag)', async () => {
        const root = freshRoot();
        const running = harness(root, true);
        setDescriptor(running, root, true);
        running.ctx.persistPhase('running');
        streaming.skipExtracted(running.ctx);
        expect(readEntry(root)?.resumeOnRestore).to.equal(undefined);

        const h = harness(root, true);
        await streaming.refreshFromRootExtracted(h.ctx, root);
        await flush();

        expect(h.starts).to.deep.equal([]);
    });

    it('never installs or restarts without node_modules; the restore stays in detected', async () => {
        const root = freshRoot();
        seedEntry(root, { resumeOnRestore: true, runningSince: Date.now() });
        const h = harness(root, false);

        await streaming.refreshFromRootExtracted(h.ctx, root);
        await flush();

        expect(h.starts).to.deep.equal([]);
        expect(h.phases).to.deep.equal(['detected']);
    });

    it('does not restart a preview whose running state is older than 24 hours', async () => {
        const root = freshRoot();
        seedEntry(root, { resumeOnRestore: true, runningSince: Date.now() - 25 * HOUR_MS });
        const h = harness(root, true);

        await streaming.refreshFromRootExtracted(h.ctx, root);
        await flush();

        expect(h.starts).to.deep.equal([]);
    });

    it('keeps the resume flag across the normal running to ready-to-run transition', () => {
        const root = freshRoot();
        const h = harness(root, true);
        setDescriptor(h, root, true);

        const before = Date.now();
        h.ctx.persistPhase('running');
        const running = readEntry(root);
        expect(running?.resumeOnRestore).to.equal(true);
        expect(running?.runningSince).to.be.at.least(before);

        h.ctx.persistPhase('ready-to-run');
        const after = readEntry(root);
        expect(after?.phase).to.equal('ready-to-run');
        expect(after?.resumeOnRestore).to.equal(true);
        expect(after?.runningSince).to.equal(running?.runningSince);
    });

    it('clears the resume flag when the app itself fails', () => {
        const root = freshRoot();
        const h = harness(root, true);
        setDescriptor(h, root, true);
        h.ctx.persistPhase('running');
        expect(readEntry(root)?.resumeOnRestore).to.equal(true);

        pills.setPhaseExtracted(h.ctx, 'run-failed');

        expect(readEntry(root)?.resumeOnRestore).to.equal(undefined);
        expect(readEntry(root)?.runningSince).to.equal(undefined);
    });

    it('restarts a preview whose running state began only a minute earlier (well inside the 24 h cap)', async () => {
        const root = freshRoot();
        seedEntry(root, { resumeOnRestore: true, runningSince: Date.now() - MINUTE_MS });
        const h = harness(root, true);

        await streaming.refreshFromRootExtracted(h.ctx, root);
        await flush();

        expect(h.starts).to.have.length(1);
    });
});
