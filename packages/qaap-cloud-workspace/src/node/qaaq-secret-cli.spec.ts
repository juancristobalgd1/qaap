// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The `qaaq-secret` CLI (`resources/qaaq-secret.mjs`): argument parsing, the drift guard against the protocol,
 * byte-level redaction, the three delivery modes (stdin, file, env) and the staging of the CLI for a turn. The
 * end-to-end cases run the CLI as a process against a fake Qaap backend (node:http on 127.0.0.1, port 0).
 */

import { expect } from 'chai';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { pathToFileURL } from 'url';
import * as secretProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import { isQaapBackendOnlyEnvKey } from '@theia/qaap-shared-core/lib/node/qaap-child-process-env';
import * as protocol from '../common/qaap-agent-delegation-protocol';
import {
    applyQaapSecretCli,
    releaseQaapDelegationMcpConfigFile,
    resolveQaapSecretCliPath,
} from './qaap-agent-delegation-launch';

const TOKEN = 'secret-consume-token-do-not-log';
/** A child that just writes a marker: proves whether the command ran. */
const RAN_SCRIPT = 'process.stdout.write(\'ran\')';
const REF_A = 'qsr_0123456789abcdef0123456789abcdef';
const REF_B = 'qsr_fedcba9876543210fedcba9876543210';
const VALUE_A = 'hunter2-pass';
const VALUE_B = 'ñandú-🔑-token';

interface SecretCliModule {
    readonly SECRET_API_PATH: string;
    readonly SECRET_CONSUME_ROUTE: string;
    readonly SECRET_TOKEN_HEADER: string;
    readonly SECRET_URL_ENV: string;
    readonly SECRET_TOKEN_FILE_ENV: string;
    readonly SECRET_FILE_DIR_ENV: string;
    readonly SECRET_REF_PATTERN: RegExp;
    readonly SECRET_REQUEST_START_ROUTE: string;
    readonly SECRET_REQUEST_WAIT_ROUTE: string;
    readonly SECRET_WAIT_MAX_SEC: number;
    readonly SECRET_CLI_DEFAULT_MAX_WAIT_SEC: number;
    readonly SECRET_EXIT_PENDING: number;
    readonly SECRET_REQUEST_ID_PATTERN: RegExp;
    readonly SECRET_FIELD_NAME_PATTERN: RegExp;
    readonly SECRET_MAX_FIELDS: number;
    parseSecretCliArgs(argv: string[]): Record<string, unknown>;
    createSecretRedactor(values: string[]): { push(chunk: Buffer): Buffer; end(): Buffer };
}

interface CliRun { readonly code: number | null; readonly stdout: string; readonly stderr: string }

interface Received {
    readonly url?: string;
    readonly header?: string;
    readonly body: {
        refs?: string[];
        requestId?: string;
        waitSec?: number;
        label?: string;
        reason?: string;
        placeholder?: string;
        fields?: { name: string; label: string; secret: boolean }[];
        timeoutSec?: number;
    };
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const respondJson = (status: number, payload: unknown): Handler => (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
};

describe('qaaq-secret CLI', () => {
    let mod: SecretCliModule;
    const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<SecretCliModule>;
    let cliPath: string;
    let tmpDir: string;
    let tokenFile: string;
    let fileDir: string;
    let backend: http.Server;
    let baseUrl: string;
    let handler: Handler;
    let received: Received[];

    before(async () => {
        cliPath = resolveQaapSecretCliPath();
        mod = await dynamicImport(pathToFileURL(cliPath).href);
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaaq-secret-test-'));
        tokenFile = path.join(tmpDir, 'token');
        fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
        fileDir = path.join(tmpDir, 'files');
        fs.mkdirSync(fileDir, { mode: 0o700 });
        received = [];
        handler = respondJson(500, {});
        backend = http.createServer((req, res) => {
            let body = '';
            req.setEncoding('utf8');
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                received.push({
                    url: req.url,
                    header: req.headers['x-qaap-delegation-token'] as string | undefined,
                    body: body ? JSON.parse(body) : {},
                });
                handler(req, res);
            });
        });
        await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    });

