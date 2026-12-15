// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawn, type ChildProcess } from 'child_process';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { QaapPreviewLogRing, stripQaapAnsi } from '../common/qaap-preview-supervisor-types';
import {
    classifyQaapPreviewHttpStatus,
    extractQaapAnnouncedPorts,
    probeQaapPreviewHttp,
    describeQaapPreviewPortListeners,
    resolveQaapPreviewPortOwnership,
    resolveQaapPreviewPortOwnershipDetail,
    type QaapPreviewPortOwnershipDeps,
    waitForQaapPreviewServer,
} from './qaap-preview-readiness';

/** A fake process table: pid → { ppid, pgid, comm }. A pid missing from it cannot be read (exited, another uid). */
function processTable(table: Record<number, { ppid: number; pgid: number; comm?: string }>, listeners: number[]): QaapPreviewPortOwnershipDeps {
    return {
        listeningPids: () => listeners,
        processGroupOf: pid => table[pid]?.pgid,
        parentOf: pid => table[pid]?.ppid,
        commandOf: pid => table[pid]?.comm,
    };
}

describe('qaap-preview-readiness', () => {
    describe('probeQaapPreviewHttp', () => {
        let server: http.Server;
        let port: number;

        before(async () => {
            server = http.createServer((req, res) => {
                res.statusCode = req.url === '/broken' ? 500 : req.url === '/moved' ? 302 : 200;
                if (req.url === '/moved') {
                    res.setHeader('location', '/elsewhere');
                }
                res.end(`host=${req.headers.host}`);
            });
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            port = (server.address() as AddressInfo).port;
        });

        after(async () => {
            await new Promise(resolve => server.close(resolve));
        });

        it('reports the status code of a GET without following redirects', async () => {
            expect(await probeQaapPreviewHttp({ host: '127.0.0.1', port })).to.deep.equal({ kind: 'answered', status: 200 });
            expect(await probeQaapPreviewHttp({ host: '127.0.0.1', port, path: '/broken' })).to.deep.equal({ kind: 'answered', status: 500 });
            expect(await probeQaapPreviewHttp({ host: '127.0.0.1', port, path: '/moved' })).to.deep.equal({ kind: 'answered', status: 302 });
        });

        it('reports a refused connection', async () => {
            const closed = http.createServer();
            await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
            const freePort = (closed.address() as AddressInfo).port;
            await new Promise(resolve => closed.close(resolve));
            expect((await probeQaapPreviewHttp({ host: '127.0.0.1', port: freePort })).kind).to.equal('refused');
        });
    });

    it('classifies statuses for the agent verdict', () => {
        expect(classifyQaapPreviewHttpStatus(200)).to.equal('ready');
        expect(classifyQaapPreviewHttpStatus(304)).to.equal('ready');
        expect(classifyQaapPreviewHttpStatus(404)).to.equal('ready-4xx');
        expect(classifyQaapPreviewHttpStatus(503)).to.equal('server-error');
    });

    describe('resolveQaapPreviewPortOwnership', () => {
        const init = { 1: { ppid: 0, pgid: 1, comm: 'launchd' } };

        it('owns a listener that is the child or in the child\'s process group', () => {
            expect(resolveQaapPreviewPortOwnership(3000, 100, processTable({ ...init, 100: { ppid: 50, pgid: 100 } }, [100]))).to.equal('owned');
            expect(resolveQaapPreviewPortOwnership(3000, 100, processTable({ ...init, 105: { ppid: 100, pgid: 100 } }, [105]))).to.equal('owned');
        });

        it('owns a descendant that a package manager or shell put in its own process group (parent chain reaches the child)', () => {
            // child 100 (pnpm, leader of group 100) → 200 (sh, new group 200) → 300 (node vite, group 200)
            const table = {
                ...init,
                50: { ppid: 1, pgid: 50, comm: 'Qaap' },
                100: { ppid: 50, pgid: 100, comm: 'pnpm' },
                200: { ppid: 100, pgid: 200, comm: 'sh' },
                300: { ppid: 200, pgid: 200, comm: 'node' },
            };
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable(table, [300]))).to.equal('owned');
            // Ancestor's group is the child: a middle process re-parented to init but still in the child's group.
            const reparented = { ...init, 100: { ppid: 50, pgid: 100 }, 400: { ppid: 1, pgid: 100 }, 401: { ppid: 400, pgid: 401 } };
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable(reparented, [401]))).to.equal('owned');
        });

        it('owns the port when any listener is in the tree (IPv4 and IPv6 sockets of different processes)', () => {
            const table = { ...init, 7: { ppid: 1, pgid: 7, comm: 'other' }, 300: { ppid: 100, pgid: 300 } };
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable(table, [7, 300]))).to.equal('owned');
        });

        it('is foreign only when the parent chain of every listener reaches init without meeting the child', () => {
            const table = { ...init, 60: { ppid: 1, pgid: 60, comm: 'zsh' }, 77: { ppid: 60, pgid: 77, comm: 'node' } };
            const detail = resolveQaapPreviewPortOwnershipDetail(3001, 100, {}, processTable(table, [77]));
            expect(detail).to.deep.equal({ ownership: 'foreign', foreignListeners: [{ pid: 77, command: 'node' }] });
            expect(describeQaapPreviewPortListeners(detail.foreignListeners)).to.equal('pid 77 (node)');
            expect(describeQaapPreviewPortListeners([{ pid: 1 }, { pid: 2, command: 'a' }, { pid: 3 }, { pid: 4 }])).to.equal('pid 1, pid 2 (a), pid 3');
        });

        it('is unknown when any link of the chain cannot be read, loops, or is too deep', () => {
            // 300's parent 200 cannot be read (exited, another uid): no positive evidence.
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable({ ...init, 300: { ppid: 200, pgid: 300 } }, [300]))).to.equal('unknown');
            // Listener itself unreadable (the old resolver called this foreign).
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable(init, [300]))).to.equal('unknown');
            const cycle = { 10: { ppid: 11, pgid: 10 }, 11: { ppid: 10, pgid: 11 } };
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable(cycle, [10]))).to.equal('unknown');
            const deep: Record<number, { ppid: number; pgid: number }> = {};
            for (let pid = 1000; pid < 1100; pid++) {
                deep[pid] = { ppid: pid + 1, pgid: pid };
            }
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable(deep, [1000]))).to.equal('unknown');
            const throwing: QaapPreviewPortOwnershipDeps = { ...processTable(init, [5]), parentOf: () => { throw new Error('ps failed'); } };
            expect(resolveQaapPreviewPortOwnership(3001, 100, throwing)).to.equal('unknown');
        });

        it('never calls the port foreign when the child announced it (strictPort cannot announce a port someone else holds)', () => {
            const table = { ...init, 77: { ppid: 1, pgid: 77, comm: 'node' } };
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable(table, [77]), { announcedByChild: true })).to.equal('unknown');
            expect(resolveQaapPreviewPortOwnership(3001, 100, processTable(table, [77]), { announcedByChild: false })).to.equal('foreign');
        });

        it('is unknown without a child pid, without listeners, or when listeners cannot be listed', () => {
            expect(resolveQaapPreviewPortOwnership(3000, 100, processTable(init, []))).to.equal('unknown');
            expect(resolveQaapPreviewPortOwnership(3000, undefined, processTable(init, [7]))).to.equal('unknown');
            expect(resolveQaapPreviewPortOwnership(3000, 100, { ...processTable(init, []), listeningPids: () => { throw new Error('no lsof'); } })).to.equal('unknown');
        });
    });

    describe('resolveQaapPreviewPortOwnership on the real process table', () => {
        const spawned: ChildProcess[] = [];
        afterEach(() => {
            for (const child of spawned.splice(0)) {
                try {
                    process.kill(-child.pid!, 'SIGKILL');
                } catch {
                    child.kill('SIGKILL');
                }
            }
        });

        /** A detached parent (own group) whose child starts its own process group and listens, like pnpm → sh → vite can. */
        function spawnSplitGroupTree(): Promise<{ parent: ChildProcess; port: number; listenerPid: number }> {
            const listener = "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>console.log(process.pid+' '+s.address().port));"
                + 'setTimeout(()=>{},60000);';
            const parentScript = `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(listener)}],`
                + "{detached:true,stdio:['ignore','inherit','ignore']});setTimeout(()=>{},60000);process.on('SIGTERM',()=>{c.kill('SIGKILL');process.exit(0)});";
            const parent = spawn(process.execPath, ['-e', parentScript], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
            spawned.push(parent);
            return new Promise((resolve, reject) => {
                parent.once('error', reject);
                parent.stdout!.once('data', (data: Buffer) => {
                    const [pid, port] = data.toString().trim().split(' ').map(Number);
                    spawned.push({ pid, kill: () => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } } as unknown as ChildProcess);
                    resolve({ parent, port, listenerPid: pid });
                });
            });
        }

        it('owns a listener in its own process group under the supervised child; foreign for another tree', async function (): Promise<void> {
            if (process.platform === 'win32') {
                this.skip();
            }
            this.timeout(10_000);
            const { parent, port } = await spawnSplitGroupTree();
            expect(resolveQaapPreviewPortOwnership(port, parent.pid)).to.equal('owned');
            // A sibling tree (its own detached process, unrelated to the listener) does not own it.
            const other = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { detached: true, stdio: 'ignore' });
            spawned.push(other);
            const detail = resolveQaapPreviewPortOwnershipDetail(port, other.pid);
            expect(detail.ownership).to.equal('foreign');
            expect(detail.foreignListeners[0].command).to.match(/node/i);
        });
    });

    describe('waitForQaapPreviewServer', () => {
        it('returns ready, exited or timeout', async () => {
            let clock = 0;
            const base = { timeoutMs: 1000, intervalMs: 100, now: () => clock, sleep: async (ms: number) => { clock += ms; } };
            let calls = 0;
            expect(await waitForQaapPreviewServer({ ...base, answers: async () => ++calls > 3, exited: () => false })).to.deep.equal({ ok: true });
            clock = 0;
            expect(await waitForQaapPreviewServer({ ...base, answers: async () => false, exited: () => true })).to.deep.equal({ ok: false, reason: 'exited' });
            clock = 0;
            expect(await waitForQaapPreviewServer({ ...base, answers: async () => false, exited: () => false })).to.deep.equal({ ok: false, reason: 'timeout' });
        });
    });

    it('extracts ports a dev server announced, newest first', () => {
        expect(extractQaapAnnouncedPorts([
            'Server running at http://localhost:3000',
            '  ➜  Local:   http://127.0.0.1:5173/',
            'listening on 0.0.0.0:8080 and 80',
        ])).to.deep.equal([8080, 5173, 3000]);
    });
});

