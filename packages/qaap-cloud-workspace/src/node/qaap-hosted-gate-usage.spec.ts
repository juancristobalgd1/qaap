// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Guardrail: `isQaapHostedEnvironment()` (qaap-adapters) and its twin `isQaapHostedRuntime()` (qaap-cloud-workspace)
 * are FALSE inside a per-tenant backend, which runs with NODE_ENV=development and QAAP_CLOUD_MODE=local although it
 * is uid 0 in its container serving agent-writable repositories. A gate written with them silently drops the
 * protection there (prod, 1 Dec 2026: review git, workflow npm, GitHub clone/fetch and the worktree GC all ran as the
 * backend). Node code must use `isQaapHostedOrTenantBackendRuntime()` for identity, isolation and credential gates.
 *
 * A remaining use is allowed only when it is listed here with the exact number of uses and why the per-tenant
 * backend correctly takes the non-hosted branch. Adding a use, or removing one without updating the count, fails.
 */
const QAAP_HOSTED_ONLY_GATE_ALLOWLIST: Readonly<Record<string, { readonly count: number; readonly reason: string }>> = {
    // --- isQaapHostedEnvironment ---
    'qaap-cloud-workspace/src/node/qaap-agent-task-runner.ts': {
        count: 1,
        reason: 'Antigravity preview MCP falls back to the CLI only on a shared backend (one global mcp_config.json); a tenant backend has one owner.',
    },
    'qaap-cloud-workspace/src/node/qaap-agent-task-runner-timeline2.ts': {
        count: 3,
        reason: 'Antigravity settings/MCP config mutation guards for a shared backend (single-owner tenant: fine). requireSandbox for ACP turns: '
            + 'deliberately left hosted-only, see doc/qaap-acp-bridge.md; enabling it in tenants refuses ACP turns on the main checkout (no task sandbox there).',
    },
    'qaap-cloud-workspace/src/node/qaap-task-pull-request-service.ts': {
        count: 1,
        reason: 'Local e2e test mode also needs QAAP_SKIP_AUTH, which the orchestrator forces to false in tenant backends.',
    },
    'qaap-cloud-workspace/src/node/qaap-agent-preview-service.ts': {
        count: 2,
        reason: 'Desktop-only branches (isQaapDesktopRuntime && !hosted); a tenant backend is never a desktop runtime.',
    },
    'qaap-cloud-workspace/src/node/qaap-worktree-gc.ts': {
        count: 1,
        reason: 'Skips host-side prune only where worker paths are container paths (hosted Docker); a tenant backend prunes through the tenant executor.',
    },
    'qaap-cloud-workspace/src/node/qaap-harness-launch-overrides.ts': {
        count: 1,
        reason: 'Already ORed with isQaapTenantBackendMode.',
    },
    'qaap-shared-core/src/node/qaap-github-mcp-credential-resolver.ts': {
        count: 1,
        reason: 'Already ORed with isQaapTenantBackendMode.',
    },
    'qaap-shared-core/src/node/qaap-github-api.ts': {
        count: 1,
        reason: 'Local e2e API stub also needs QAAP_SKIP_AUTH, which the orchestrator forces to false in tenant backends.',
    },
    'qaap-shared-core/src/node/qaap-preview-host.ts': {
        count: 3,
        reason: 'Desktop / localhost preview-domain selection; not an identity gate (tenant backends get QAAP_PREVIEW_BASE_DOMAIN).',
    },
    'qaap-shared-core/src/node/qaap-github-oauth-config.ts': {
        count: 1,
        reason: 'Desktop-only public URL handling; a tenant backend is never a desktop runtime.',
    },
    'qaap-product/src/node/qaap-local-plugin-archive-policy.ts': {
        count: 1,
        reason: 'Local VSIX stays blocked by default; only an orchestrator-set QAAP_ALLOW_LOCAL_VSIX opens it, which tenant backends do not get.',
    },
    // --- isQaapHostedRuntime (qaap-cloud-workspace twin) ---
    'qaap-cloud-workspace/src/node/qaap-docker-control-plane.ts': {
        count: 2,
        reason: 'Control-plane Docker topology and startup checks; a tenant backend does not orchestrate containers.',
    },
    'qaap-cloud-workspace/src/node/qaap-docker-orchestrator.ts': {
        count: 5,
        reason: 'Control-plane Docker orchestration (runsc checks, node verification); not run by a tenant backend.',
    },
    'qaap-cloud-workspace/src/node/qaap-control-plane-rpc-guard.ts': {
        count: 1,
        reason: 'Explicitly excludes tenant backends (control-plane-only RPC guard).',
    },
    'qaap-cloud-workspace/src/node/qaap-key-store-tenant-scope.ts': {
        count: 1,
        reason: 'Cross-tenant keystore scoping on a shared backend; a tenant backend serves one owner. Pending a dedicated audit.',
    },
    'qaap-cloud-workspace/src/node/qaap-mcp-oauth-tenant-scope.ts': {
        count: 1,
        reason: 'Cross-tenant MCP OAuth scoping on a shared backend; a tenant backend serves one owner. Pending a dedicated audit.',
    },
    'qaap-cloud-workspace/src/node/qaap-terminal-ownership.ts': {
        count: 1,
        reason: 'Cross-tenant terminal visibility on a shared backend; a tenant backend serves one owner. Pending a dedicated audit.',
    },
    'qaap-cloud-workspace/src/node/qaap-rpc-auth-patcher.ts': {
        count: 1,
        reason: 'Cross-tenant getGitHubRepoInfo scoping on a shared backend; a tenant backend serves one owner. Pending a dedicated audit.',
    },
    'qaap-cloud-workspace/src/node/qaap-cloud-workspace-backend-module.ts': {
        count: 6,
        reason: 'Shared-backend env filtering and per-owner shell collections. PENDING AUDIT: the env filter decides what reaches terminals in a tenant backend.',
    },
    'qaap-ai-config/src/node/qaap-shell-execution-server-impl.ts': {
        count: 2,
        reason: 'PENDING AUDIT (follow-up): in a tenant backend the AI shell tool takes the local branch (super.execute as the backend process).',
    },
};

