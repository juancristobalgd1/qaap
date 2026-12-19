// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import type { QaapDevPreviewRecord } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-port-registry';
import {
    QAAP_PREVIEW_RESTORE_MAX_PREVIEWS,
    QAAP_PREVIEW_RESTORE_WINDOW_MS,
    QaapPreviewRestoreService,
    resolveQaapPreviewRestoreEnabled,
    resolveQaapPreviewRestoreLaunch,
    selectQaapPreviewRestoreCandidates,
} from './qaap-preview-restore-service';
import { QaapPreviewRestoreEntry, QaapPreviewRestoreStore } from './qaap-preview-restore-store';
import { QaapPreviewSupervisor } from './qaap-preview-supervisor';

const NOW = 10_000_000_000;

function processRecord(previewId: string, overrides: Partial<QaapDevPreviewRecord> = {}): QaapDevPreviewRecord {
    return {
        previewId,
        userId: 'alice-id',
        workspaceId: 'ws',
        projectId: 'proj',
        conversationId: 'default',
        processId: `proc-${previewId}`,
        ownerLogin: 'alice',
        root: `/work/${previewId}`,
        port: 4100,
        claimedAt: NOW - 60_000,
        touchedAt: NOW - 60_000,
        accessToken: 'token',
        osProcessId: 99999,
        ...overrides,
    } as QaapDevPreviewRecord;
}

const deadOnly = (): 'dead' => 'dead';

describe('resolveQaapPreviewRestoreEnabled', () => {
    it('follows the desktop runtime when the flag is unset', () => {
        expect(resolveQaapPreviewRestoreEnabled({} as NodeJS.ProcessEnv, true)).to.equal(true);
        expect(resolveQaapPreviewRestoreEnabled({} as NodeJS.ProcessEnv, false)).to.equal(false);
    });

    it('QAAP_PREVIEW_RESTORE=1 forces it on, =0 forces it off', () => {
        expect(resolveQaapPreviewRestoreEnabled({ QAAP_PREVIEW_RESTORE: '1' } as NodeJS.ProcessEnv, false)).to.equal(true);
        expect(resolveQaapPreviewRestoreEnabled({ QAAP_PREVIEW_RESTORE: '0' } as NodeJS.ProcessEnv, true)).to.equal(false);
    });

    it('vetoes restore for a tenant backend and for hosted cloud mode, whatever the flag or desktop runtime says', () => {
        expect(resolveQaapPreviewRestoreEnabled({ QAAP_TENANT_BACKEND_MODE: '1', QAAP_PREVIEW_RESTORE: '1' } as NodeJS.ProcessEnv, true)).to.equal(false);
        expect(resolveQaapPreviewRestoreEnabled({ QAAP_TENANT_BACKEND_MODE: '1' } as NodeJS.ProcessEnv, true)).to.equal(false);
        expect(resolveQaapPreviewRestoreEnabled({ QAAP_CLOUD_MODE: 'hosted', QAAP_PREVIEW_RESTORE: '1' } as NodeJS.ProcessEnv, false)).to.equal(false);
        expect(resolveQaapPreviewRestoreEnabled({ QAAP_CLOUD_MODE: 'Hosted' } as NodeJS.ProcessEnv, true)).to.equal(false);
    });

    it('keeps the veto narrow: other tenant or cloud values do not disable restore', () => {
        expect(resolveQaapPreviewRestoreEnabled({ QAAP_TENANT_BACKEND_MODE: '0', QAAP_CLOUD_MODE: 'docker' } as NodeJS.ProcessEnv, true)).to.equal(true);
    });
});

