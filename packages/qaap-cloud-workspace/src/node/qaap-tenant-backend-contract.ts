// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';

/** Label with a keyed hash of everything a tenant backend was created with, except its image, and of its protocol. */
export const QAAP_TENANT_BACKEND_SPEC_LABEL = 'com.qaap.tenant-backend-spec';

const DEFAULT_KEEP_SERVING_MAX_MS = 2 * 60 * 60 * 1000;
const DEFAULT_ABSOLUTE_CAP_MS = 12 * 60 * 60 * 1000;

/** See {@link QaapTenantBackendContract.staleImageLevel}. */
export type QaapStaleImageLevel = 'none' | 'overdue' | 'capped';

/**
 * Files that define the channel between the control plane and a tenant backend: signatures, headers, routes and messages.
 * `scripts/qaap-tenant-contract-check.js` (required in `qaap-guards`) reads this list and fails when a file that uses the
 * channel is missing from it. The last entry is where a release says that it must replace every backend at once.
 */
const CONTRACT_FILES: readonly string[] = [
    '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-client.js',
    '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol.js',
    '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol.js',
    '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol.js',
    '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth.js',
    '@theia/qaap-adapters/lib/common/qaap-tenant-backend-mode.js',
    '@theia/qaap-remote/lib/common/qaap-remote-ssh-protocol.js',
    '@theia/qaap-remote/lib/node/qaap-remote-ssh-proxy-credential.js',
    '@theia/qaap-remote/lib/node/qaap-remote-ssh-tenant-endpoint.js',
    '@theia/qaap-remote/lib/node/qaap-remote-ssh-tenant-request.js',
    '@theia/qaap-shared-core/lib/common/qaap-preview-route.js',
    '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard.js',
    '@theia/qaap-shared-core/lib/node/qaap-handoff-framing.js',
    '@theia/qaap-cloud-workspace/lib/common/qaap-cloud-api-types.js',
    '@theia/qaap-cloud-workspace/lib/common/qaap-external-task.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-external-task-endpoint.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-external-task-intake.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-external-task-intake-signature.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-handoff-conversation-endpoint.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-push-drainer.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-push-outbox.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-push-outbox-endpoint.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-push-payload.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-remote-ssh-egress-writer.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-remote-ssh-tenant-channel.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-self-repair-drainer.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-self-repair-outbox.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-self-repair-outbox-endpoint.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-self-repair-report.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-task-sandbox-broker.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-task-sandbox-broker-client.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-task-sandbox-broker-protocol.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-task-sandbox-direct-exec.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-task-sandbox-exec-client-main.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-task-sandbox-exec-protocol.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-task-sandbox-exec-server.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-tenant-backend-channel.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-tenant-backend-proxy.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-tenant-busy-probe.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-tenant-runtime-endpoint.js',
    // Leaves (point 3 of the keep-serving review): direct value imports of the channel files that define something that
    // travels (routes, names, cookies, container labels, snapshot shapes). Their own imports are not followed.
    // scripts/qaap-tenant-contract-check.js lists them in LEAVES.
    '@theia/qaap-adapters/lib/common/qaap-github-api-types.js',
    '@theia/qaap-adapters/lib/common/qaap-user-isolation.js',
    '@theia/qaap-adapters/lib/common/qaap-workspace-container-path.js',
    '@theia/qaap-cloud-workspace/lib/common/qaap-preview-share.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-docker-namespace.js',
    '@theia/qaap-shared-core/lib/common/qaap-agent-task-client.js',
    '@theia/qaap-shared-core/lib/common/qaap-client-error-report.js',
    '@theia/qaap-shared-core/lib/common/qaap-dev-preview.js',
    '@theia/qaap-shared-core/lib/common/qaap-external-task-opt-in-client.js',
    '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol.js',
    '@theia/qaap-shared-core/lib/common/qaap-notification-kinds.js',
    '@theia/qaap-shared-core/lib/common/qaap-tenant-egress-client.js',
    '@theia/qaap-shared-core/lib/node/qaap-preview-host.js',
    '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff.js',
    // The channel files of the preview and handoff protocol (the four named by the review).
    '@theia/qaap-shared-core/lib/common/qaap-preview-identity.js',
    '@theia/qaap-shared-core/lib/node/qaap-dev-preview-forward-headers.js',
    '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot.js',
    '@theia/qaap-cloud-workspace/lib/node/qaap-preview-share-headers.js',
    '@theia/qaap-cloud-workspace/resources/qaap-recreate-tenant-backends.txt',
];

const OWN_PACKAGE = '@theia/qaap-cloud-workspace/';

/**
 * Decides which tenant backends of an earlier release may keep serving after a deploy
 * (doc/qaap-vps-deployment.md, "Tenant backends after a deploy").
 */
export namespace QaapTenantBackendContract {

    let current: { readonly value: string | undefined } | undefined;

    /**
     * Fingerprint of the control plane ↔ tenant backend protocol of this build, taken from the compiled files
     * themselves so that nobody has to remember to raise a version. `undefined` when one of them cannot be read:
     * no backend is then kept.
     */
    export function fingerprint(): string | undefined {
        if (!current) {
            const files = CONTRACT_FILES.map(locate);
            current = { value: compute(files) };
            if (!current.value) {
                console.warn('[qaap-tenant] cannot read the control plane protocol files; no tenant backend is kept after a deploy:',
                    CONTRACT_FILES.filter((_, index) => !files[index]).join(', ') || 'unreadable');
            }
        }
        return current.value;
    }

