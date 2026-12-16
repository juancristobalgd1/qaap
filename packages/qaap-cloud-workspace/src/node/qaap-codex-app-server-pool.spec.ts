// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { QaapCodexAppServerPool } from './qaap-codex-app-server-pool';

interface FakeAppServer {
    readonly child: ChildProcess;
    readonly methods: string[];
    killed: boolean;
}

function createFakeAppServer(handler?: (method: string, id: number, reply: (msg: object) => void) => void): FakeAppServer {
    const child = new EventEmitter() as unknown as ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        killed: boolean;
        exitCode: number | null;
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.killed = false;
    child.exitCode = null;
    const fake: FakeAppServer = { child, methods: [], killed: false };

    let buf = '';
    stdin.on('data', chunk => {
        buf += String(chunk);
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) {
                continue;
            }
            const msg = JSON.parse(line) as { id?: number; method: string };
            fake.methods.push(msg.method);
            const reply = (payload: object): void => {
                stdout.write(`${JSON.stringify(payload)}\n`);
            };
            if (typeof msg.id === 'number') {
                if (handler) {
                    handler(msg.method, msg.id, reply);
                } else {
                    reply({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
                }
            }
        }
    });
    return fake;
}

describe('QaapCodexAppServerPool', () => {
    it('reuses a warm initialized worker on subsequent leases for the same scope', async () => {
        const pool = new QaapCodexAppServerPool({ maxIdleWorkers: 2, idleTtlMs: 60_000 });
        const spawned: FakeAppServer[] = [];
        const spawnAppServer = (): ChildProcess => {
            const fake = createFakeAppServer();
            spawned.push(fake);
            return fake.child;
        };
        const killProcessTree = (child: ChildProcess): void => {
            const target = spawned.find(entry => entry.child === child);
            if (target) {
                target.killed = true;
                (target.child as unknown as { killed: boolean }).killed = true;
            }
        };

        try {
            const lease1 = await pool.lease({
                cwd: '/repo/a',
                env: { CODEX_HOME: '/home/u1/.codex' },
                poolKey: 'uid:1001',
                spawnAppServer,
                killProcessTree,
            });
            expect(lease1.worker.reused).to.equal(false);
            expect(spawned).to.have.lengthOf(1);
            expect(spawned[0].methods).to.deep.equal(['initialize', 'initialized']);

            await lease1.worker.call('thread/resume', { threadId: 't1' }, 5000);
            lease1.release();
            expect(pool.idleCount()).to.equal(1);

            const lease2 = await pool.lease({
                cwd: '/repo/a',
                env: { CODEX_HOME: '/home/u1/.codex' },
                poolKey: 'uid:1001',
                spawnAppServer,
                killProcessTree,
            });
            expect(lease2.worker.reused).to.equal(true);
            expect(spawned).to.have.lengthOf(1);
            await lease2.worker.call('thread/sample', { threadId: 't1' }, 5000);
            expect(spawned[0].methods).to.deep.equal(['initialize', 'initialized', 'thread/resume', 'thread/sample']);
            lease2.release();
        } finally {
            pool.disposeAll();
        }
        expect(spawned[0].killed).to.equal(true);
        expect(pool.idleCount()).to.equal(0);
    });

    it('isolates workers across different CODEX_HOME / poolKey scopes and evicts oldest beyond maxIdleWorkers', async () => {
        const pool = new QaapCodexAppServerPool({ maxIdleWorkers: 1, idleTtlMs: 60_000 });
        const spawned: FakeAppServer[] = [];
        const spawnAppServer = (): ChildProcess => {
            const fake = createFakeAppServer();
            spawned.push(fake);
            return fake.child;
        };
        const killProcessTree = (child: ChildProcess): void => {
            const target = spawned.find(entry => entry.child === child);
            if (target) {
                target.killed = true;
                (target.child as unknown as { killed: boolean }).killed = true;
            }
        };

        try {
            const leaseA = await pool.lease({
                cwd: '/repo/a',
                env: { CODEX_HOME: '/home/u1/.codex' },
                poolKey: 'uid:1001',
                spawnAppServer,
                killProcessTree,
            });
            leaseA.release();

            const leaseB = await pool.lease({
                cwd: '/repo/a',
                env: { CODEX_HOME: '/home/u2/.codex' },
                poolKey: 'uid:1002',
                spawnAppServer,
                killProcessTree,
            });
            expect(leaseB.worker.reused).to.equal(false);
            expect(spawned).to.have.lengthOf(2);
            leaseB.release();

            // maxIdleWorkers=1 evicted worker A when worker B returned to the pool.
            expect(spawned[0].killed).to.equal(true);
            expect(spawned[1].killed).to.equal(false);
            expect(pool.idleCount()).to.equal(1);
        } finally {
            pool.disposeAll();
        }
    });

    it('terminates and never reuses a discarded worker after a timeout or failure', async () => {
        const pool = new QaapCodexAppServerPool({ maxIdleWorkers: 2, idleTtlMs: 60_000 });
        const spawned: FakeAppServer[] = [];
        const spawnAppServer = (): ChildProcess => {
            const fake = createFakeAppServer((method, id, reply) => {
                if (method === 'initialize') {
                    reply({ jsonrpc: '2.0', id, result: {} });
                }
                // Deliberately ignore thread/sample so it times out.
            });
            spawned.push(fake);
            return fake.child;
        };
        const killProcessTree = (child: ChildProcess): void => {
            const target = spawned.find(entry => entry.child === child);
            if (target) {
                target.killed = true;
                (target.child as unknown as { killed: boolean }).killed = true;
            }
        };

        try {
            const lease = await pool.lease({
                cwd: '/repo/a',
                env: { CODEX_HOME: '/home/u1/.codex' },
                spawnAppServer,
                killProcessTree,
            });
            let timedOut = false;
            try {
                await lease.worker.call('thread/sample', { threadId: 't1' }, 60);
            } catch {
                timedOut = true;
                lease.discard();
            }
            expect(timedOut).to.equal(true);
            expect(spawned[0].killed).to.equal(true);
            expect(pool.idleCount()).to.equal(0);
        } finally {
            pool.disposeAll();
        }
    });

    it('isolates workers when effective harness env differs (e.g. OPENAI_API_KEY / OPENAI_BASE_URL)', async () => {
        const pool = new QaapCodexAppServerPool({ maxIdleWorkers: 2, idleTtlMs: 60_000 });
        const spawned: FakeAppServer[] = [];
        const spawnAppServer = (): ChildProcess => {
            const fake = createFakeAppServer();
            spawned.push(fake);
            return fake.child;
        };
        const killProcessTree = (child: ChildProcess): void => {
            const target = spawned.find(entry => entry.child === child);
            if (target) {
                target.killed = true;
                (target.child as unknown as { killed: boolean }).killed = true;
            }
        };

        try {
            const lease1 = await pool.lease({
                cwd: '/repo/a',
                env: { CODEX_HOME: '/home/u1/.codex', OPENAI_API_KEY: 'sk-first', OPENAI_BASE_URL: 'https://a.example' },
                poolKey: 'uid:1001',
                spawnAppServer,
                killProcessTree,
            });
            lease1.release();

            const lease2 = await pool.lease({
                cwd: '/repo/a',
                env: { CODEX_HOME: '/home/u1/.codex', OPENAI_API_KEY: 'sk-second', OPENAI_BASE_URL: 'https://b.example' },
                poolKey: 'uid:1001',
                spawnAppServer,
                killProcessTree,
            });
            expect(lease2.worker.reused).to.equal(false);
            expect(spawned).to.have.lengthOf(2);
            expect(lease2.worker.key).to.not.contain('sk-second');
            lease2.release();
        } finally {
            pool.disposeAll();
        }
    });
});