describe('selectQaapPreviewRestoreCandidates', () => {
    const options = { idePort: 3000, now: NOW, livenessOf: deadOnly };

    it('keeps process-scoped records whose process is not alive, newest first', () => {
        const older = processRecord('older', { touchedAt: NOW - 3_000_000 });
        const newer = processRecord('newer', { touchedAt: NOW - 1_000 });
        const unknownPid = processRecord('unknown', { osProcessId: undefined, touchedAt: NOW - 2_000 });

        const selected = selectQaapPreviewRestoreCandidates([older, newer, unknownPid], {
            ...options,
            livenessOf: record => record.previewId === 'unknown' ? 'unknown' : 'dead',
        });

        expect(selected.map(record => record.previewId)).to.deep.equal(['newer', 'unknown', 'older']);
    });

    it('excludes live pids, the IDE port, adopted listeners, legacy rows and records outside the 24 h window', () => {
        const live = processRecord('live');
        const ide = processRecord('ide', { port: 3000 });
        const adopted = processRecord('adopted', { adopted: true });
        const legacy = { ...processRecord('legacy'), userId: undefined, processId: undefined } as unknown as QaapDevPreviewRecord;
        const stale = processRecord('stale', { touchedAt: NOW - QAAP_PREVIEW_RESTORE_WINDOW_MS - 1 });
        const kept = processRecord('kept');

        const selected = selectQaapPreviewRestoreCandidates([live, ide, adopted, legacy, stale, kept], {
            ...options,
            livenessOf: record => record.previewId === 'live' ? 'alive' : 'dead',
        });

        expect(selected.map(record => record.previewId)).to.deep.equal(['kept']);
    });

    it('excludes headless visual captures (visual-<conversation>) and keeps other processes', () => {
        const capture = processRecord('capture', { processId: 'visual-conv-1' });
        const visualizer = processRecord('visualizer', { processId: 'visualizer-1' });

        const selected = selectQaapPreviewRestoreCandidates([capture, visualizer], options);

        expect(selected.map(record => record.previewId)).to.deep.equal(['visualizer']);
    });

    it('caps the selection at the maximum, keeping the newest', () => {
        const records = Array.from({ length: QAAP_PREVIEW_RESTORE_MAX_PREVIEWS + 2 }, (_value, index) =>
            processRecord(`p${index}`, { port: 4100 + index, touchedAt: NOW - index * 1000 }));

        const selected = selectQaapPreviewRestoreCandidates(records, options);

        expect(selected.map(record => record.previewId)).to.deep.equal(['p0', 'p1', 'p2', 'p3']);
    });
});

describe('resolveQaapPreviewRestoreLaunch', () => {
    let dir: string;
    const record = { previewId: 'p1', ownerLogin: 'alice', root: '', port: 4123 };
    const isDir = (candidate: string): boolean => fs.existsSync(candidate) && fs.statSync(candidate).isDirectory();

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-restore-launch-'));
        record.root = dir;
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function stored(overrides: Partial<QaapPreviewRestoreEntry> = {}): QaapPreviewRestoreEntry {
        return {
            previewId: 'p1',
            ownerLogin: 'alice',
            root: dir,
            port: 4123,
            cwd: dir,
            command: 'python3',
            args: ['-m', 'http.server', '{{PORT}}'],
            savedAt: NOW,
            ...overrides,
        };
    }

    it('restarts the stored argv on the record port, substituting {{PORT}}', () => {
        const launch = resolveQaapPreviewRestoreLaunch(record, stored(), () => undefined, isDir);

        expect(launch).to.deep.equal({
            ok: true,
            cwd: dir,
            command: 'python3',
            args: ['-m', 'http.server', '4123'],
        });
    });

    it('uses the stored plan even when its root spelling differs from the canonical registry root', () => {
        const launch = resolveQaapPreviewRestoreLaunch(record, stored({ root: '/var/elsewhere' }), () => undefined, isDir);

        expect(launch.ok).to.equal(true);
    });

    it('refuses a stored plan that belongs to another preview or owner, and one whose directory is gone', () => {
        expect(resolveQaapPreviewRestoreLaunch(record, stored({ previewId: 'other' }), () => undefined, isDir).ok).to.equal(false);
        expect(resolveQaapPreviewRestoreLaunch(record, stored({ ownerLogin: 'mallory' }), () => undefined, isDir).ok).to.equal(false);
        expect(resolveQaapPreviewRestoreLaunch(record, stored({ cwd: path.join(dir, 'missing') }), () => undefined, isDir).ok).to.equal(false);
    });

    it('materializes a detected launch plan on the record port', () => {
        const launch = resolveQaapPreviewRestoreLaunch(record, undefined, () => ({
            root: dir,
            kind: 'script',
            expectedPort: 4123,
            launch: { version: 1, runtime: 'python', command: 'uvicorn', args: ['app:main', '--port', '{{PORT}}'] } as never,
        }), isDir);

        expect(launch).to.deep.include({ ok: true, cwd: dir, command: 'uvicorn', args: ['app:main', '--port', '4123'] });
    });

    it('falls back to the package dev script when the detected target has no launch plan', () => {
        const scriptCommand = sinon.stub().returns({ command: 'npm', args: ['run', 'dev'] });
        const launch = resolveQaapPreviewRestoreLaunch(record, undefined, () => ({ root: dir, kind: 'script', expectedPort: 4123 }), isDir, scriptCommand);

        expect(launch).to.deep.include({ ok: true, cwd: dir, command: 'npm', args: ['run', 'dev'] });
        expect(scriptCommand.calledWith(dir)).to.equal(true);
    });

    it('skips static sites, undetected roots and packages without a script', () => {
        expect(resolveQaapPreviewRestoreLaunch(record, undefined, () => ({ root: dir, kind: 'static', expectedPort: 0 }), isDir).ok).to.equal(false);
        expect(resolveQaapPreviewRestoreLaunch(record, undefined, () => undefined, isDir).ok).to.equal(false);
        expect(resolveQaapPreviewRestoreLaunch(record, undefined, () => ({ root: dir, kind: 'script', expectedPort: 4123 }), isDir, () => undefined).ok).to.equal(false);
    });
});

