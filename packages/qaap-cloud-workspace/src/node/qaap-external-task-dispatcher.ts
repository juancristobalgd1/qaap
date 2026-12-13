// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { resolveQaapReposRoot, resolveUserReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { createQaapTenantBackendAssertion, QAAP_TENANT_BACKEND_ASSERTION_HEADER } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import type { QaapGithubStoredSession } from '@theia/qaap-shared-core/lib/node/qaap-github-session-store';
import {
    QAAP_EXTERNAL_TASK_INTAKE_PATH,
    QAAP_EXTERNAL_TASK_OUTBOX_ACK_PATH,
    QAAP_EXTERNAL_TASK_OUTBOX_PATH,
    QAAP_EXTERNAL_TASK_OUTBOX_SIGNATURE_HEADER,
    QAAP_EXTERNAL_TASK_SIGNATURE_HEADER,
    type QaapExternalTaskIntakeRequest,
    type QaapRelayedExternalTaskOutboxPage,
} from '../common/qaap-external-task';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { signQaapExternalTaskIntake, signQaapExternalTaskOutbox } from './qaap-external-task-intake-signature';
import { QaapExternalTaskLauncher, type QaapExternalTaskLaunchResult } from './qaap-external-task-launcher';
import { QaapExternalTaskOutbox } from './qaap-external-task-outbox';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';

/** A Qaap user the control plane acts for: their login, a GitHub token GitHub accepts, and the session behind it. */
export interface QaapExternalTaskRequester {
    readonly login: string;
    readonly token: string;
    readonly session?: QaapGithubStoredSession;
}

/** What the requester's backend answered, or why it could not be asked. */
export type QaapExternalTaskDispatchResult =
    | QaapExternalTaskLaunchResult
    | { readonly status: 'unreachable'; readonly detail: string };

const LAUNCH_STATUSES: ReadonlySet<string> = new Set(['started', 'follow-up', 'duplicate', 'refused']);

/** How a dispatch result reads in a log line. */
export function describeExternalTaskDispatch(result: QaapExternalTaskDispatchResult): string {
    switch (result.status) {
        case 'started':
        case 'follow-up':
            return `${result.status} (${result.conversationId})`;
        case 'refused':
            return `refused (${result.reason})`;
        case 'unreachable':
            return `unreachable (${result.detail})`;
        default:
            return result.status;
    }
}

/**
 * Control plane → the requester's backend (doc/qaap-external-task-inputs.md, "Firma y reenvío"). In a shared backend
 * everything is in-process; with a backend per tenant every call carries a tenant assertion plus an HMAC under its
 * own label, a header the proxy strips from browser traffic. The intake wakes the tenant; the outbox calls never do.
 */
@injectable()
export class QaapExternalTaskDispatcher {

    @inject(QaapExternalTaskLauncher)
    protected readonly launcher: QaapExternalTaskLauncher;

    @inject(QaapExternalTaskOutbox)
    protected readonly outbox: QaapExternalTaskOutbox;

    @inject(QaapDockerOrchestrator) @optional()
    protected readonly docker: QaapDockerOrchestrator | undefined;

    @inject(QaapTenantActivityTracker) @optional()
    protected readonly activity: QaapTenantActivityTracker | undefined;

    isPerTenant(): boolean {
        return !!this.docker?.isBackendPerTenantEnabled();
    }

    /** Hands a trigger to the requester's backend (waking it) and returns its typed answer. */
    async dispatch(requester: QaapExternalTaskRequester, request: QaapExternalTaskIntakeRequest): Promise<QaapExternalTaskDispatchResult> {
        if (!this.isPerTenant()) {
            return this.launcher.launch(request);
        }
        const body = JSON.stringify(request);
        const docker = this.docker!;
        const target = await docker.ensureTenantBackend(requester.login, resolveUserReposRoot(resolveQaapReposRoot(), requester.login));
        this.activity?.touch(requester.login, 'agent');
        const secret = docker.getTenantBackendAssertionSecret(requester.login);
        const answer = await this.post(requester, target, QAAP_EXTERNAL_TASK_INTAKE_PATH, body, {
            [QAAP_EXTERNAL_TASK_SIGNATURE_HEADER]: signQaapExternalTaskIntake(secret, requester.login, request.event.deliveryId, body),
        }, 60_000);
        if (answer.kind === 'failed') {
            return { status: 'unreachable', detail: answer.detail };
        }
        const parsed = answer.json as Partial<QaapExternalTaskLaunchResult> | undefined;
        if (answer.statusCode !== 200 || !parsed || typeof parsed.status !== 'string' || !LAUNCH_STATUSES.has(parsed.status)) {
            return { status: 'unreachable', detail: `tenant HTTP ${answer.statusCode}` };
        }
        return parsed as QaapExternalTaskLaunchResult;
    }

