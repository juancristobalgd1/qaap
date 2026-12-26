// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseArgs, waitFor } from './qaap-wait.mjs';

function logFile(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wait-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'build.log');
}

test('waits for a log that does not exist yet, then returns as soon as it matches', async t => {
    const file = logFile(t);
    setTimeout(() => fs.writeFileSync(file, 'step 1\n'), 50);
    setTimeout(() => fs.appendFileSync(file, 'Finished with 0 errors\n'), 150);
    const startedAt = Date.now();
    assert.equal(await waitFor(parseArgs(['--file', file, '--match', '^Finished']), 20), 'met');
    assert.ok(Date.now() - startedAt < 5000);
});

test('stops on the failure pattern and on the timeout', async t => {
    const file = logFile(t);
    fs.writeFileSync(file, 'ERROR: boom\n');
    assert.equal(await waitFor(parseArgs(['--file', file, '--match', 'Finished', '--fail', 'ERROR']), 20), 'failed');
    assert.equal(await waitFor(parseArgs(['--file', file, '--match', 'Finished', '--timeout', '0.1']), 20), 'timeout');
});

test('waits for a process to exit', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);
    assert.equal(await waitFor(parseArgs(['--exit', String(child.pid), '--timeout', '20']), 20), 'met');
});

test('waits for a server to answer without an error status', async t => {
    let ready = false;
    const server = http.createServer((_request, response) => { response.statusCode = ready ? 200 : 503; response.end('x'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    setTimeout(() => { ready = true; }, 100);
    assert.equal(await waitFor(parseArgs(['--url', `http://127.0.0.1:${server.address().port}/`, '--timeout', '20']), 20), 'met');
    assert.equal(ready, true);
});

test('rejects ambiguous or incomplete arguments', () => {
    for (const argv of [[], ['--file', 'a'], ['--url', 'x', '--exit', '1'], ['--url', 'x', '--fail', 'y'], ['--exit', 'abc'], ['--url'], ['--nope', '1'], ['--url', 'x', '--timeout', '0']]) {
        assert.throws(() => parseArgs(argv), Error, argv.join(' '));
    }
});
