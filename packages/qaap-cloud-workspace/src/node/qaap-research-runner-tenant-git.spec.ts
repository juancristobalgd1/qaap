// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapResearchRunner } from './qaap-research-runner';
import type { QaapResearchRunnerContext } from './qaap-research-runner-context';
import { runGitExtracted } from './qaap-research-runner-streaming2';

/**
 * Research bookkeeping commits (`checkout -B`, `add -A`, `commit`) in the goal's repository. A per-tenant backend
 * is uid 0 in its container without CAP_DAC_OVERRIDE and the repository is agent-writable, so this git must run as
 * the agent uid through the tenant wrapper, as on a hosted platform; local development keeps running it in-process.
 */
describe('qaap-research-runner git placement', function (): void {
    this.timeout(20_000);

    const managedEnv = ['QAAP_TENANT_BACKEND_MODE', 'QAAP_CLOUD_MODE', 'NODE_ENV'] as const;
    let savedEnv: Partial<Record<typeof managedEnv[number], string | undefined>>;
    let repo: string;
    let wrapped: Array<{ cwd: string; args: readonly string[] }>;

    /** The tenant wrapper: records the argv the agent uid would run and hands back plain git. */
    const ctx = {
        tenantSpawn: {
            wrapGitForTenant: (cwd: string, args: readonly string[]) => {
                wrapped.push({ cwd, args });
                return { file: 'git', args: ['-C', cwd, ...args] };
            },
            resolveProcessEnv: (_cwd: string, base: NodeJS.ProcessEnv) => base,
        },
    } as unknown as QaapResearchRunnerContext;

    beforeEach(() => {
        savedEnv = {};
        for (const key of managedEnv) {
            savedEnv[key] = process.env[key];
        }
        process.env.QAAP_CLOUD_MODE = 'local';
        process.env.NODE_ENV = 'development';
        delete process.env.QAAP_TENANT_BACKEND_MODE;
        wrapped = [];
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-research-git-'));
        execFileSync('git', ['init', '-q'], { cwd: repo });
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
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

    it('runs through the tenant wrapper in a per-tenant backend', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const result = runGitExtracted(ctx, repo, ['rev-parse', '--is-inside-work-tree']);
        expect(result).to.deep.equal({ stdout: 'true', ok: true });
        expect(wrapped).to.deep.equal([{ cwd: repo, args: ['-c', 'core.fsmonitor=false', 'rev-parse', '--is-inside-work-tree'] }]);
    });

    it('fails closed in a per-tenant backend without a tenant wrapper', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const result = runGitExtracted({} as QaapResearchRunnerContext, repo, ['rev-parse', '--is-inside-work-tree']);
        expect(result).to.deep.equal({ stdout: '', ok: false });
    });

    it('keeps running git in-process in local development', () => {
        const result = runGitExtracted(ctx, repo, ['rev-parse', '--is-inside-work-tree']);
        expect(result).to.deep.equal({ stdout: 'true', ok: true });
        expect(wrapped).to.deep.equal([]);
    });

    it('starts a goal loop only after the tenant worker is prepared in a per-tenant backend', async () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const events: string[] = [];
        let prepared: () => void = () => undefined;
        const runner = Object.create(QaapResearchRunner.prototype) as QaapResearchRunner;
        Object.assign(runner, {
            tenantSpawn: { prepareTenantIsolationAsync: (cwd: string) => new Promise<void>(resolve => { events.push(`prepare ${cwd}`); prepared = resolve; }) },
            ensureLoop: (goalId: string) => { events.push(`loop ${goalId}`); },
        });
        runner.start({ id: 'g1', cwd: repo } as Parameters<QaapResearchRunner['start']>[0]);
        expect(events).to.deep.equal([`prepare ${repo}`]);
        prepared();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(events).to.deep.equal([`prepare ${repo}`, 'loop g1']);
    });
});