    /**
     * The relayed statuses waiting in the requester's backend. `undefined` when it is not running right now: a poll
     * never wakes (nor keeps awake) a tenant; its queue is read when it runs again or before it is paused.
     */
    async readOutbox(requester: QaapExternalTaskRequester, limit: number = 100): Promise<QaapRelayedExternalTaskOutboxPage | undefined> {
        if (!this.isPerTenant()) {
            // One shared backend holds every user's outbox: only this login's entries.
            return this.outbox.page(limit, requester.login);
        }
        const answer = await this.callRunningTenant(requester, QAAP_EXTERNAL_TASK_OUTBOX_PATH, JSON.stringify({ limit }));
        const page = answer?.json as Partial<QaapRelayedExternalTaskOutboxPage> | undefined;
        if (!page || !Array.isArray(page.entries) || !Array.isArray(page.active)) {
            return undefined;
        }
        return { entries: page.entries, active: page.active.filter((handle): handle is string => typeof handle === 'string') };
    }

    async ackOutbox(requester: QaapExternalTaskRequester, seqs: readonly number[]): Promise<boolean> {
        if (!seqs.length) {
            return true;
        }
        if (!this.isPerTenant()) {
            this.outbox.ack(seqs);
            return true;
        }
        return !!await this.callRunningTenant(requester, QAAP_EXTERNAL_TASK_OUTBOX_ACK_PATH, JSON.stringify({ seqs }));
    }

    protected async callRunningTenant(requester: QaapExternalTaskRequester, path: string, body: string): Promise<{ json: unknown } | undefined> {
        const docker = this.docker!;
        // After a control-plane restart the cache is empty while the tenant still runs: inspect it, never wake it.
        const target = await docker.resolveRunningTenantBackendTarget(requester.login);
        if (!target) {
            return undefined;
        }
        const secret = docker.getTenantBackendAssertionSecret(requester.login);
        const answer = await this.post(requester, target, path, body, {
            [QAAP_EXTERNAL_TASK_OUTBOX_SIGNATURE_HEADER]: signQaapExternalTaskOutbox(secret, requester.login, body),
        }, 15_000);
        if (answer.kind === 'failed' || answer.statusCode !== 200) {
            console.warn(`[qaap-external-task] outbox call ${path} for ${requester.login} failed: ${answer.kind === 'failed' ? answer.detail : `HTTP ${answer.statusCode}`}`);
            return undefined;
        }
        return { json: answer.json };
    }

    protected post(
        requester: QaapExternalTaskRequester,
        target: { host: string; port: number },
        path: string,
        body: string,
        signatureHeaders: Record<string, string>,
        timeoutMs: number,
    ): Promise<{ kind: 'answered'; statusCode: number; json: unknown } | { kind: 'failed'; detail: string }> {
        if (!requester.session) {
            return Promise.resolve({ kind: 'failed', detail: 'no session for the tenant assertion' });
        }
        const assertion = createQaapTenantBackendAssertion({
            tenantLogin: requester.login,
            user: requester.session.user,
            githubAccessToken: requester.token,
        }, this.docker!.getTenantBackendAssertionSecret(requester.login));
        return new Promise(resolve => {
            const upstream = http.request({
                host: target.host,
                port: target.port,
                method: 'POST',
                path,
                headers: {
                    host: `${target.host}:${target.port}`,
                    'content-type': 'application/json',
                    'content-length': String(Buffer.byteLength(body)),
                    [QAAP_TENANT_BACKEND_ASSERTION_HEADER]: assertion,
                    ...signatureHeaders,
                },
                timeout: timeoutMs,
            }, response => {
                let text = '';
                response.setEncoding('utf8');
                response.on('data', chunk => {
                    if (text.length < 4 * 1024 * 1024) {
                        text += chunk;
                    }
                });
                response.on('end', () => {
                    let json: unknown;
                    try {
                        json = text ? JSON.parse(text) : undefined;
                    } catch {
                        json = undefined;
                    }
                    resolve({ kind: 'answered', statusCode: response.statusCode ?? 0, json });
                });
            });
            upstream.on('timeout', () => upstream.destroy(new Error(`tenant call ${path} timed out`)));
            upstream.on('error', error => resolve({ kind: 'failed', detail: error.message }));
            upstream.end(body);
        });
    }
}