describe('QaapPreviewSupervisor restore store hooks', () => {
    afterEach(() => {
        sinon.restore();
    });

    class StopSupervisor extends QaapPreviewSupervisor {
        addLiveChild(previewId: string): void {
            this.records.set(previewId, {
                key: previewId,
                identity: { previewId, projectId: 'proj' },
                port: 4100,
                cwd: '/work/app',
                status: 'running',
                child: { pid: 53001, exitCode: null },
            } as never);
        }
    }

    it('an explicit stop removes the restore entry, backend shutdown keeps it', () => {
        const removed: string[] = [];
        const fakeStore = { remove: (previewId: string) => { removed.push(previewId); return true; } };
        sinon.stub(process, 'kill').returns(true);
        const supervisor = new StopSupervisor();
        Object.assign(supervisor, { restoreStore: fakeStore as unknown as QaapPreviewRestoreStore });
        supervisor.addLiveChild('p1');
        supervisor.addLiveChild('p2');

        expect(supervisor.stop('p1')).to.equal(true);
        supervisor.onStop();

        expect(removed).to.deep.equal(['p1']);
    });
});

describe('QaapPreviewRestoreService.restoreAll', () => {
    const STORED_SAVED_AT = NOW - 2 * 60 * 60_000;
    let dir: string;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-restore-service-'));
    });

    afterEach(() => {
        sinon.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /** Restore service with the socket and liveness seams replaced; the scheduled port checks are collected, not run. */
    class TestRestoreService extends QaapPreviewRestoreService {
        readonly timers: Array<() => void> = [];
        acceptsPort = false;
        protected override livenessOf(): 'dead' {
            return 'dead';
        }
        protected override isPortFree(): Promise<boolean> {
            return Promise.resolve(true);
        }
        protected override probeAccepts(): Promise<boolean> {
            return Promise.resolve(this.acceptsPort);
        }
        protected override scheduleTimer(callback: () => void): void {
            this.timers.push(callback);
        }
    }

    function storedEntry(overrides: Partial<QaapPreviewRestoreEntry> = {}): QaapPreviewRestoreEntry {
        return {
            previewId: 'p1',
            ownerLogin: 'alice',
            root: dir,
            port: 4100,
            cwd: dir,
            command: 'npm',
            args: ['run', 'dev'],
            savedAt: STORED_SAVED_AT,
            ...overrides,
        };
    }

    function harness(options: { stored?: QaapPreviewRestoreEntry; attach?: boolean; noPid?: boolean; record?: Partial<QaapDevPreviewRecord> } = {}): {
        service: TestRestoreService;
        start: sinon.SinonStub;
        stop: sinon.SinonStub;
        describe: sinon.SinonStub;
        attachProcess: sinon.SinonStub;
        touchPreview: sinon.SinonSpy;
    } {
        const record = processRecord('p1', { root: dir, port: 4100, touchedAt: NOW - 60_000, ...options.record });
        const attachProcess = sinon.stub().returns(options.attach ?? true);
        const touchPreview = sinon.spy();
        const start = sinon.stub().resolves('starting');
        const describeStub = sinon.stub();
        describeStub.onFirstCall().returns({ processId: options.noPid ? undefined : 4242, status: 'starting' });
        describeStub.returns({ processId: options.noPid ? undefined : 4242, status: 'running' });
        const stop = sinon.stub().returns(true);
        const store = { load: () => (options.stored ? [options.stored] : []), prune: () => 0 };
        const service = new TestRestoreService();
        Object.assign(service, {
            registry: { records: () => [record], attachProcess, touchPreview },
            supervisor: { start, describe: describeStub, stop },
            store,
        });
        return { service, start, stop, describe: describeStub, attachProcess, touchPreview };
    }

    const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

    it('restarts with the stored save time, never renews the record, and checks the port later', async () => {
        const { service, start, touchPreview, attachProcess } = harness({ stored: storedEntry() });

        await service.restoreAll(NOW);

        expect(start.calledOnce).to.equal(true);
        expect(start.firstCall.args[4]).to.deep.include({ autoRestart: 'never', detached: true, restoredSavedAt: STORED_SAVED_AT });
        expect(start.firstCall.args[4]).to.not.have.property('extraEnv');
        expect(attachProcess.calledWith('p1', 'alice', 4242)).to.equal(true);
        expect(touchPreview.called).to.equal(false);
        expect(service.timers.length).to.equal(1);
    });

    it('measures the window from the stored save time, not the renewed record touch: an expired plan is not restored', async () => {
        // The record was renewed a minute ago by the previous restore's attach, but its plan was saved 25 h ago.
        const { service, start } = harness({ stored: storedEntry({ savedAt: NOW - 25 * 60 * 60_000 }) });

        await service.restoreAll(NOW);

        expect(start.called).to.equal(false);
    });

    it('stops a restored child that never listens on its port when the check runs', async () => {
        const { service, stop } = harness({ stored: storedEntry() });
        await service.restoreAll(NOW);

        service.timers[0]();
        await flush();

        expect(stop.calledOnceWith('p1')).to.equal(true);
    });

    it('keeps a restored child that listens on its port', async () => {
        const { service, stop } = harness({ stored: storedEntry() });
        service.acceptsPort = true;
        await service.restoreAll(NOW);

        service.timers[0]();
        await flush();

        expect(stop.called).to.equal(false);
    });

    it('leaves alone a child that exited before the port check', async () => {
        const { service, stop, describe } = harness({ stored: storedEntry() });
        await service.restoreAll(NOW);
        describe.returns({ processId: 4242, status: 'exited' });

        service.timers[0]();
        await flush();

        expect(stop.called).to.equal(false);
    });

    it('stops the child and skips the record when the registry no longer holds it', async () => {
        const { service, stop, attachProcess } = harness({ stored: storedEntry(), attach: false });

        await service.restoreAll(NOW);

        expect(attachProcess.calledOnce).to.equal(true);
        expect(stop.calledOnceWith('p1')).to.equal(true);
        expect(service.timers.length).to.equal(0);
    });

    it('stops the child when the supervisor reports no process id', async () => {
        const { service, stop, attachProcess } = harness({ stored: storedEntry(), noPid: true });

        await service.restoreAll(NOW);

        expect(stop.calledOnceWith('p1')).to.equal(true);
        expect(attachProcess.called).to.equal(false);
        expect(service.timers.length).to.equal(0);
    });

    it('falls back to the record touch time for the save time when there is no stored entry', async () => {
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'vite' } }));
        const touchedAt = NOW - 60_000;
        const { service, start } = harness({ record: { touchedAt } });

        await service.restoreAll(NOW);

        expect(start.firstCall.args[4]).to.deep.include({ restoredSavedAt: touchedAt });
    });

    it('never restores a headless visual capture', async () => {
        const { service, start } = harness({ stored: storedEntry(), record: { processId: 'visual-conv-1' } });

        await service.restoreAll(NOW);

        expect(start.called).to.equal(false);
    });
});