    /** The files of {@link fingerprint}, resolved; `undefined` for one that is not installed. */
    export function locate(entry: string): string | undefined {
        const [scope, name, ...rest] = entry.split('/');
        return findQaapPackageFile(`${scope}/${name}`, rest.join('/'), {
            startDirectory: __dirname,
            directCandidate: entry.startsWith(OWN_PACKAGE) ? path.join(__dirname, '../..', ...rest) : undefined,
        });
    }

    export function compute(files: ReadonlyArray<string | undefined>): string | undefined {
        const hash = crypto.createHash('sha256');
        try {
            for (const file of files) {
                if (!file) {
                    return undefined;
                }
                hash.update(`\u0000${path.basename(file)}\u0000`).update(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
            }
        } catch {
            return undefined;
        }
        return hash.digest('hex').slice(0, 16);
    }

    /**
     * `QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY`, off by default. It needs the background refresher
     * (`QAAP_TENANT_BACKEND_REFRESH`), which is what replaces a kept backend once its user is quiet.
     */
    export function isKeepServingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
        // Point 2: with the reaper switched off nothing refreshes a kept backend, so keeping one would never end.
        const reaper = env.QAAP_TENANT_REAPER_ENABLED?.trim() ?? '';
        if (reaper !== '' && !/^(1|true|yes)$/i.test(reaper)) {
            if (!reaperOffWarned) {
                reaperOffWarned = true;
                console.warn('[qaap-tenant] QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY is ignored: QAAP_TENANT_REAPER_ENABLED is off, so no backend would be refreshed');
            }
            return false;
        }
        return isOn(env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY) && isOn(env.QAAP_TENANT_BACKEND_REFRESH) && keepServingMaxMs(env) > 0;
    }

    let reaperOffWarned = false;

    /** `QAAP_TENANT_KEEP_SERVING_MAX_MS`: how long a backend may serve a stale image (2 h). `0` keeps none. */
    export function keepServingMaxMs(env: NodeJS.ProcessEnv = process.env): number {
        const raw = env.QAAP_TENANT_KEEP_SERVING_MAX_MS?.trim() ?? '';
        return /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : DEFAULT_KEEP_SERVING_MAX_MS;
    }

    /**
     * `QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS` (default 12 h, documented in doc/qaap-vps-deployment.md): from the first
     * deploy a backend missed, the longest a turn, an open download or an unanswering backend may hold it. Past it the
     * backend is replaced whatever its /busy answer says (point 1 of the keep-serving review).
     */
    export function absoluteCapMs(env: NodeJS.ProcessEnv = process.env): number {
        const raw = env.QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS?.trim() ?? '';
        if (raw !== '' && !/^\d+$/.test(raw)) {
            warnOnce('invalid', `QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS=${raw} is not a number of milliseconds: using 12 h`);
        }
        const configured = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : DEFAULT_ABSOLUTE_CAP_MS;
        // A cap below the keep limit would replace a backend before it is even overdue (and cut its turns with no
        // grace): it is raised to the keep limit instead.
        const keepLimit = keepServingMaxMs(env);
        if (configured < keepLimit) {
            warnOnce('low', `QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS=${configured} is below the keep limit ${keepLimit}: using ${keepLimit}`);
            return keepLimit;
        }
        return configured;
    }

    const warned = new Set<string>();
    function warnOnce(key: string, message: string): void {
        if (!warned.has(key)) {
            warned.add(key);
            console.warn(`[qaap-tenant] ${message}`);
        }
    }

    /**
     * How far a backend that serves an older image has gone: `none` (keep it, as before), `overdue` (past the keep
     * limit: running turns and open downloads still hold it, an unattended loop no longer does) or `capped` (past the
     * absolute cap: nothing holds it). Always `none` with keep-serving off.
     */
    export function staleImageLevel(staleImageSince: string | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): QaapStaleImageLevel {
        if (!staleImageSince || !isKeepServingEnabled(env)) {
            return 'none';
        }
        const age = now - Date.parse(staleImageSince);
        if (!Number.isFinite(age)) {
            return 'none';
        }
        // A date in the future (the clock went back) says nothing about the age: treat it as used up.
        if (age < -60_000 || age >= absoluteCapMs(env)) {
            return 'capped';
        }
        return age >= keepServingMaxMs(env) ? 'overdue' : 'none';
    }

    /** True once a backend first kept at `staleImageSince` has used up {@link keepServingMaxMs}. */
    export function isOverdue(staleImageSince: string | undefined, now = Date.now()): boolean {
        const age = now - Date.parse(staleImageSince ?? '');
        // A date in the future (the clock went back) says nothing about the age: treat it as used up.
        return Number.isFinite(age) && (age >= keepServingMaxMs() || age < -60_000);
    }

    function isOn(value: string | undefined): boolean {
        return /^(1|true|yes)$/i.test(value?.trim() ?? '');
    }
}
