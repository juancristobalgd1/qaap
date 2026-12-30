// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';

/** Environment variable that stamps a tenant backend with the contract of the control plane that created it. */
export const QAAP_TENANT_BACKEND_CONTRACT_ENV = 'QAAP_TENANT_BACKEND_CONTRACT';

/**
 * Raise this in a release whose tenant backends must be replaced at once (a security fix in code that runs
 * inside them, for example): every backend of an earlier release then stops matching, whatever
 * `QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY` says.
 */
const CONTRACT_REVISION = 1;

const DEFAULT_KEEP_SERVING_MAX_MS = 12 * 60 * 60 * 1000;

/** Code on both sides of the channel between the control plane and a tenant backend. */
const CONTRACT_FILES: ReadonlyArray<readonly [packageName: string, packageRelativePath: string]> = [
    ['@theia/qaap-adapters', 'lib/common/qaap-tenant-backend-auth.js'],
    ['@theia/qaap-adapters', 'lib/common/qaap-tenant-backend-mode.js'],
    ['@theia/qaap-remote', 'lib/node/qaap-remote-ssh-tenant-endpoint.js'],
    ...[
        'qaap-external-task-endpoint', 'qaap-external-task-intake', 'qaap-handoff-conversation-endpoint',
        'qaap-push-outbox-endpoint', 'qaap-self-repair-outbox-endpoint', 'qaap-task-sandbox-broker-client',
        'qaap-task-sandbox-broker-protocol', 'qaap-task-sandbox-direct-exec', 'qaap-task-sandbox-exec-client-main',
        'qaap-task-sandbox-exec-protocol', 'qaap-task-sandbox-exec-server', 'qaap-tenant-busy-probe',
        'qaap-tenant-runtime-endpoint',
    ].map(name => ['@theia/qaap-cloud-workspace', `lib/node/${name}.js`] as const),
];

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
        return (current ??= { value: compute(CONTRACT_FILES.map(([packageName, file]) => findQaapPackageFile(packageName, file, {
            startDirectory: __dirname,
            directCandidate: packageName === '@theia/qaap-cloud-workspace' ? path.join(__dirname, path.basename(file)) : undefined,
        }))) }).value;
    }

    export function compute(files: ReadonlyArray<string | undefined>, revision = CONTRACT_REVISION): string | undefined {
        const hash = crypto.createHash('sha256').update(String(revision));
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
        return isOn(env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY) && isOn(env.QAAP_TENANT_BACKEND_REFRESH);
    }

    /** `QAAP_TENANT_KEEP_SERVING_MAX_MS`: how long a backend may serve a stale image (12 h). */
    export function keepServingMaxMs(env: NodeJS.ProcessEnv = process.env): number {
        const raw = env.QAAP_TENANT_KEEP_SERVING_MAX_MS?.trim() ?? '';
        return /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : DEFAULT_KEEP_SERVING_MAX_MS;
    }

    /** True once a backend first kept at `staleImageSince` has used up {@link keepServingMaxMs}. */
    export function isOverdue(staleImageSince: string | undefined, now = Date.now()): boolean {
        const since = Date.parse(staleImageSince ?? '');
        return Number.isFinite(since) && now - since >= keepServingMaxMs();
    }

    function isOn(value: string | undefined): boolean {
        return /^(1|true|yes)$/i.test(value?.trim() ?? '');
    }
}
