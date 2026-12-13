// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QAAP_PLUGIN_HOST_GIT_DIR, QaapTenantPluginHostEnvironment } from './qaap-tenant-plugin-host-environment';

class TestPluginHostEnvironment extends QaapTenantPluginHostEnvironment {
    backendRoot = true;
    problem: string | undefined = undefined;
    protected override isBackendRoot(): boolean {
        return this.backendRoot;
    }
    protected override wrapperProblem(): string | undefined {
        return this.problem;
    }
    realWrapperProblem(directory: string): string | undefined {
        return super.wrapperProblem(directory);
    }
}

const WRAPPER = path.resolve(__dirname, '../../resources/qaap-plugin-host-git.sh');

const hostEnv = (): NodeJS.ProcessEnv => ({
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/home/theia',
    LANG: 'C.UTF-8',
    HTTP_PROXY: 'http://qaap-egress:3128',
    THEIA_PLUGINS_DIR: '/app/plugins',
    QAAP_AGENT_UID: '1001',
    QAAP_AGENT_GID: '1001',
    QAAP_TENANT_LOGIN: 'alice',
    QAAP_TENANT_BACKEND_SECRET: 'tenant-secret',
    QAAP_SECRETS_KEYS: 'k1:abc',
    QAAP_GITHUB_CLIENT_SECRET: 'gh-app-secret',
    QAAP_VAPID_PRIVATE_KEY: 'vapid',
    QAAP_TASK_TOKEN: 'helper-token',
    GITHUB_TOKEN: 'ghp_x',
    GH_TOKEN: 'ghp_y',
    OPENAI_API_KEY: 'sk-x',
    NPM_CONFIG_PASSWORD: 'pw',
});

