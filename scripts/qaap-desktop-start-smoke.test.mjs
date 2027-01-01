// Tests of scripts/qaap-desktop-start-smoke.mjs: its pure parts, and the whole check against a fake app.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { after, describe, it } from 'node:test';
import {
    appArguments,
    appProcessIds,
    backendPortOf,
    findMainWindowUrl,
    isolatedEnvironment,
    lastLines,
    parseArguments,
    reportsStartupFailure,
    runSmoke,
    windowsKillCommands,
} from './qaap-desktop-start-smoke.mjs';

const folders = [];
after(async () => {
    await Promise.all(folders.map(folder => rm(folder, { recursive: true, force: true })));
});

describe('qaap-desktop-start-smoke: pure parts', () => {

    it('finds the main window on the backend origin, and ignores other pages', () => {
        assert.equal(findMainWindowUrl([{ type: 'page', url: 'about:blank' }]), undefined);
        assert.equal(findMainWindowUrl([{ type: 'service_worker', url: 'http://localhost:4000/' }]), undefined);
        assert.equal(findMainWindowUrl([{ type: 'page', url: 'http://localhost:4000/?port=4000' }]), 'http://localhost:4000/?port=4000');
        assert.equal(findMainWindowUrl([{ type: 'page', url: 'https://example.test/' }, { type: 'page', url: 'http://localhost:4000/' }]), 'http://localhost:4000/');
        assert.equal(findMainWindowUrl(undefined), undefined);
    });

    it('reads the backend port from the main window URL only', () => {
        assert.equal(backendPortOf('http://localhost:43123/'), 43123);
        assert.equal(backendPortOf('http://localhost:43123/?port=43123'), 43123);
        assert.equal(backendPortOf('http://localhost:undefined/'), undefined);
        assert.equal(backendPortOf('file:///app/index.html'), undefined);
    });

    it('recognises the startup failure message in the app output', () => {
        assert.equal(reportsStartupFailure('Failed to start the backend (Failed to set cookie).'), true);
        assert.equal(reportsStartupFailure('Backend server: modules loaded'), false);
    });

    it('keeps the last lines of the output and drops empty ones', () => {
        assert.equal(lastLines('a\n\nb\nc\n', 2), 'b\nc');
        assert.equal(lastLines(''), '');
    });

    it('finds the app processes by their parent links and by the run\'s folder, also a re-parented backend', () => {
        const ps = [
            '  100     1 /Applications/Qaap.app/Contents/MacOS/Qaap --user-data-dir=/tmp/run-a/user-data',
            '  101   100 Qaap Helper --type=gpu --user-data-dir=/tmp/run-a/user-data',
            '  102   101 sub-helper',
            '  200     1 Qaap Helper backend/main.js --user-data-dir=/tmp/run-a/user-data',
            '  201   200 ipc-bootstrap',
            '  300     1 unrelated --user-data-dir=/tmp/run-b/user-data',
            '  999   100 this-script --user-data-dir=/tmp/run-a/user-data',
        ].join('\n');
        assert.deepEqual(appProcessIds(ps, 100, '/tmp/run-a/user-data', 999).sort((a, b) => a - b), [100, 101, 102, 200, 201]);
    });

    it('kills the run\'s tree with taskkill and then every process with the run\'s folder on Windows', () => {
        const [tree, byFolder] = windowsKillCommands(4242, "C:\\Temp\\it's");
        assert.deepEqual(tree, { command: 'taskkill', args: ['/pid', '4242', '/T', '/F'] });
        assert.equal(byFolder.command, 'powershell');
        assert.match(byFolder.args[2], /\[WildcardPattern\]::Escape\('C:\\Temp\\it''s'\)/);
    });

    it('excludes the PowerShell query itself and the smoke process from the Windows folder kill', () => {
        const [, byFolder] = windowsKillCommands(4242, 'C:\\Temp\\run', 777);
        assert.match(byFolder.args[2], /\$_\.ProcessId -ne \$PID -and \$_\.ProcessId -ne 777 -and/);
    });

    it('does not taskkill or match an undefined pid when the app never started', () => {
        const commands = windowsKillCommands(undefined, 'C:\\Temp\\run', 777);
        assert.equal(commands.length, 1);
        assert.equal(commands[0].command, 'powershell');
        assert.equal(appProcessIds('  100     1 Qaap --user-data-dir=/tmp/run-a\n', undefined, '/tmp/run-b', 999).length, 0);
    });

    it('starts the app with its own DevTools port and user-data folder, and --no-sandbox only when asked', () => {
        assert.deepEqual(appArguments({ cdpPort: 9222, userDataDir: '/tmp/ud', noSandbox: false }), ['--remote-debugging-port=9222', '--user-data-dir=/tmp/ud']);
        assert.deepEqual(appArguments({ cdpPort: 9222, userDataDir: '/tmp/ud', noSandbox: true }), ['--remote-debugging-port=9222', '--user-data-dir=/tmp/ud', '--no-sandbox']);
    });

    it('points every home and data folder into the temporary home, and drops the Node-only variables', () => {
        const env = isolatedEnvironment({ PATH: '/bin', HOME: '/Users/real', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--x' }, '/tmp/h');
        assert.equal(env.HOME, '/tmp/h');
        assert.equal(env.USERPROFILE, '/tmp/h');
        assert.equal(env.APPDATA, '/tmp/h/AppData/Roaming');
        assert.equal(env.XDG_CONFIG_HOME, '/tmp/h/.config');
        assert.equal(env.PATH, '/bin');
        assert.equal('ELECTRON_RUN_AS_NODE' in env, false);
        assert.equal('NODE_OPTIONS' in env, false);
    });

    it('parses the command line and rejects a missing executable or a bad timeout', () => {
        assert.deepEqual(parseArguments(['--executable', '/x/Qaap', '--no-sandbox']), { executable: '/x/Qaap', timeoutMs: 90000, noSandbox: true });
        assert.equal(parseArguments(['--executable', '/x', '--timeout-ms', '5000']).timeoutMs, 5000);
        assert.throws(() => parseArguments([]), /--executable/);
        assert.throws(() => parseArguments(['--executable', '/x', '--timeout-ms', 'soon']), /--timeout-ms/);
        assert.throws(() => parseArguments(['--executable', '/x', '--bogus']), /Unknown argument/);
    });
});

/** A fake app: opens the DevTools endpoint from its arguments and serves the backend page the mode asks for. */
async function fakeApp(mode) {
    const folder = await mkdtemp(join(tmpdir(), 'qaap-smoke-fake-'));
    folders.push(folder);
    const script = join(folder, 'fake-app.mjs');
    await writeFile(script, `#!${process.execPath}
import http from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const mode = ${JSON.stringify(mode)};
const cdpArgument = process.argv.find(argument => argument.startsWith('--remote-debugging-port='));
const cdpPort = Number(cdpArgument.split('=')[1]);
if (mode === 'exit') {
    process.exit(3);
}
if (mode === 'startup-failure') {
    console.error('Failed to start the backend (Failed to set cookie).');
}
if (mode === 'orphan') {
    // Like the app's backend: its own process group, and it outlives this process.
    const userData = process.argv.find(argument => argument.startsWith('--user-data-dir='));
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', userData], { detached: true, stdio: 'ignore' });
    grandchild.unref();
    writeFileSync(process.env.SMOKE_TEST_PID_FILE, String(grandchild.pid));
}
const backend = http.createServer((request, response) => {
    response.writeHead(mode === 'no-200' ? 500 : 200);
    response.end('ok');
});
backend.listen(0, 'localhost', () => {
    const { port } = backend.address();
    http.createServer((request, response) => {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify([{ type: 'page', url: mode === 'blank' ? 'about:blank' : 'http://localhost:' + port + '/' }]));
    }).listen(cdpPort, '127.0.0.1');
});
setInterval(() => {}, 1000);
`);
    await chmod(script, 0o755);
    return script;
}

describe('qaap-desktop-start-smoke: the check against a fake app', () => {

    it('passes when the main window loads from the backend and answers 200', async () => {
        const executable = await fakeApp('ok');
        const result = await runSmoke({ executable, timeoutMs: 30000, spawnSyncFn: () => ({}) });
        assert.equal(result.passed, true, result.reason);
        assert.match(result.url, /^http:\/\/localhost:\d+\/$/);
    });

    it('fails at once when the app reports the startup failure', async () => {
        const executable = await fakeApp('startup-failure');
        const result = await runSmoke({ executable, timeoutMs: 30000, spawnSyncFn: () => ({}) });
        assert.equal(result.passed, false);
        assert.match(result.reason, /Failed to start the backend/);
    });

    it('fails on an early exit with the exit code', async () => {
        const executable = await fakeApp('exit');
        const result = await runSmoke({ executable, timeoutMs: 30000, spawnSyncFn: () => ({}) });
        assert.equal(result.passed, false);
        assert.match(result.reason, /exited early \(code 3/);
    });

    it('starts an executable given relative to the caller\'s working directory, not the temporary folder', async () => {
        const executable = await fakeApp('ok');
        const relativePath = relative(process.cwd(), executable);
        assert.equal(isAbsolute(relativePath), false, 'the test needs a relative path');
        const result = await runSmoke({ executable: relativePath, timeoutMs: 30000, spawnSyncFn: () => ({}) });
        assert.equal(result.passed, true, result.reason);
    });

    it('reports a missing executable as a failure with the reason, and deletes its temporary folder', async () => {
        const missing = join(tmpdir(), `qaap-smoke-missing-${process.pid}`, 'Qaap');
        const result = await runSmoke({ executable: missing, timeoutMs: 30000, spawnSyncFn: () => ({}) });
        assert.equal(result.passed, false);
        assert.match(result.reason, /could not be started/);
        assert.match(result.reason, /ENOENT/);
        assert.equal(existsSync(result.tempDir), false, `${result.tempDir} was left behind`);
    });

    it('reports a missing relative executable as a failure too', async () => {
        const result = await runSmoke({ executable: join('no-such-folder', 'Qaap'), timeoutMs: 30000, spawnSyncFn: () => ({}) });
        assert.equal(result.passed, false);
        assert.match(result.reason, /could not be started/);
        assert.equal(existsSync(result.tempDir), false, `${result.tempDir} was left behind`);
    });

    it('fails on the timeout when the backend page does not answer 200', async () => {
        const executable = await fakeApp('no-200');
        const result = await runSmoke({ executable, timeoutMs: 3000, spawnSyncFn: () => ({}) });
        assert.equal(result.passed, false);
        assert.match(result.reason, /timed out after 3000 ms/);
    });

    it('kills a process that left the app\'s process group, found by the run\'s folder', { skip: process.platform === 'win32' }, async () => {
        const folder = await mkdtemp(join(tmpdir(), 'qaap-smoke-pid-'));
        folders.push(folder);
        const pidFile = join(folder, 'grandchild.pid');
        process.env.SMOKE_TEST_PID_FILE = pidFile;
        try {
            const executable = await fakeApp('orphan');
            const result = await runSmoke({ executable, timeoutMs: 30000 });
            assert.equal(result.passed, true, result.reason);
            const pid = Number(await readFile(pidFile, 'utf8'));
            let alive = true;
            for (let attempt = 0; attempt < 20 && alive; attempt++) {
                try {
                    process.kill(pid, 0);
                    await new Promise(resolve => setTimeout(resolve, 250));
                } catch {
                    alive = false;
                }
            }
            assert.equal(alive, false, `process ${pid} outlived the check`);
        } finally {
            delete process.env.SMOKE_TEST_PID_FILE;
        }
    });
});
