// Tests of scripts/qaap-desktop-start-smoke.mjs: its pure parts, and the whole check against a fake app.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
    appArguments,
    backendPortOf,
    findMainWindowUrl,
    isolatedEnvironment,
    lastLines,
    parseArguments,
    reportsStartupFailure,
    runSmoke,
    treeKillPlan,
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

    it('kills the whole process group on POSIX and the tree with taskkill on Windows', () => {
        assert.deepEqual(treeKillPlan(4242, 'darwin'), { kind: 'group', target: -4242, signal: 'SIGKILL' });
        assert.deepEqual(treeKillPlan(4242, 'linux'), { kind: 'group', target: -4242, signal: 'SIGKILL' });
        assert.deepEqual(treeKillPlan(4242, 'win32'), { kind: 'taskkill', command: 'taskkill', args: ['/pid', '4242', '/T', '/F'] });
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
const mode = ${JSON.stringify(mode)};
const cdpArgument = process.argv.find(argument => argument.startsWith('--remote-debugging-port='));
const cdpPort = Number(cdpArgument.split('=')[1]);
if (mode === 'exit') {
    process.exit(3);
}
if (mode === 'startup-failure') {
    console.error('Failed to start the backend (Failed to set cookie).');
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

    it('fails on the timeout when the backend page does not answer 200', async () => {
        const executable = await fakeApp('no-200');
        const result = await runSmoke({ executable, timeoutMs: 3000, spawnSyncFn: () => ({}) });
        assert.equal(result.passed, false);
        assert.match(result.reason, /timed out after 3000 ms/);
    });
});
