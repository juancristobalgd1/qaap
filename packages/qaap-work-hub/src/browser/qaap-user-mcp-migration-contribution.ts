// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { PreferenceService } from '@theia/core/lib/common/preferences';
import { removeMcpServer } from '@theia/qaap-composer/lib/common/qaap-mcp-plugin-install';
import { QaapUserMcpService } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-service';

/**
 * Runs the one-time import of `ai-features.mcp.mcpServers` into the user MCP registry when the app starts (the
 * backend does the move and is idempotent), and drops the moved entries from the browser's copy of the
 * preference. Without the second step the next change to that preference would write the old entries, with their
 * plain-text headers, back into the settings file.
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
        for (const name of names) {
            try {
                await removeMcpServer(name, this.preferenceService);
            } catch (error) {
                console.warn('[qaap-user-mcp] could not drop a migrated MCP entry from the preferences:', error instanceof Error ? error.message : String(error));
            }
        }
    }
}
