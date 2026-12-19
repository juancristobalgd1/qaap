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
            extraEnv: { MODE: 'dev' },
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
            extraEnv: { MODE: 'dev' },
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
