// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import {
    QaapAgentTerminalService,
    stripTerminalAnsi,
    type QaapAgentTerminalCaller,
    type QaapShellTerminalDriver,
    type QaapTrackableTerminalProcess,
} from './qaap-agent-terminal-service';

class FakeTerminalProcess implements QaapTrackableTerminalProcess {
    readonly written: string[] = [];
    readonly output = new PassThrough();
    killed = false;
    private readonly exitListeners: Array<(event: { code?: number; signal?: string }) => void> = [];

    constructor(readonly id: number, readonly pid: number) { }

    write(data: string): void {
        if (this.killed) {
            throw new Error('Cannot write to exited terminal');
        }
        this.written.push(data);
    }

    kill(): void {
        this.killed = true;
        this.emitExit(0);
    }

    createOutputStream(): NodeJS.ReadableStream {
        return this.output;
    }

    onExit(listener: (event: { code?: number; signal?: string }) => void): { dispose(): void } {
        this.exitListeners.push(listener);
        return { dispose: () => undefined };
    }

    onError(): { dispose(): void } {
        return { dispose: () => undefined };
    }

    emitOutput(chunk: string): void {
        this.output.write(chunk);
    }

    emitExit(code: number): void {
        this.killed = true;
        for (const listener of this.exitListeners) {
            listener({ code });
        }
    }
}