describe('QaapTenantPluginHostEnvironment', () => {
    const saved = { mode: process.env.QAAP_TENANT_BACKEND_MODE, desktop: process.env.QAAP_DESKTOP };
    let savedError: typeof console.error;
    let errors: string[];

    beforeEach(() => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        delete process.env.QAAP_DESKTOP;
        savedError = console.error;
        errors = [];
        console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    });

    afterEach(() => {
        console.error = savedError;
        for (const [key, value] of [['QAAP_TENANT_BACKEND_MODE', saved.mode], ['QAAP_DESKTOP', saved.desktop]] as const) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    it('puts the git wrapper first on PATH and strips every backend secret and credential on a root tenant backend', () => {
        const env = hostEnv();
        new TestPluginHostEnvironment().process(env);
        expect(env.PATH).to.equal(`${QAAP_PLUGIN_HOST_GIT_DIR}:/usr/local/bin:/usr/bin:/bin`);
        for (const key of [
            'QAAP_TENANT_BACKEND_SECRET', 'QAAP_SECRETS_KEYS', 'QAAP_GITHUB_CLIENT_SECRET', 'QAAP_VAPID_PRIVATE_KEY',
            'QAAP_TASK_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'OPENAI_API_KEY', 'NPM_CONFIG_PASSWORD',
        ]) {
            expect(env, key).not.to.have.property(key);
        }
        // What extensions and the wrapper need stays.
        expect(env).to.include({
            HOME: '/home/theia', LANG: 'C.UTF-8', HTTP_PROXY: 'http://qaap-egress:3128', THEIA_PLUGINS_DIR: '/app/plugins',
            QAAP_AGENT_UID: '1001', QAAP_AGENT_GID: '1001', QAAP_TENANT_LOGIN: 'alice',
        });
        expect(errors).to.deep.equal([]);
    });

    it('adds the wrapper directory once, even when the plugin host env is processed again', () => {
        const env = hostEnv();
        const contribution = new TestPluginHostEnvironment();
        contribution.process(env);
        contribution.process(env);
        expect(env.PATH!.split(':').filter(entry => entry === QAAP_PLUGIN_HOST_GIT_DIR)).to.have.length(1);
        expect(env.PATH!.startsWith(`${QAAP_PLUGIN_HOST_GIT_DIR}:`)).to.equal(true);
    });

    it('changes nothing outside a root per-tenant backend: non-root, local or control plane, desktop', () => {
        const nonRoot = new TestPluginHostEnvironment();
        nonRoot.backendRoot = false;
        let env = hostEnv();
        nonRoot.process(env);
        expect(env).to.deep.equal(hostEnv());

        process.env.QAAP_TENANT_BACKEND_MODE = '0';
        env = hostEnv();
        new TestPluginHostEnvironment().process(env);
        expect(env).to.deep.equal(hostEnv());

        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_DESKTOP = '1';
        env = hostEnv();
        new TestPluginHostEnvironment().process(env);
        expect(env).to.deep.equal(hostEnv());
    });

    it('without a trustworthy wrapper, keeps PATH and switches hooks and fsmonitor off, ignoring the system safe.directory', () => {
        const contribution = new TestPluginHostEnvironment();
        contribution.problem = 'ENOENT';
        const env: NodeJS.ProcessEnv = { ...hostEnv(), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.quotepath', GIT_CONFIG_VALUE_0: 'false' };
        contribution.process(env);
        expect(env.PATH).to.equal('/usr/local/bin:/usr/bin:/bin');
        expect(env).to.include({
            GIT_CONFIG_COUNT: '3',
            GIT_CONFIG_KEY_0: 'core.quotepath',
            GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null',
            GIT_CONFIG_KEY_2: 'core.fsmonitor', GIT_CONFIG_VALUE_2: 'false',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_TERMINAL_PROMPT: '0',
        });
        expect(env).not.to.have.property('QAAP_TENANT_BACKEND_SECRET');
        expect(errors).to.have.length(1);
        expect(errors[0]).to.include('plugin host git would run as the tenant backend').and.to.include('ENOENT');
    });

    it('does not trust a wrapper directory that is missing or writable by others', function (): void {
        if (process.platform === 'win32' || typeof process.getuid !== 'function') {
            this.skip();
        }
        const contribution = new TestPluginHostEnvironment();
        expect(contribution.realWrapperProblem(path.join(os.tmpdir(), 'qaap-no-such-plugin-host-bin'))).to.match(/ENOENT/);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-plugin-host-bin-'));
        try {
            fs.copyFileSync(WRAPPER, path.join(dir, 'git'));
            fs.chmodSync(path.join(dir, 'git'), 0o777);
            // Owned by the test user (not root) and world-writable: refused either way.
            expect(contribution.realWrapperProblem(dir)).to.include('not root-owned and protected from writes');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    describe('the git wrapper script', () => {
        let dir: string;

        beforeEach(function (): void {
            if (process.platform === 'win32') {
                this.skip();
            }
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-plugin-host-git-'));
        });

        afterEach(() => {
            if (dir) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });

        const run = (script: string, env: NodeJS.ProcessEnv, args: string[] = ['status']): ReturnType<typeof spawnSync> =>
            spawnSync('/bin/sh', [script, ...args], { env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });

        it('refuses to run git as the backend when the agent uid is missing, root or not a number', () => {
            for (const uid of [undefined, '', '0', '00', 'root', '1001; id']) {
                const result = run(WRAPPER, uid === undefined ? {} : { QAAP_AGENT_UID: uid });
                expect(result.status, `uid ${uid}`).to.equal(128);
                expect(result.stderr, `uid ${uid}`).to.include('refusing to run git as the tenant backend');
                expect(result.stdout, `uid ${uid}`).to.equal('');
            }
            const rootGroup = run(WRAPPER, { QAAP_AGENT_UID: '1001', QAAP_AGENT_GID: '0' });
            expect(rootGroup.status).to.equal(128);
            expect(rootGroup.stderr).to.include('QAAP_AGENT_GID');
        });

        it('execs the real git through setpriv as the agent uid, with safe.directory, no prompts and no backend secrets', () => {
            const record = path.join(dir, 'record');
            const fakeSetpriv = path.join(dir, 'setpriv');
            const fakeGit = path.join(dir, 'git');
            const recordArgsAndEnv = '{ printf \'%s\\n\' "$@"; echo "SECRET=${QAAP_TENANT_BACKEND_SECRET-unset}"; echo "PROMPT=$GIT_TERMINAL_PROMPT"; }';
            fs.writeFileSync(fakeSetpriv, `#!/bin/sh\n${recordArgsAndEnv} > '${record}'\n`, { mode: 0o755 });
            fs.writeFileSync(fakeGit, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            const script = path.join(dir, 'wrapper.sh');
            fs.writeFileSync(script, fs.readFileSync(WRAPPER, 'utf8')
                .replace('setpriv=/usr/bin/setpriv', `setpriv='${fakeSetpriv}'`)
                .replace('git=/usr/local/bin/git', `git='${fakeGit}'`));
            const result = run(script, { QAAP_AGENT_UID: '1001', QAAP_AGENT_GID: '1002', QAAP_TENANT_BACKEND_SECRET: 's' }, ['-c', 'core.quotepath=false', 'status', '-z']);
            expect(result.status, String(result.stderr)).to.equal(0);
            expect(fs.readFileSync(record, 'utf8').trim().split('\n')).to.deep.equal([
                '--reuid', '1001', '--regid', '1002', '--clear-groups', '--',
                fakeGit, '-c', 'safe.directory=*', '-c', 'core.quotepath=false', 'status', '-z',
                'SECRET=unset',
                'PROMPT=0',
            ]);
        });

        it('uses the agent uid as the group when no agent gid is set', () => {
            const record = path.join(dir, 'record');
            const fakeSetpriv = path.join(dir, 'setpriv');
            fs.writeFileSync(fakeSetpriv, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n`, { mode: 0o755 });
            fs.writeFileSync(path.join(dir, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            const script = path.join(dir, 'wrapper.sh');
            fs.writeFileSync(script, fs.readFileSync(WRAPPER, 'utf8')
                .replace('setpriv=/usr/bin/setpriv', `setpriv='${fakeSetpriv}'`)
                .replace('git=/usr/local/bin/git', `git='${path.join(dir, 'git')}'`));
            expect(run(script, { QAAP_AGENT_UID: '1001' }).status).to.equal(0);
            expect(fs.readFileSync(record, 'utf8').split('\n').slice(0, 4)).to.deep.equal(['--reuid', '1001', '--regid', '1001']);
        });

        describe('IDE push guidance', () => {
            const pushMessage = 'pushing from the IDE is not available on Qaaq';

            /** A wrapper whose setpriv records that it was asked to run git; a refused push never reaches it. */
            const recordingWrapper = (): { script: string; record: string } => {
                const record = path.join(dir, 'record');
                const fakeSetpriv = path.join(dir, 'setpriv');
                const fakeGit = path.join(dir, 'git');
                fs.writeFileSync(fakeSetpriv, `#!/bin/sh\nprintf '%s\\n' "$@" > '${record}'\n`, { mode: 0o755 });
                fs.writeFileSync(fakeGit, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
                const script = path.join(dir, 'wrapper.sh');
                fs.writeFileSync(script, fs.readFileSync(WRAPPER, 'utf8')
                    .replace('setpriv=/usr/bin/setpriv', `setpriv='${fakeSetpriv}'`)
                    .replace('git=/usr/local/bin/git', `git='${fakeGit}'`));
                return { script, record };
            };

            it('refuses a push to a remote with the Qaaq message, without running git', () => {
                for (const args of [['push', 'origin', 'main'], ['-c', 'core.quotepath=false', 'push', '--set-upstream', 'origin', 'x'], ['push']]) {
                    const { script, record } = recordingWrapper();
                    const result = run(script, { QAAP_AGENT_UID: '1001' }, args);
                    expect(result.status, args.join(' ')).to.equal(128);
                    expect(result.stderr, args.join(' ')).to.include(pushMessage).and.to.include('"Push & create PR"').and.to.include('qaaq-git push');
                    // Not a git failure that vscode.git would map to its generic authentication dialog.
                    expect(result.stderr, args.join(' ')).not.to.match(/Authentication failed|could not read Username|terminal prompts disabled|^(fatal|error):/m);
                    expect(result.stdout, args.join(' ')).to.equal('');
                    expect(fs.existsSync(record), args.join(' ')).to.equal(false);
                    fs.rmSync(record, { force: true });
                }
            });

            it('passes a push to a local destination through to git', () => {
                for (const args of [['push', '/tmp/some-local-remote', 'main'], ['push', './remote', 'main'], ['push', '../remote', 'main'], ['push', 'file:///tmp/r', 'main']]) {
                    const { script, record } = recordingWrapper();
                    const result = run(script, { QAAP_AGENT_UID: '1001' }, args);
                    expect(result.status, args.join(' ')).to.equal(0);
                    expect(fs.readFileSync(record, 'utf8'), args.join(' ')).to.include(args[1]);
                }
            });

            it('passes other subcommands through to git, including a directory named push after -C', () => {
                for (const args of [['status'], ['fetch', 'origin'], ['-C', 'push', 'status']]) {
                    const { script, record } = recordingWrapper();
                    const result = run(script, { QAAP_AGENT_UID: '1001' }, args);
                    expect(result.status, args.join(' ')).to.equal(0);
                    expect(fs.existsSync(record), args.join(' ')).to.equal(true);
                }
            });
        });
    });
});
