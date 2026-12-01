// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapJobFunctionContext, QaapJobFunctionDefinition, QaapJobFunctionRegistry } from './qaap-job-function-registry';
import { QAAP_WORKFLOW_GIT_DIFF_FUNCTION, QAAP_WORKFLOW_VERIFY_FUNCTION, QaapWorkflowJobFunctions } from './qaap-workflow-job-functions';

interface QaapSpawnRecord {
    readonly file: string;
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
}

function definitionsOf(contribution: QaapWorkflowJobFunctions): Map<string, QaapJobFunctionDefinition> {
    const definitions = new Map<string, QaapJobFunctionDefinition>();
    const registry = Object.create(QaapJobFunctionRegistry.prototype) as QaapJobFunctionRegistry;
    Object.assign(registry, { definitions });
    contribution.registerFunctions(registry);
    return definitions;
}

function jobContext(cwd: string): QaapJobFunctionContext {
    return {
        jobId: 'job', cwd, signal: new AbortController().signal,
        emitOutput: () => undefined,
        resolveWorkspacePath: async relativePath => path.join(cwd, relativePath),
    };
}

/**
 * A per-tenant backend runs with NODE_ENV=development and QAAP_CLOUD_MODE=local, so it is not "hosted", yet it
 * is uid 0 in its container: npm scripts and git over the agent-writable repository must go through the tenant
 * executor (agent uid), never run as the backend with its environment.
 */
describe('QaapWorkflowJobFunctions process placement', function (): void {
    this.timeout(20_000);

    const managedEnv = ['QAAP_TENANT_BACKEND_MODE', 'QAAP_CLOUD_MODE', 'NODE_ENV', 'QAAP_TENANT_BACKEND_SECRET'] as const;
    let savedEnv: Partial<Record<typeof managedEnv[number], string | undefined>>;
    let repo: string;
    let spawned: QaapSpawnRecord[];
    let contribution: QaapWorkflowJobFunctions;

    const tenantSpawn = {
        spawnArgvPreparedAsync: async (file: string, args: readonly string[], options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ('pipe' | 'ignore')[] }) => {
            spawned.push({ file, args, env: options.env });
            return spawn(file, [...args], { cwd: options.cwd, env: options.env, stdio: options.stdio });
        },
        resolveProcessEnv: (_cwd: string, base: NodeJS.ProcessEnv) => base,
    };

    beforeEach(() => {
        savedEnv = {};
        for (const key of managedEnv) {
            savedEnv[key] = process.env[key];
        }
        process.env.QAAP_CLOUD_MODE = 'local';
        process.env.NODE_ENV = 'development';
        process.env.QAAP_TENANT_BACKEND_SECRET = 'backend-only-secret';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        spawned = [];
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-workflow-tenant-'));
        execFileSync('git', ['init', '-q'], { cwd: repo });
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
        fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
        execFileSync('git', ['add', 'a.txt'], { cwd: repo });
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'a'], { cwd: repo });
        fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
        contribution = new QaapWorkflowJobFunctions();
        (contribution as unknown as { tenantSpawn: unknown }).tenantSpawn = tenantSpawn;
    });

    afterEach(() => {
        for (const key of managedEnv) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
        fs.rmSync(repo, { recursive: true, force: true });
    });

    /** A `diff.external` driver in the repo config: a command the repository chose. */
    function plantExternalDiff(): string {
        const marker = path.join(repo, '.git', 'ext-diff-ran');
        const script = path.join(repo, '.git', 'ext-diff.sh');
        fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
        execFileSync('git', ['config', 'diff.external', script], { cwd: repo });
        return marker;
    }

    it('runs workflow git through the tenant executor in a per-tenant backend', async () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const result = await definitionsOf(contribution).get(QAAP_WORKFLOW_GIT_DIFF_FUNCTION)!.execute(jobContext(repo), {}) as { diff: string };
        expect(result.diff).to.contain('+two');
        expect(spawned.map(entry => entry.file)).to.deep.equal(['git', 'git']);
        expect(spawned[0].args).to.include.members(['--no-ext-diff', '--no-textconv']);
        expect(spawned[0].env.QAAP_TENANT_BACKEND_SECRET).to.equal(undefined);
    });

    it('runs npm verification through the tenant executor in a per-tenant backend', async function (): Promise<void> {
        if (process.platform === 'win32') {
            // Tenant backends are Linux-only; Windows cannot spawn the `npm` shim without a shell.
            this.skip();
        }
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }));
        const result = await definitionsOf(contribution).get(QAAP_WORKFLOW_VERIFY_FUNCTION)!.execute(jobContext(repo), { script: 'test' }) as { outcome: string };
        expect(result.outcome).to.equal('success');
        expect(spawned).to.have.lengthOf(1);
        expect(spawned[0].file).to.equal('npm');
        expect(spawned[0].args).to.deep.equal(['run', 'test']);
        expect(spawned[0].env.QAAP_TENANT_BACKEND_SECRET).to.equal(undefined);
    });

    it('keeps running git locally outside a tenant backend, without repository diff drivers', async () => {
        const marker = plantExternalDiff();
        const result = await definitionsOf(contribution).get(QAAP_WORKFLOW_GIT_DIFF_FUNCTION)!.execute(jobContext(repo), {}) as { diff: string };
        expect(spawned).to.deep.equal([]);
        expect(result.diff).to.contain('+two');
        expect(fs.existsSync(marker), 'diff.external must not run').to.equal(false);
    });

    it('keeps local npm verification local but strips backend-only secrets from its environment', async function (): Promise<void> {
        if (process.platform === 'win32') {
            // The script quotes a POSIX path into `node -e`; on Windows the backslashes break it.
            this.skip();
        }
        const dump = path.join(repo, 'env.json');
        fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
            name: 'x', version: '1.0.0',
            scripts: { test: `node -e "require('fs').writeFileSync('${dump}', JSON.stringify(process.env))"` },
        }));
        const result = await definitionsOf(contribution).get(QAAP_WORKFLOW_VERIFY_FUNCTION)!.execute(jobContext(repo), { script: 'test' }) as { outcome: string };
        expect(result.outcome).to.equal('success');
        expect(spawned).to.deep.equal([]);
        const env = JSON.parse(fs.readFileSync(dump, 'utf8')) as NodeJS.ProcessEnv;
        expect(env.QAAP_TENANT_BACKEND_SECRET).to.equal(undefined);
    });

    it('refuses a base ref that would parse as a git option', () => {
        const definition = definitionsOf(contribution).get(QAAP_WORKFLOW_GIT_DIFF_FUNCTION)!;
        expect(() => definition.normalizeInput!({ baseRef: '--output=/tmp/x' })).to.throw();
        expect(() => definition.normalizeInput!({ baseRef: '-Oorder' })).to.throw();
        expect(definition.normalizeInput!({ baseRef: 'origin/main' })).to.deep.equal({ baseRef: 'origin/main' });
    });
});