const GATE_CALL = /\b(?:isQaapHostedEnvironment|isQaapHostedRuntime)\s*\(/g;

function packagesRoot(): string {
    // lib/node/<this file>.js → packages/
    return path.resolve(__dirname, '..', '..', '..');
}

function nodeSourceFiles(directory: string): string[] {
    const files: string[] = [];
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            files.push(...nodeSourceFiles(full));
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && !/\.(?:spec|slow-spec|ui-spec)\.ts$/.test(entry.name)) {
            files.push(full);
        }
    }
    return files;
}

/** Calls per file (relative to packages/, `/`-separated) in `src/node` of every `qaap-*` package; definitions excluded. */
function hostedOnlyGateUses(): Map<string, number> {
    const root = packagesRoot();
    const uses = new Map<string, number>();
    for (const pkg of fs.readdirSync(root).filter(name => name.startsWith('qaap-'))) {
        const nodeDir = path.join(root, pkg, 'src', 'node');
        if (!fs.existsSync(nodeDir)) {
            continue;
        }
        for (const file of nodeSourceFiles(nodeDir)) {
            let count = 0;
            for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
                if (/^\s*export function\s/.test(line)) {
                    continue;
                }
                count += line.match(GATE_CALL)?.length ?? 0;
            }
            if (count > 0) {
                uses.set(path.relative(root, file).split(path.sep).join('/'), count);
            }
        }
    }
    return uses;
}

describe('hosted-only runtime gates in node code (per-tenant backend guardrail)', () => {
    it('finds the qaap package sources', () => {
        expect(fs.existsSync(path.join(packagesRoot(), 'qaap-cloud-workspace', 'src', 'node'))).to.equal(true);
    });

    it('allows isQaapHostedEnvironment()/isQaapHostedRuntime() only where the allowlist explains it', () => {
        const uses = hostedOnlyGateUses();
        const problems: string[] = [];
        for (const [file, count] of uses) {
            const allowed = QAAP_HOSTED_ONLY_GATE_ALLOWLIST[file];
            if (!allowed) {
                problems.push(`${file}: ${count} use(s), not allowlisted. Use isQaapHostedOrTenantBackendRuntime() `
                    + '(a per-tenant backend is not "hosted" by its env), or allowlist it with the reason.');
            } else if (allowed.count !== count) {
                problems.push(`${file}: ${count} use(s), allowlisted for ${allowed.count}. Update the allowlist count and reason.`);
            }
        }
        for (const file of Object.keys(QAAP_HOSTED_ONLY_GATE_ALLOWLIST)) {
            if (!uses.has(file)) {
                problems.push(`${file}: allowlisted but has no use any more; drop the entry.`);
            }
        }
        expect(problems, problems.join('\n')).to.deep.equal([]);
    });
});