describe('QaapAgentTerminalService', () => {
    let tmpDir: string;
    let subDir: string;
    let service: QaapAgentTerminalService;
    let processes: Map<number, FakeTerminalProcess>;
    let nextId: number;
    let driver: QaapShellTerminalDriver;

    const caller = (ownerLogin = 'alice'): QaapAgentTerminalCaller => ({
        ownerLogin,
        cwd: tmpDir,
        canControl: true,
    });

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-terminal-'));
        subDir = path.join(tmpDir, 'packages', 'web');
        fs.mkdirSync(subDir, { recursive: true });
        service = new QaapAgentTerminalService();
        processes = new Map();
        nextId = 10;
        driver = {
            create: async () => {
                const id = nextId++;
                const proc = new FakeTerminalProcess(id, 4000 + id);
                processes.set(id, proc);
                service.trackProcess(proc, 'alice', id);
                return id;
            },
            close: async (id: number) => {
                processes.get(id)?.kill();
            },
        };
        service.attachShellServer(driver);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('strips ANSI CSI/OSC sequences and collapses carriage-return redraws', () => {
        const raw = '\x1b]0;title\x07\x1b[32mPASS\x1b[0m\r\nloading 10%\rloading 100%\n';
        expect(stripTerminalAnsi(raw)).to.equal('PASS\nloading 100%\n');
    });

    it('lists existing user terminals and reads stripped or raw output with grep filtering', async () => {
        const proc = new FakeTerminalProcess(5, 5005);
        service.trackProcess(proc, 'alice', 5, { cwd: tmpDir, title: 'User Shell' });
        proc.emitOutput('\x1b[31mERROR: port busy\x1b[0m\r\nServer ready\r\n');

        const listed = await service.list(caller('alice'));
        expect(listed.terminals).to.have.lengthOf(1);
        expect(listed.terminals[0].terminalId).to.equal(5);
        expect(listed.terminals[0].inWorkspace).to.equal(true);
        expect(listed.terminals[0].previewLines).to.deep.equal(['ERROR: port busy', 'Server ready']);

        const read = service.read(caller('alice'), { terminalId: 5 });
        expect(read.lines).to.deep.equal(['ERROR: port busy', 'Server ready']);

        const grepped = service.read(caller('alice'), { terminalId: 5, grep: 'error' });
        expect(grepped.lines).to.deep.equal(['ERROR: port busy']);

        const raw = service.read(caller('alice'), { terminalId: 5, raw: true });
        expect(raw.lines[0]).to.include('\x1b[31m');
    });

    it('creates a terminal inside the workspace, writes input + signals, and closes it', async () => {
        const created = await service.create(caller('alice'), {
            cwd: 'packages/web',
            title: 'Tests',
            command: 'npm test',
            waitMs: 0,
        });
        expect(created.terminalId).to.equal(10);
        expect(created.title).to.equal('Tests');
        // Native realpath, like the service: expands Windows 8.3 short names (RUNNER~1) in the temp dir.
        expect(created.cwd).to.equal(fs.realpathSync.native(subDir));
        const proc = processes.get(10)!;
        expect(proc.written).to.deep.equal(['npm test\n']);

        proc.emitOutput('all 3 tests passed\n');
        const written = await service.write(caller('alice'), {
            terminalId: 10,
            signal: 'ctrl_c',
            input: 'echo done',
            waitMs: 0,
        });
        expect(proc.written).to.deep.equal(['npm test\n', '\x03echo done\n']);
        expect(written.alive).to.equal(true);

        const closed = await service.close(caller('alice'), { terminalId: 10 });
        expect(closed.closed).to.equal(true);
        expect(proc.killed).to.equal(true);
    });

    it('rejects cwd traversal outside the workspace and isolates tenants by ownerLogin', async () => {
        let errorCode: string | undefined;
        try {
            await service.create(caller('alice'), { cwd: '../../..', waitMs: 0 });
        } catch (error) {
            errorCode = (error as { code?: string }).code;
        }
        expect(errorCode).to.equal('forbidden');

        const proc = new FakeTerminalProcess(77, 7077);
        service.trackProcess(proc, 'alice', 77, { cwd: tmpDir });
        expect((await service.list(caller('bob'))).terminals).to.deep.equal([]);
        expect(() => service.read(caller('bob'), { terminalId: 77 })).to.throw(/No integrated terminal/);
    });

    it('attaches output after construction when ProcessManager.register runs before ringBuffer is assigned', async () => {
        // Mirrors real Theia TerminalProcess constructor order: super() calls ProcessManager.register()
        // before `this.ringBuffer` is assigned, so synchronous createOutputStream() throws once.
        let ringBufferReady = false;
        const backing = new PassThrough();
        const delayedProc: QaapTrackableTerminalProcess = {
            id: 91,
            pid: 9091,
            killed: false,
            write: () => undefined,
            kill: () => undefined,
            createOutputStream: () => {
                if (!ringBufferReady) {
                    throw new TypeError('Cannot read properties of undefined (reading \'getStream\')');
                }
                return backing;
            },
            onExit: () => ({ dispose: () => undefined }),
            onError: () => ({ dispose: () => undefined }),
        };

        service.trackProcess(delayedProc, 'alice', 91, { cwd: tmpDir, title: 'Real TerminalProcess' });
        ringBufferReady = true;
        await new Promise<void>(resolve => process.nextTick(resolve));

        backing.write('vite v6.0.0 ready in 120ms\r\n');
        const read = service.read(caller('alice'), { terminalId: 91 });
        expect(read.lines).to.deep.equal(['vite v6.0.0 ready in 120ms']);
    });

    it('closes only the live terminals an agent of the given conversation opened, and leaves user and other terminals alone', async () => {
        const childOne = { ...caller('alice'), conversationId: 'child-1' };
        const opened = await service.create(childOne, { waitMs: 0 });
        const otherChild = await service.create({ ...caller('alice'), conversationId: 'child-2' }, { waitMs: 0 });
        const userTerminal = await service.create(caller('alice'), { waitMs: 0 });
        const second = await service.create(childOne, { waitMs: 0 });

        const closed = await service.closeConversationTerminals('child-1');

        expect(closed).to.equal(2);
        expect(processes.get(opened.terminalId)!.killed).to.equal(true);
        expect(processes.get(second.terminalId)!.killed).to.equal(true);
        expect(processes.get(otherChild.terminalId)!.killed).to.equal(false);
        expect(processes.get(userTerminal.terminalId)!.killed).to.equal(false);
        expect(await service.closeConversationTerminals('child-1')).to.equal(0);
        expect(await service.closeConversationTerminals('nobody')).to.equal(0);
    });
});