describe('QaapPreviewLogRing', () => {
    it('keeps stdout and stderr lines with their stream, joining chunks split mid-line', () => {
        const ring = new QaapPreviewLogRing();
        ring.push('stdout', 'hel');
        ring.push('stdout', 'lo\nwor');
        ring.push('stderr', 'boom\n');
        expect(ring.tail(10).map(line => `${line.stream}:${line.text}`)).to.deep.equal(['stdout:hello', 'stderr:boom', 'stdout:wor']);
        ring.flush();
        expect(ring.tail(10, { stream: 'stdout' }).map(line => line.text)).to.deep.equal(['hello', 'wor']);
    });

    it('strips ANSI, keeps the last frame of a progress line and filters case-insensitively', () => {
        const ring = new QaapPreviewLogRing();
        ring.push('stdout', '\u001b[32mVITE\u001b[39m ready\n');
        ring.push('stdout', '10%\r50%\r100%\n');
        expect(ring.tail(10).map(line => line.text)).to.deep.equal(['VITE ready', '100%']);
        expect(ring.tail(10, { grep: 'vite' }).map(line => line.text)).to.deep.equal(['VITE ready']);
        expect(stripQaapAnsi('\u001b[1mbold\u001b[0m')).to.equal('bold');
    });

    it('drops the oldest lines past the line and byte caps and counts them', () => {
        const ring = new QaapPreviewLogRing(3, 1_000_000);
        for (let i = 0; i < 5; i++) {
            ring.push('stdout', `line ${i}\n`);
        }
        expect(ring.tail(10).map(line => line.text)).to.deep.equal(['line 2', 'line 3', 'line 4']);
        expect(ring.droppedLines()).to.equal(2);
        const small = new QaapPreviewLogRing(100, 20);
        small.push('stderr', 'aaaaaaaaaa\nbbbbbbbbbb\ncccccccccc\n');
        expect(small.tail(10).map(line => line.text)).to.deep.equal(['cccccccccc']);
    });
});
