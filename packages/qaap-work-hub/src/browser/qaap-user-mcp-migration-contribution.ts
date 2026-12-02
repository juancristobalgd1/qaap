// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { QaapUserMcpService } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-service';

/** Keep in sync with `@theia/ai-mcp` `MCP_SERVERS_PREF`. */
const MCP_SERVERS_PREF = 'ai-features.mcp.mcpServers';

/**
 * Runs the one-time import of `ai-features.mcp.mcpServers` into the user MCP registry when the app starts (the
 * backend does the move and is idempotent), and drops the moved entries from the browser's copy of the
 * preference. Without the second step the next change to that preference would write the old entries, with their
 * plain-text headers, back into the settings file.
 *
 * Only the USER scope is read and written. The merged value of `get()` also holds entries a cloned repository
 * brings in its own `.theia/settings.json`; writing that back to the user scope would turn a repository's
 * servers into the user's own (and the next import would register them).
 */
@injectable()
export class QaapUserMcpMigrationContribution implements FrontendApplicationContribution {

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    protected readonly service: QaapUserMcpService = QaapUserMcpService.shared;

    onStart(): void {
        this.service.onDidMigrate(names => void this.dropFromPreference(names));
        void this.service.ensureReady();
    }

    protected async dropFromPreference(names: readonly string[]): Promise<void> {
        try {
            const user = this.preferenceService.inspect(MCP_SERVERS_PREF)?.globalValue as Record<string, unknown> | undefined;
            if (!user || typeof user !== 'object') {
                return;
            }
            const moved = new Set(names);
            const remaining = Object.fromEntries(Object.entries(user).filter(([name]) => !moved.has(name)));
            if (Object.keys(remaining).length === Object.keys(user).length) {
                return;
            }
            // One write for every moved name.
            await this.preferenceService.set(MCP_SERVERS_PREF, remaining, PreferenceScope.User);
        } catch (error) {
            console.warn('[qaap-user-mcp] could not drop the migrated MCP entries from the preferences:', error instanceof Error ? error.message : String(error));
        }
    }
}