    after(async () => {
        backend.closeAllConnections();
        await new Promise(resolve => backend.close(resolve));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    /** Answers a consume call with the values of the refs asked for (only the known refs). */
    const consumeAnswers = (values: Record<string, string>): Handler => (req, res) => {
        const refs = (received[received.length - 1]?.body.refs ?? []);
        const answer: Record<string, string> = {};
        for (const ref of refs) {
            if (values[ref] !== undefined) {
                answer[ref] = values[ref];
            }
        }
        respondJson(200, { values: answer })(req, res);
    };

    /** Runs the CLI as a process. `env` is added to a minimal environment pointing at the fake backend. */
    const runCli = (args: string[], env: Record<string, string> = {}): Promise<CliRun> => new Promise(resolve => {
        const child = spawn(process.execPath, [cliPath, ...args], {
            env: {
                PATH: process.env.PATH ?? '',
                QAAP_VAULT_URL: baseUrl,
                QAAP_VAULT_TOKEN_FILE: tokenFile,
                QAAP_VAULT_FILE_DIR: fileDir,
                ...env,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk.toString(); });
        child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        child.on('close', code => resolve({ code, stdout, stderr }));
    });

    /** A child command: `node -e <script>`, with the expected value in EXPECTED (set on the CLI's env, inherited). */
    const node = (script: string): string[] => ['--', process.execPath, '-e', script];

    describe('argument parsing', () => {

        it('keeps its protocol constants aligned with the secret protocol and the delegation header', () => {
            expect(mod.SECRET_API_PATH).to.equal(secretProtocol.QAAP_AGENT_SECRET_API_PATH);
            expect(mod.SECRET_CONSUME_ROUTE).to.equal(secretProtocol.QAAP_AGENT_SECRET_ROUTES.consume);
            expect(mod.SECRET_TOKEN_HEADER).to.equal(protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER);
            expect(mod.SECRET_URL_ENV).to.equal(secretProtocol.QAAP_SECRET_URL_ENV);
            expect(mod.SECRET_TOKEN_FILE_ENV).to.equal(secretProtocol.QAAP_SECRET_TOKEN_FILE_ENV);
            expect(mod.SECRET_FILE_DIR_ENV).to.equal(secretProtocol.QAAP_SECRET_FILE_DIR_ENV);
            expect(mod.SECRET_REF_PATTERN.source).to.equal(secretProtocol.QAAP_SECRET_REF_PATTERN.source);
        });

        it('keeps the request-flow constants aligned with the secret protocol', () => {
            expect(mod.SECRET_REQUEST_START_ROUTE).to.equal(secretProtocol.QAAP_AGENT_SECRET_ROUTES.start);
            expect(mod.SECRET_REQUEST_WAIT_ROUTE).to.equal(secretProtocol.QAAP_AGENT_SECRET_ROUTES.wait);
            expect(mod.SECRET_WAIT_MAX_SEC).to.equal(secretProtocol.QAAP_SECRET_WAIT_MAX_SEC);
            expect(mod.SECRET_CLI_DEFAULT_MAX_WAIT_SEC).to.equal(secretProtocol.QAAP_SECRET_CLI_DEFAULT_MAX_WAIT_SEC);
            expect(mod.SECRET_EXIT_PENDING).to.equal(secretProtocol.QAAP_SECRET_CLI_EXIT_PENDING);
            expect(mod.SECRET_REQUEST_ID_PATTERN.source).to.equal(secretProtocol.QAAP_SECRET_REQUEST_ID_PATTERN.source);
            expect(mod.SECRET_FIELD_NAME_PATTERN.source).to.equal(secretProtocol.QAAP_SECRET_FIELD_NAME_PATTERN.source);
            expect(mod.SECRET_MAX_FIELDS).to.equal(secretProtocol.QAAP_SECRET_MAX_FIELDS);
        });

        it('uses env names that survive the backend-only env strip of agent processes', () => {
            for (const name of [mod.SECRET_URL_ENV, mod.SECRET_TOKEN_FILE_ENV, mod.SECRET_FILE_DIR_ENV]) {
                expect(isQaapBackendOnlyEnvKey(name), name).to.equal(false);
            }
        });

        it('parses exec with every delivery mode, one command and its arguments', () => {
            const parsed = mod.parseSecretCliArgs(['exec', '--stdin', REF_A, '--env', `TOKEN=${REF_B}`, '--file', `KEY=${REF_A}`, '--', 'sh', '-c', 'echo ok']);
            expect(parsed).to.deep.include({ stdin: REF_A, command: 'sh', args: ['-c', 'echo ok'] });
            expect(parsed.refs).to.deep.equal([REF_A, REF_B]);
            expect(parsed.env).to.deep.equal([{ name: 'TOKEN', ref: REF_B }]);
            expect(parsed.files).to.deep.equal([{ name: 'KEY', ref: REF_A }]);
        });

        it('shows help for no arguments, --help and help', () => {
            expect(mod.parseSecretCliArgs([])).to.deep.equal({ help: true });
            expect(mod.parseSecretCliArgs(['--help'])).to.deep.equal({ help: true });
            expect(mod.parseSecretCliArgs(['exec', '--help'])).to.deep.equal({ help: true });
        });

        it('rejects bad arguments without echoing values', () => {
            const rejected: string[][] = [
                ['status'],
                ['exec', '--', 'true'],                                   // no ref
                ['exec', '--stdin', 'qsr_xyz', '--', 'true'],             // malformed ref
                ['exec', '--stdin', REF_A, '--stdin', REF_B, '--', 'true'], // two stdin
                ['exec', '--env', `1BAD=${REF_A}`, '--', 'true'],         // bad name
                ['exec', '--env', `PATH=${REF_A}`, '--', 'true'],         // forbidden name
                ['exec', '--env', `HOME=${REF_A}`, '--', 'true'],
                ['exec', '--env', `LD_PRELOAD=${REF_A}`, '--', 'true'],
                ['exec', '--file', `DYLD_INSERT_LIBRARIES=${REF_A}`, '--', 'true'],
                ['exec', '--env', `NODE_OPTIONS=${REF_A}`, '--', 'true'],
                ['exec', '--env', `TOKEN=${REF_A}`, '--file', `TOKEN=${REF_B}`, '--', 'true'], // duplicate name
                ['exec', '--env', REF_A, '--', 'true'],                   // no NAME=
                ['exec', '--stdin', REF_A],                               // no --
                ['exec', '--stdin', REF_A, '--'],                         // no command
                ['exec', '--stdin', REF_A, '--', ''],                     // empty command
                ['exec', '--bogus', REF_A, '--', 'true'],
                ['exec', '--', 'true'],                                   // no ref at all
            ];
            for (const argv of rejected) {
                expect(() => mod.parseSecretCliArgs(argv), JSON.stringify(argv)).to.throw(Error);
            }
            try {
                mod.parseSecretCliArgs(['exec', '--env', `1BAD=${REF_A}`, '--', 'true']);
            } catch (error) {
                expect((error as Error).message).to.not.include(REF_A);
            }
        });

        it('exits 2 on bad arguments and never calls the backend', async () => {
            const before = received.length;
            const result = await runCli(['exec', '--stdin', REF_A]);
            expect(result.code).to.equal(2);
            expect(result.stderr).to.include('qaaq-secret: qaaq-secret exec needs a command after --');
            expect(result.stdout).to.equal('');
            expect(received.length).to.equal(before);
        });

        it('does not echo an unknown command or option, which may be a value pasted by mistake', () => {
            const pasted = 'pasted-value-XYZ';
            expect(() => mod.parseSecretCliArgs([pasted, '--stdin', REF_A, '--', 'true'])).to.throw('Unknown command. Expected exec, request or wait.');
            expect(() => mod.parseSecretCliArgs(['exec', pasted, '--', 'true'])).to.throw('Unknown option for qaaq-secret exec.');
            for (const argv of [[pasted], ['exec', pasted, '--', 'true']]) {
                try {
                    mod.parseSecretCliArgs(argv);
                } catch (error) {
                    expect((error as Error).message).to.not.include(pasted);
                }
            }
        });

        it('exits 2 for --file without QAAP_VAULT_FILE_DIR, before any ref is consumed', async () => {
            const before = received.length;
            const result = await runCli(['exec', '--file', `KEY=${REF_A}`, ...node('process.exit(0)')], { QAAP_VAULT_FILE_DIR: '' });
            expect(result.code).to.equal(2);
            expect(result.stderr).to.equal('qaaq-secret: --file needs QAAP_VAULT_FILE_DIR (run it inside a Qaap agent turn).\n');
            expect(result.stdout).to.equal('');
            expect(received.length, 'no consume call').to.equal(before);
        });
    });

    describe('redaction', () => {

        it('replaces every value in a single chunk and leaves other bytes alone', () => {
            const redactor = mod.createSecretRedactor([VALUE_A]);
            const out = Buffer.concat([redactor.push(Buffer.from(`a ${VALUE_A} b ${VALUE_A}\n`)), redactor.end()]);
            expect(out.toString('utf8')).to.equal('a [secret] b [secret]\n');
        });

        it('redacts a value split at every byte boundary, including inside a multibyte character', () => {
            const input = Buffer.from(`pre ${VALUE_B} post`);
            for (let split = 0; split <= input.length; split++) {
                const redactor = mod.createSecretRedactor([VALUE_B]);
                const out = Buffer.concat([redactor.push(input.subarray(0, split)), redactor.push(input.subarray(split)), redactor.end()]);
                expect(out.toString('utf8'), `split at ${split}`).to.equal('pre [secret] post');
            }
        });

        it('handles three chunks and flushes a partial match that never completes at the end', () => {
            const redactor = mod.createSecretRedactor([VALUE_A]);
            const parts = [redactor.push(Buffer.from('x hunt')), redactor.push(Buffer.from('er2-pa')), redactor.push(Buffer.from('ss y'))];
            const tail = redactor.end();
            expect(Buffer.concat([...parts, tail]).toString('utf8')).to.equal('x [secret] y');
            const partial = mod.createSecretRedactor([VALUE_A]);
            const partialOut = Buffer.concat([partial.push(Buffer.from('ends with hunter')), partial.end()]);
            expect(partialOut.toString('utf8')).to.equal('ends with hunter');
        });

        it('does not redact values shorter than 4 bytes', () => {
            const redactor = mod.createSecretRedactor(['abc']);
            expect(Buffer.concat([redactor.push(Buffer.from('abc abc')), redactor.end()]).toString('utf8')).to.equal('abc abc');
        });

        it('prefers the longest of overlapping values', () => {
            const redactor = mod.createSecretRedactor(['pass', 'password1']);
            expect(Buffer.concat([redactor.push(Buffer.from('password1 pass')), redactor.end()]).toString('utf8')).to.equal('[secret] [secret]');
        });
    });

    describe('delivery and exit codes (end to end)', () => {

        it('consumes the unique refs with the CLI token in the header and never sends the token elsewhere', async () => {
            handler = consumeAnswers({ [REF_A]: VALUE_A, [REF_B]: VALUE_B });
            const before = received.length;
            const result = await runCli(['exec', '--stdin', REF_A, '--env', `T=${REF_A}`, '--file', `K=${REF_B}`, ...node('process.exit(0)')]);
            expect(result.code).to.equal(0);
            expect(received.length).to.equal(before + 1);
            const request = received[received.length - 1];
            expect(request.url).to.equal(`${secretProtocol.QAAP_AGENT_SECRET_API_PATH}${secretProtocol.QAAP_AGENT_SECRET_ROUTES.consume}`);
            expect(request.header).to.equal(TOKEN);
            expect(request.body.refs).to.deep.equal([REF_A, REF_B]);
        });

        it('delivers a --stdin value followed by a newline, and the child reads it', async () => {
            handler = consumeAnswers({ [REF_A]: VALUE_A });
            const script = 'let d="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>d+=c).on("end",()=>{'
                + 'process.stdout.write(d===process.env.EXPECTED+"\\n"?"stdin-ok":"stdin-bad")})';
            const result = await runCli(['exec', '--stdin', REF_A, ...node(script)], { EXPECTED: VALUE_A });
            expect(result.code).to.equal(0);
            expect(result.stdout).to.equal('stdin-ok');
        });

        it('delivers an --env value as the variable, and does not hand the CLI token to the command', async () => {
            handler = consumeAnswers({ [REF_A]: VALUE_A });
            const script = 'process.stdout.write((process.env.S===process.env.EXPECTED?"env-ok":"env-bad")'
                + '+(process.env.QAAP_VAULT_TOKEN_FILE===undefined?" no-token":" token-leak"))';
            const result = await runCli(['exec', '--env', `S=${REF_A}`, ...node(script)], { EXPECTED: VALUE_A });
            expect(result.code).to.equal(0);
            expect(result.stdout).to.equal('env-ok no-token');
        });

        it('does not give the command the file directory variable of the CLI', async () => {
            handler = consumeAnswers({ [REF_A]: VALUE_A });
            const result = await runCli(['exec', '--stdin', REF_A, ...node('process.exit(process.env.QAAP_VAULT_FILE_DIR ? 3 : 0)')]);
            expect(result.code).to.equal(0);
        });

        it('delivers a --file value in a 0400 file in a private 0700 directory, both removed when the command exits', async () => {
            handler = consumeAnswers({ [REF_A]: VALUE_A });
            const script = 'const fs=require("fs");const p=process.env.KEY;const st=fs.statSync(p);'
                + 'process.stdout.write(JSON.stringify({mode:st.mode&0o777,dirMode:fs.statSync(require("path").dirname(p)).mode&0o777,'
                + 'same:fs.readFileSync(p,"utf8")===process.env.EXPECTED,path:p}))';
            const result = await runCli(['exec', '--file', `KEY=${REF_A}`, ...node(script)], { EXPECTED: VALUE_A });
            expect(result.code).to.equal(0);
            const seen = JSON.parse(result.stdout) as { mode: number; dirMode: number; same: boolean; path: string };
            if (process.platform !== 'win32') {
                // Windows has no POSIX modes: a read-only file reports 0o444 and directories 0o666/0o777.
                expect(seen.mode).to.equal(0o400);
                expect(seen.dirMode).to.equal(0o700);
            }
            expect(seen.same).to.equal(true);
            expect(seen.path.startsWith(fileDir)).to.equal(true);
            expect(fs.existsSync(seen.path), 'the file is gone').to.equal(false);
            expect(fs.readdirSync(fileDir), 'the directory is gone').to.deep.equal([]);
        });

        it('redacts the values from stdout and stderr, including across chunk boundaries', async () => {
            handler = consumeAnswers({ [REF_A]: VALUE_A });
            const script = 'const s=process.env.S;const h=Math.floor(s.length/2);'
                + 'process.stdout.write(s.slice(0,h));setTimeout(()=>{process.stdout.write(s.slice(h)+"\\n");'
                + 'process.stderr.write("err "+s+"\\n");},80);';
            const result = await runCli(['exec', '--env', `S=${REF_A}`, ...node(script)]);
            expect(result.code).to.equal(0);
            expect(result.stdout).to.equal('[secret]\n');
            expect(result.stderr).to.equal('err [secret]\n');
            expect(`${result.stdout}${result.stderr}`).to.not.include(VALUE_A);
        });

        it('exits 2 with the backend message on a 410 (used or expired ref), and runs nothing', async () => {
            handler = respondJson(410, { error: 'A secret ref was already used, expired, or belongs to another task. Request it again with request_secret.', code: 'used-or-expired' });
            const result = await runCli(['exec', '--stdin', REF_A, ...node(RAN_SCRIPT)]);
            expect(result.code).to.equal(2);
            expect(result.stderr).to.equal('qaaq-secret: A secret ref was already used, expired, or belongs to another task. Request it again with request_secret.\n');
            expect(result.stdout).to.equal('');
        });

        it('exits 2 when the backend is unreachable or its answer lacks a ref', async () => {
            handler = respondJson(200, { values: {} });
            const missing = await runCli(['exec', '--stdin', REF_A, ...node(RAN_SCRIPT)]);
            expect(missing.code).to.equal(2);
            expect(missing.stderr).to.include('unexpected answer from the Qaap backend');
            const unreachable = await runCli(['exec', '--stdin', REF_A, ...node(RAN_SCRIPT)], { QAAP_VAULT_URL: 'http://127.0.0.1:9' });
            expect(unreachable.code).to.equal(2);
            expect(unreachable.stderr).to.include('qaaq-secret: request failed');
        });

        it('propagates the command exit code', async () => {
            handler = consumeAnswers({ [REF_A]: VALUE_A });
            const result = await runCli(['exec', '--stdin', REF_A, ...node('process.exit(7)')]);
            expect(result.code).to.equal(7);
        });

        it('exits 127 when the command does not exist', async () => {
            handler = consumeAnswers({ [REF_A]: VALUE_A });
            const result = await runCli(['exec', '--stdin', REF_A, '--', path.join(tmpDir, 'no-such-command')]);
            expect(result.code).to.equal(127);
            expect(result.stderr).to.include('could not start');
        });
    });

    describe('request and wait (end to end)', function (this: Mocha.Suite) {
        // `request` waits up to --max-wait (default 40 s); the tests use 1 s and the backend answers at once.
        this.timeout(15_000);
        const REQUEST_ID = '0123456789abcdef0123456789abcdef';
        const START = `${secretProtocol.QAAP_AGENT_SECRET_API_PATH}${secretProtocol.QAAP_AGENT_SECRET_ROUTES.start}`;
        const WAIT = `${secretProtocol.QAAP_AGENT_SECRET_API_PATH}${secretProtocol.QAAP_AGENT_SECRET_ROUTES.wait}`;
        const pendingAnswer = respondJson(200, { status: 'pending' });

        /** Parks requests: `request-start` answers a pending id; each `request-wait` takes the next answer (pending when none is left). */
        const parkedBackend = (waits: Handler[]): Handler => (req, res) => {
            if (received[received.length - 1].url === START) {
                respondJson(200, { status: 'pending', requestId: REQUEST_ID, expiresAt: Date.now() + 300_000 })(req, res);
                return;
            }
            (waits.shift() ?? pendingAnswer)(req, res);
        };
        const lastBody = (url: string): Received['body'] => [...received].reverse().find(entry => entry.url === url)!.body;

        beforeEach(() => {
            received = [];
        });

        it('prints the provided ref after a pending wait, and exits 0', async () => {
            handler = parkedBackend([pendingAnswer, respondJson(200, { status: 'provided', secretRef: REF_A, usage: 'USE IT' })]);
            const result = await runCli(['request', '--label', 'Sudo password', '--reason', 'Install the package']);
            expect(result.code).to.equal(0);
            expect(result.stderr).to.equal('');
            expect(JSON.parse(result.stdout)).to.deep.equal({ status: 'provided', secretRef: REF_A, usage: 'USE IT' });
            expect(lastBody(START)).to.deep.equal({ label: 'Sudo password', reason: 'Install the package' });
            const waits = received.filter(entry => entry.url === WAIT);
            expect(waits.map(entry => entry.body.requestId)).to.deep.equal([REQUEST_ID, REQUEST_ID]);
            expect(waits.every(entry => entry.header === TOKEN), 'the CLI token only').to.equal(true);
            expect(waits[0].body.waitSec).to.equal(mod.SECRET_WAIT_MAX_SEC);
        });

        it('lists one field per --field (a :plain field is not secret) and prints one ref per field', async () => {
            handler = parkedBackend([respondJson(200, { status: 'provided', secretRefs: { token: REF_A, email: REF_B }, usage: 'USE IT' })]);
            const result = await runCli([
                'request', '--label', 'Service login', '--reason', 'Sign in to the registry', '--placeholder', 'paste here',
                '--field', 'token:API token', '--field', 'email:Login email:plain', '--timeout', '120',
            ]);
            expect(result.code).to.equal(0);
            expect(JSON.parse(result.stdout)).to.deep.equal({ status: 'provided', secretRefs: { token: REF_A, email: REF_B }, usage: 'USE IT' });
            expect(lastBody(START)).to.deep.equal({
                label: 'Service login',
                reason: 'Sign in to the registry',
                placeholder: 'paste here',
                timeoutSec: 120,
                fields: [{ name: 'token', label: 'API token', secret: true }, { name: 'email', label: 'Login email', secret: false }],
            });
        });

        it('prints the pending answer with the next command and exits 3 when the user has not answered in time', async () => {
            handler = parkedBackend([]);
            const result = await runCli(['request', '--label', 'PIN', '--reason', 'Unlock the key', '--max-wait', '1']);
            expect(result.code).to.equal(mod.SECRET_EXIT_PENDING);
            expect(result.code).to.equal(3);
            expect(result.stderr).to.equal('');
            expect(JSON.parse(result.stdout)).to.deep.equal({ status: 'pending', requestId: REQUEST_ID, next: `qaaq-secret wait ${REQUEST_ID}` });
        });

        it('wait resumes a parked request: pending again within its max-wait, then the refs', async () => {
            handler = parkedBackend([pendingAnswer, respondJson(200, { status: 'provided', secretRef: REF_A, usage: 'USE IT' })]);
            const pending = await runCli(['wait', REQUEST_ID, '--max-wait', '1']);
            expect(pending.code).to.equal(3);
            expect(JSON.parse(pending.stdout)).to.deep.equal({ status: 'pending', requestId: REQUEST_ID, next: `qaaq-secret wait ${REQUEST_ID}` });
            const result = await runCli(['wait', REQUEST_ID]);
            expect(result.code).to.equal(0);
            expect(JSON.parse(result.stdout)).to.deep.equal({ status: 'provided', secretRef: REF_A, usage: 'USE IT' });
            const waits = received.filter(entry => entry.url === WAIT);
            expect(waits.length).to.equal(2);
            expect(waits[0].body.waitSec, 'the first block is cut to the remaining max-wait').to.equal(1);
        });

        it('exits 2 with the fixed message when the user cancelled, and prints no answer', async () => {
            handler = parkedBackend([respondJson(409, { error: 'The user cancelled the secret request.', code: 'cancelled' })]);
            const result = await runCli(['wait', REQUEST_ID]);
            expect(result.code).to.equal(2);
            expect(result.stderr).to.equal('qaaq-secret: The user cancelled the secret request.\n');
            expect(result.stdout).to.equal('');
        });

        it('tells the agent to request again, and does not retry, when the wait id is unknown or already delivered', async () => {
            handler = parkedBackend([respondJson(410, { error: 'used', code: 'used-or-expired' })]);
            const result = await runCli(['wait', REQUEST_ID]);
            expect(result.code).to.equal(2);
            expect(result.stderr).to.equal('qaaq-secret: The secret request is unknown, was already delivered, or expired. Run qaaq-secret request again.\n');
            expect(received.filter(entry => entry.url === WAIT)).to.have.length(1);
        });

        it('exits 2 with the backend message when the task already has too many requests waiting', async () => {
            handler = respondJson(429, { error: 'Too many secret requests are already waiting for the user.', code: 'too-many' });
            const result = await runCli(['request', '--label', 'L', '--reason', 'R']);
            expect(result.code).to.equal(2);
            expect(result.stderr).to.equal('qaaq-secret: Too many secret requests are already waiting for the user.\n');
        });

        it('exits 2 when the backend answer carries no valid ref', async () => {
            handler = parkedBackend([respondJson(200, { status: 'provided', secretRef: 'not-a-ref', usage: 'USE IT' })]);
            const result = await runCli(['wait', REQUEST_ID]);
            expect(result.code).to.equal(2);
            expect(result.stderr).to.include('unexpected answer from the Qaap backend');
        });

        it('exits 2 for bad request and wait arguments without calling the backend', async () => {
            const before = received.length;
            const rejected: string[][] = [
                ['request', '--reason', 'R'],                                                    // no label
                ['request', '--label', 'L'],                                                     // no reason
                ['request', '--label', 'L', '--reason', 'R', '--field', 'Bad-Name:Label'],       // bad name
                ['request', '--label', 'L', '--reason', 'R', '--field', 'token'],                // no label part
                ['request', '--label', 'L', '--reason', 'R', '--field', 'a:X', '--field', 'a:Y'], // duplicate name
                ['request', '--label', 'L', '--reason', 'R', '--max-wait', '0'],
                ['request', '--label', 'L', '--reason', 'R', '--timeout', '1.5'],
                ['request', '--label', 'L', '--reason', 'R', '--label', 'M'],                    // given twice
                ['request', '--label', 'L', '--reason', 'R', '--bogus'],
                ['request', '--label', 'L', '--reason', 'R', '--max-wait'],                      // no value
                ['wait', 'not-an-id'],
                ['wait'],
                ['wait', REQUEST_ID, '--bogus'],
            ];
            for (const argv of rejected) {
                const result = await runCli(argv);
                expect(result.code, JSON.stringify(argv)).to.equal(2);
                expect(result.stdout, JSON.stringify(argv)).to.equal('');
            }
            expect(received.length).to.equal(before);
        });

        it('never echoes an argument in an error', async () => {
            const pasted = 'PASTED-VALUE-XYZ';
            const rejected: string[][] = [
                ['request', '--label', 'L', '--reason', 'R', '--field', pasted],
                ['request', '--label', 'L', '--reason', 'R', '--bogus', pasted],
                ['request', '--label', 'L', '--reason', 'R', '--max-wait', pasted],
                ['wait', pasted],
                ['wait', REQUEST_ID, pasted],
            ];
            for (const argv of rejected) {
                const result = await runCli(argv);
                expect(result.code, JSON.stringify(argv)).to.equal(2);
                expect(result.stderr).to.not.include(pasted);
            }
        });
    });

    describe('staging for a turn', () => {

        it('stages the CLI, its token file and a private file directory, and removes them with the task', () => {
            const taskId = `secret-cli-stage-${Date.now()}`;
            const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
            const staged = applyQaapSecretCli(env, taskId, { url: 'http://127.0.0.1:4873', token: 'tok-secret-123' }, undefined);
            expect(staged).to.not.equal(undefined);
            expect(env.QAAP_VAULT_URL).to.equal('http://127.0.0.1:4873');
            expect(env.QAAP_VAULT_TOKEN_FILE).to.equal(staged!.tokenFile);
            expect(env.QAAP_VAULT_FILE_DIR).to.equal(staged!.fileDir);
            expect(env.PATH?.startsWith(staged!.binDir)).to.equal(true);
            expect(fs.readFileSync(staged!.tokenFile, 'utf8')).to.equal('tok-secret-123');
            expect(fs.existsSync(path.join(staged!.binDir, process.platform === 'win32' ? 'qaaq-secret.cmd' : 'qaaq-secret'))).to.equal(true);
            expect(fs.statSync(staged!.fileDir).isDirectory()).to.equal(true);
            if (process.platform !== 'win32') {
                expect(fs.statSync(path.join(staged!.binDir, 'qaaq-secret')).mode & 0o777).to.equal(0o700);
            }
            releaseQaapDelegationMcpConfigFile(taskId);
            expect(fs.existsSync(staged!.binDir)).to.equal(false);
            expect(fs.existsSync(staged!.tokenFile)).to.equal(false);
            expect(fs.existsSync(staged!.fileDir)).to.equal(false);
        });
    });
});
