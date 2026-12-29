// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable no-null/no-null */

import { expect } from 'chai';
import { ChildProcess, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { PassThrough } from 'stream';
import type { QaapTaskSandbox } from './qaap-task-sandbox';
import { QaapTaskSandboxService } from './qaap-task-sandbox';
import { QAAP_SANDBOX_DIRECT_EXEC_ENV } from './qaap-task-sandbox-direct-exec';
import { encodeQaapSandboxFrame, QaapSandboxFrame, QaapSandboxFrameDecoder } from './qaap-task-sandbox-exec-protocol';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';

const TOKEN = 'direct-exec-spec-token-direct-exec-spec-token';

interface Outcome {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stdoutBytes: number;
    readonly stderr: string;
}

/** Counts the local processes a spawn starts. */
class CountingSpawnService extends QaapTenantSpawnService {
    readonly launched: string[] = [];

    constructor(taskSandbox: QaapTaskSandboxService) {
        super();
        Object.assign(this, { taskSandbox });
    }

    protected override launchProcess(file: string, args: string[], options: object): ChildProcess {
        this.launched.push(path.basename(args[0] ?? file));
        return super.launchProcess(file, args, options);
    }
}

// The exec server is POSIX only.
(process.platform === 'win32' ? describe.skip : describe)('QaapSandboxDirectExec against the real exec server', function (): void {
    this.timeout(30_000);

    let work: string;
    let server: ChildProcess;
    let sandbox: QaapTaskSandbox;
    let service: QaapTaskSandboxService;
    let spawnService: CountingSpawnService;
    let savedSwitch: string | undefined;

    const freePort = (): Promise<number> => new Promise(resolve => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(port));
        });
    });

    /** A server of ours in the place of the exec server, for answers the real one never gives. */
    const fakeServer = async (onRequest: (socket: net.Socket) => void): Promise<net.Server> => {
        const fake = net.createServer(socket => {
            socket.on('error', () => undefined);
            socket.once('data', () => onRequest(socket));
        });
        await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', () => resolve()));
        sandbox = { ...sandbox, exec: { host: '127.0.0.1', port: (fake.address() as net.AddressInfo).port, token: TOKEN } };
        return fake;
    };

    const outcome = (child: ChildProcess, input?: Buffer | string): Promise<Outcome> => new Promise((resolve, reject) => {
        const stdout: Buffer[] = [];
        let stderr = '';
        child.stdout?.on('data', chunk => stdout.push(chunk));
        child.stderr?.setEncoding('utf8').on('data', chunk => stderr += chunk);
        child.on('error', reject);
        child.on('close', (code, signal) => {
            const bytes = Buffer.concat(stdout);
            resolve({ code, signal, stdout: createHash('sha256').update(bytes).digest('hex'), stdoutBytes: bytes.length, stderr });
        });
        if (input !== undefined) {
            child.stdin!.end(input);
        }
    });

    const run = async (file: string, args: string[], extra: { shortLived?: boolean; stdio?: ('pipe' | 'ignore')[]; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<ChildProcess> => {
        const child = await spawnService.spawnArgvPreparedAsync(file, args, {
            cwd: extra.cwd ?? work, env: { SPEC_VALUE: 'seen', QAAP_SANDBOX_SECRET: 'no', ...extra.env }, stdio: extra.stdio ?? ['ignore', 'pipe', 'pipe'],
            detached: true, shortLived: extra.shortLived ?? true,
        });
        // A command may exit without reading its input: the pipe to a real exec client then reports EPIPE. The outcome
        // is still the exit, which `close` reports, so the error is not an event the spec waits for.
        child.stdin?.on('error', () => undefined);
        return child;
    };

    before(async () => {
        work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-direct-exec-')));
        const port = await freePort();
        server = spawn(process.execPath, [path.join(__dirname, 'qaap-task-sandbox-exec-server.js')], {
            env: { PATH: process.env.PATH, HOME: path.join(work, 'home'), QAAP_SANDBOX_EXEC_PORT: String(port) },
            stdio: ['pipe', 'pipe', 'inherit'],
        });
        server.stdin!.end(`${TOKEN}\n`);
        await new Promise<void>(resolve => server.stdout!.once('data', () => resolve()));
        const endpoint = { host: '127.0.0.1', port, token: TOKEN };
        sandbox = { name: 'spec', root: work, remoteEnv: {}, exec: endpoint } as unknown as QaapTaskSandbox;
    });

    after(() => {
        server.kill('SIGKILL');
        fs.rmSync(work, { recursive: true, force: true });
    });

    let real: QaapTaskSandbox;
    beforeEach(() => {
        real = sandbox;
        savedSwitch = process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV];
        delete process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV];
        service = new QaapTaskSandboxService();
        service.isEnabled = () => true;
        service.sandboxFor = cwd => cwd.startsWith(work) ? sandbox : undefined;
        spawnService = new CountingSpawnService(service);
    });

    afterEach(() => {
        sandbox = real;
        if (savedSwitch === undefined) {
            delete process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV];
        } else {
            process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV] = savedSwitch;
        }
    });

    const binary = Buffer.from(Array.from({ length: 300_000 }, (_, index) => (index * 31) % 256));
    const scenarios: { readonly [name: string]: { file: string; args: string[]; input?: Buffer | string; stdio?: ('pipe' | 'ignore')[]; env?: NodeJS.ProcessEnv } } = {
        'a git command': { file: 'git', args: ['--version'] },
        'a git failure with its message': { file: 'git', args: ['-C', '/', 'rev-parse', '--verify', '-q', 'HEAD^{nothing}'] },
        'an exit code and both outputs': { file: '/bin/sh', args: ['-c', 'echo out; echo err >&2; exit 7'] },
        'no output at all': { file: '/bin/sh', args: ['-c', 'exit 0'] },
        'binary input and output': { file: 'cat', args: [], input: binary, stdio: ['pipe', 'pipe', 'pipe'] },
        'empty input': { file: 'cat', args: [], input: '', stdio: ['pipe', 'pipe', 'pipe'] },
        'input the command does not read': { file: '/bin/sh', args: ['-c', 'exit 3'], input: binary, stdio: ['pipe', 'pipe', 'pipe'] },
        'output of 20 MB': { file: '/bin/sh', args: ['-c', 'yes 0123456789abcdef | head -c 20000000'] },
        'ignored output': { file: '/bin/sh', args: ['-c', 'echo out; echo err >&2; exit 4'], stdio: ['ignore', 'ignore', 'pipe'] },
        'arguments that a shell would read': { file: 'printf', args: ['%s|', '$(id)', 'a b', '\'"', '; rm -rf x', 'ñ\n'] },
        'a missing command': { file: 'qaap-no-such-command', args: [] },
        'a command that dies by a signal': { file: '/bin/sh', args: ['-c', 'kill -9 $$'] },
        'its working directory': { file: 'pwd', args: [] },
        'its environment, with the same variables kept out': { file: '/bin/sh', args: ['-c', 'env | grep -v "^_=\\|^SHLVL\\|^PWD\\|^OLDPWD" | sort'], env: { DOCKER_HOST: 'tcp://x', 'bad-name': '1', PATH: '/nope' } },
    };

    for (const [name, scenario] of Object.entries(scenarios)) {
        it(`gives what the exec client process gives: ${name}`, async () => {
            const direct = await outcome(await run(scenario.file, scenario.args, scenario), scenario.input);
            expect(spawnService.launched, 'local processes').to.deep.equal([]);
            const client = await outcome(await run(scenario.file, scenario.args, { ...scenario, shortLived: false }), scenario.input);
            expect(spawnService.launched).to.deep.equal(['qaap-task-sandbox-exec-client-main.js']);
            expect(direct).to.deep.equal(client);
        });
    }

    it('ends when nobody reads its output', async () => {
        const child = await run('/bin/sh', ['-c', 'yes | head -c 300000; echo err >&2; exit 2'], { stdio: ['pipe', 'pipe', 'pipe'] });
        setTimeout(() => child.kill('SIGKILL'), 200);
        await new Promise(resolve => child.on('close', resolve));
        const quiet = await run('/bin/sh', ['-c', 'echo err >&2; exit 2'], { stdio: ['pipe', 'pipe', 'pipe'] });
        expect(await new Promise(resolve => quiet.on('close', resolve))).to.equal(2);
    });

    it('keeps concurrent commands apart', async () => {
        const results = await Promise.all(Array.from({ length: 24 }, async (_, index) => {
            const child = await run('/bin/sh', ['-c', `sleep 0.0${index % 5}; echo ${index}; exit ${index}`]);
            let text = '';
            child.stdout!.on('data', chunk => text += chunk);
            return new Promise<string>(resolve => child.on('close', code => resolve(`${text.trim()}:${code}`)));
        }));
        expect(results).to.deep.equal(Array.from({ length: 24 }, (_, index) => `${index}:${index}`));
        expect(spawnService.launched).to.deep.equal([]);
    });

    it('kill ends the whole remote tree and is reported once it has ended', async () => {
        const pidFile = path.join(work, 'tree.pid');
        const child = await run('/bin/sh', ['-c', `sleep 30 & echo $! > ${pidFile}; wait`]);
        while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, 'utf8').trim()) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        const remote = Number(fs.readFileSync(pidFile, 'utf8'));
        const ended = outcome(child);
        expect(child.kill('SIGKILL')).to.equal(true);
        const result = await ended;
        expect(result.code).to.equal(null);
        expect(result.signal).to.be.oneOf(['SIGKILL', 'SIGTERM']);
        expect(() => process.kill(remote, 0)).to.throw();
        expect(child.kill('SIGKILL')).to.equal(false);
    });

    it('uses the exec client process when it is switched off, for other commands, and when the server cannot be reached', async () => {
        process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV] = '0';
        expect((await outcome(await run('/bin/sh', ['-c', 'exit 5']))).code).to.equal(5);
        delete process.env[QAAP_SANDBOX_DIRECT_EXEC_ENV];
        expect((await outcome(await run('/bin/sh', ['-c', 'exit 6'], { shortLived: false }))).code).to.equal(6);
        sandbox = { ...sandbox, exec: { host: '127.0.0.1', port: await freePort(), token: TOKEN } };
        // The sandbox ends while the backend connects: by then nothing owns the folder any more.
        let asked = 0;
        const gone = sandbox;
        service.sandboxFor = () => asked++ === 0 ? gone : undefined;
        const marker = path.join(work, 'ran-outside');
        const unreachable = await outcome(await run('/bin/sh', ['-c', `touch ${marker}`]));
        expect(fs.existsSync(marker)).to.equal(false);
        expect(unreachable.code).to.equal(126);
        expect(unreachable.stderr).to.contain('cannot reach the sandbox exec server');
        expect(spawnService.launched).to.deep.equal(Array(3).fill('qaap-task-sandbox-exec-client-main.js'));
    });

    it('refuses a wrong token as the exec client process does', async () => {
        sandbox = { ...sandbox, exec: { ...sandbox.exec!, token: 'x'.repeat(40) } };
        const direct = await outcome(await run('/bin/sh', ['-c', 'echo ran']));
        const client = await outcome(await run('/bin/sh', ['-c', 'echo ran'], { shortLived: false }));
        for (const result of [direct, client]) {
            expect(result).to.include({ code: 255, signal: null, stdoutBytes: 0 });
        }
    });

    it('fails, and does not run the command again, when the connection breaks after the request', async () => {
        let requests = 0;
        const fake = await fakeServer(socket => {
            requests++;
            socket.write(encodeQaapSandboxFrame(QaapSandboxFrame.Stdout, 'half'), () => socket.destroy());
        });
        try {
            const result = await outcome(await run('git', ['commit']));
            expect(result.code).to.equal(255);
            expect(result.stdoutBytes).to.equal(4);
            expect(result.stderr).to.contain('connection to the sandbox was lost');
            expect(requests).to.equal(1);
            expect(spawnService.launched).to.deep.equal([]);
        } finally {
            fake.close();
        }
    });

    const { Stdout, Stderr, Exit } = QaapSandboxFrame;
    const exitFrame = (report: unknown): Buffer => encodeQaapSandboxFrame(Exit, JSON.stringify(report));
    const rawHeader = (type: number, length: number): Buffer => {
        const header = Buffer.alloc(5);
        header.writeUInt8(type, 0);
        header.writeUInt32BE(length, 1);
        return header;
    };
    /** Runs a command against a server that gives `answer`. */
    const answered = async (answer: Buffer): Promise<Outcome> => {
        const fake = await fakeServer(socket => socket.write(answer));
        try {
            return await outcome(await run('git', ['status']));
        } finally {
            fake.close();
        }
    };

    it('ends the command on a frame the server never sends', async () => {
        const answers = {
            'an announced 4 GB': rawHeader(Stdout, 0xffffffff),
            'an empty output frame': rawHeader(Stdout, 0),
            'an unknown type': encodeQaapSandboxFrame(42 as QaapSandboxFrame, 'x'),
            'a frame only clients send': encodeQaapSandboxFrame(QaapSandboxFrame.Signal, '{"signal":"SIGKILL"}'),
            'an exit report of 9 KB': encodeQaapSandboxFrame(Exit, ' '.repeat(9 * 1024)),
        };
        for (const [name, answer] of Object.entries(answers)) {
            const result = await answered(answer);
            expect(result.code, name).to.equal(255);
            expect(result.stderr, name).to.contain('invalid answer from the sandbox');
        }
    });

    it('accepts only an exit code or a signal as the end of the command', async () => {
        const invalid = [
            null, 0, [], {}, { code: 0 }, { signal: null }, { code: null, signal: null }, { code: 1, signal: 'SIGKILL' }, { code: -1, signal: null },
            { code: 256, signal: null }, { code: 0.5, signal: null }, { code: '0', signal: null }, { code: null, signal: 'SIGNOPE' }, { code: null, signal: 'toString' }, { code: null, signal: 9 },
        ];
        for (const report of invalid) {
            const result = await answered(exitFrame(report));
            expect(result, JSON.stringify(report)).to.include({ code: 255, signal: null });
        }
        expect(await answered(encodeQaapSandboxFrame(Exit, 'not json'))).to.include({ code: 255 });
        expect(await answered(encodeQaapSandboxFrame(QaapSandboxFrame.Error, '{"message":7}'))).to.include({ code: 255 });
        expect(await answered(exitFrame({ code: 255, signal: null }))).to.include({ code: 255, stderr: '' });
        expect(await answered(exitFrame({ code: null, signal: 'SIGTERM' }))).to.include({ code: null, signal: 'SIGTERM' });
    });

    it('gathers tiny frames into few chunks and lets the event loop run meanwhile', async () => {
        const count = 20_000;
        const answer = Buffer.concat([...Array.from({ length: count }, (_, index) => encodeQaapSandboxFrame(index % 2 ? Stderr : Stdout, 'x')), exitFrame({ code: 0, signal: null })]);
        const fake = await fakeServer(socket => socket.write(answer));
        try {
            const child = await run('git', ['status']);
            const chunks = { stdout: 0, stderr: 0 };
            const bytes = { stdout: 0, stderr: 0 };
            for (const name of ['stdout', 'stderr'] as const) {
                child[name]!.on('data', (chunk: Buffer) => {
                    chunks[name]++;
                    bytes[name] += chunk.length;
                });
            }
            let turns = 0;
            let counting = true;
            const tick = (): void => {
                turns++;
                if (counting) {
                    setImmediate(tick);
                }
            };
            setImmediate(tick);
            await new Promise(resolve => child.on('close', resolve));
            counting = false;
            expect(bytes).to.deep.equal({ stdout: count / 2, stderr: count / 2 });
            expect(chunks.stdout + chunks.stderr).to.be.lessThan(100);
            expect(turns).to.be.greaterThan(5);
        } finally {
            fake.close();
        }
    });

    it('ends a command that sends more frames than any real one', async () => {
        const result = await answered(Buffer.alloc(250_001 * 6, encodeQaapSandboxFrame(Stdout, 'x')));
        expect(result.code).to.equal(255);
        expect(result.stderr).to.contain('too many frames');
    });

    it('reads frames that arrive in pieces of any size', async () => {
        const answer = Buffer.concat([encodeQaapSandboxFrame(Stdout, 'uno ñ'), encodeQaapSandboxFrame(Stderr, 'dos €'), encodeQaapSandboxFrame(Stdout, ' tres'), exitFrame({ code: 3, signal: null })]);
        for (const size of [1, 3, 7]) {
            const fake = await fakeServer(async socket => {
                for (let offset = 0; offset < answer.length; offset += size) {
                    socket.write(answer.subarray(offset, offset + size));
                    await new Promise(resolve => setImmediate(resolve));
                }
            });
            try {
                const result = await outcome(await run('git', ['status']));
                expect(result).to.include({ code: 3, stderr: 'dos €', stdout: createHash('sha256').update('uno ñ tres').digest('hex') });
            } finally {
                fake.close();
            }
        }
    });

    it('holds little while the reader is behind, and then gives it everything', async () => {
        const size = 4 * 1024 * 1024;
        const frame = encodeQaapSandboxFrame(Stdout, Buffer.alloc(1000, 'x'));
        const answer = Buffer.concat([...Array.from({ length: Math.ceil(size / 1000) }, () => frame), exitFrame({ code: 0, signal: null })]);
        const fake = await fakeServer(socket => socket.write(answer));
        try {
            const child = await run('git', ['log']);
            const stdout = child.stdout as PassThrough;
            const listeners = stdout.listenerCount('drain');
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(stdout.readableLength + stdout.writableLength).to.be.lessThan(512 * 1024);
            expect(stdout.listenerCount('drain')).to.equal(listeners);
            expect(child.exitCode).to.equal(null);
            const result = await outcome(child);
            expect(result).to.include({ code: 0, stdoutBytes: Math.ceil(size / 1000) * 1000 });
        } finally {
            fake.close();
        }
    });

    it('kill stops a command whose reader is behind, and leaves no process', async () => {
        const pidFile = path.join(work, 'behind.pid');
        const child = await run('/bin/sh', ['-c', `echo $$ > ${pidFile}; yes | head -c 3000000; sleep 30`]);
        await new Promise(resolve => setTimeout(resolve, 200));
        const before = (child.stdout as PassThrough).readableLength;
        const closed = new Promise(resolve => child.on('close', (_code, signal) => resolve(signal)));
        child.kill('SIGKILL');
        expect(await closed).to.be.oneOf(['SIGKILL', 'SIGTERM']);
        expect(before).to.be.lessThan(512 * 1024);
        expect(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0)).to.throw();
    });

    it('drops what still comes after a kill, and stops reading when it does not end', async () => {
        let connection: net.Socket | undefined;
        const block = encodeQaapSandboxFrame(Stdout, Buffer.alloc(64 * 1024));
        const fake = await fakeServer(socket => {
            connection = socket;
            let blocks = 0;
            const more = (error?: Error | null): void => {
                if (!error && socket.writable && blocks++ < 1_600) {
                    socket.write(block, more);
                }
            };
            more();
        });
        try {
            const child = await run('git', ['log']);
            const ended = outcome(child);
            child.kill('SIGTERM');
            const result = await ended;
            expect(result).to.include({ code: null, signal: 'SIGTERM', stderr: '' });
            expect(result.stdoutBytes).to.be.lessThan(1024 * 1024);
            await new Promise<void>(resolve => connection!.destroyed ? resolve() : connection!.once('close', () => resolve()));
        } finally {
            fake.close();
        }
    });

    it('sends a large input in frames of at most 64 KB', async () => {
        const input = Buffer.concat([binary, binary, binary]);
        const sizes: number[] = [];
        const received: Buffer[] = [];
        const fake = net.createServer(socket => {
            const decoder = new QaapSandboxFrameDecoder();
            let request = true;
            socket.on('error', () => undefined);
            socket.on('data', chunk => {
                if (request) {
                    request = false;
                    chunk = chunk.subarray(chunk.indexOf(10) + 1);
                }
                for (const { type, payload } of decoder.push(chunk)) {
                    if (type === QaapSandboxFrame.Stdin) {
                        sizes.push(payload.length);
                        received.push(Buffer.from(payload));
                    } else if (type === QaapSandboxFrame.StdinEnd) {
                        socket.write(exitFrame({ code: 0, signal: null }));
                    }
                }
            });
        });
        await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', () => resolve()));
        sandbox = { ...sandbox, exec: { host: '127.0.0.1', port: (fake.address() as net.AddressInfo).port, token: TOKEN } };
        try {
            expect((await outcome(await run('git', ['apply'], { stdio: ['pipe', 'pipe', 'pipe'] }), input)).code).to.equal(0);
            expect(Buffer.concat(received).equals(input)).to.equal(true);
            expect(Math.max(...sizes)).to.equal(64 * 1024);
        } finally {
            fake.close();
        }
    });

    it('gives up a killed command whose server no longer answers (paused container)', async () => {
        const fake = await fakeServer(() => undefined);
        try {
            const child = await run('git', ['status']);
            const ended = outcome(child);
            child.kill('SIGKILL');
            expect(await ended).to.include({ code: null, signal: 'SIGKILL' });
        } finally {
            fake.close();
        }
    });
});
