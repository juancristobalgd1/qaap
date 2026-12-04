// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, named } from '@theia/core/shared/inversify';
import { ContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { QaapGithubAuthGuard } from '@theia/qaap-shared-core/lib/node/qaap-github-auth-guard';

/**
 * Where `remote.ssh.*` audit records go besides the security log. `qaap-cloud-workspace` binds one that writes to the
 * structured audit log (`QAAP_AUDIT_LOG_*`): this package sits below it and cannot import that logger.
 */
export const QaapRemoteSshAuditSink = Symbol('QaapRemoteSshAuditSink');
export interface QaapRemoteSshAuditSink {
    record(event: string, fields: Readonly<Record<string, string | number | boolean | undefined>>): void;
}

/**
 * `remote.ssh.*` audit trail of the server registry: who added, removed, re-keyed or pinned which server. A record
 * names the login, the server and public values (fingerprints); it never carries a private key, a public key line
 * or any request body.
 */
@injectable()
export class QaapRemoteSshAudit {

    @inject(QaapGithubAuthGuard)
    protected readonly auth: QaapGithubAuthGuard;

    @inject(ContributionProvider) @named(QaapRemoteSshAuditSink)
    protected readonly sinks: ContributionProvider<QaapRemoteSshAuditSink>;

    record(event: string, fields: Readonly<Record<string, string | number | boolean | undefined>>): void {
        this.auth.logSecurityEvent(event, { ...fields });
        for (const sink of this.sinks.getContributions()) {
            try {
                sink.record(event, fields);
            } catch (error) {
                console.warn(`[qaap-remote-ssh] audit sink failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
}
