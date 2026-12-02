// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import { PreferenceScope } from '@theia/core/lib/common/preferences';
import { QaapUserMcpService } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-service';
import { QaapUserMcpMigrationContribution } from './qaap-user-mcp-migration-contribution';

describe('QaapUserMcpMigrationContribution', () => {

    function setup(globalValue: unknown, workspaceValue?: unknown): {
        contribution: QaapUserMcpMigrationContribution;
        sets: Array<{ key: string; value: unknown; scope: unknown }>;
        migrated: Emitter<readonly string[]>;
        ready: () => number;
    } {
        const sets: Array<{ key: string; value: unknown; scope: unknown }> = [];
        const migrated = new Emitter<readonly string[]>();
        let ready = 0;
        const contribution = new QaapUserMcpMigrationContribution();
        Object.assign(contribution, {
            preferenceService: {
                // The merged `get()` would also hold the workspace value; only `inspect()` tells the scopes apart.
                get: () => ({ ...(globalValue as object), ...(workspaceValue as object) }),
                inspect: () => ({ globalValue, workspaceValue }),
                set: async (key: string, value: unknown, scope: unknown) => { sets.push({ key, value, scope }); },
            },
            service: {
                onDidMigrate: migrated.event,
                ensureReady: async () => { ready++; },
            } as unknown as QaapUserMcpService,
        });
        return { contribution, sets, migrated, ready: () => ready };
    }

    it('starts the import and drops only the moved names, from the user scope, in one write', async () => {
        const { contribution, sets, migrated, ready } = setup(
            { wajo: { serverUrl: 'https://a' }, slack: { command: 'npx' }, other: { serverUrl: 'https://b' } },
            { 'from-repo': { serverUrl: 'https://repo.example' } },
        );
        contribution.onStart();
        expect(ready()).to.equal(1);

        migrated.fire(['wajo', 'other']);
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(sets).to.have.length(1);
        expect(sets[0].key).to.equal('ai-features.mcp.mcpServers');
        expect(sets[0].scope).to.equal(PreferenceScope.User);
        // The repository's own entry is never copied into the user's settings.
        expect(sets[0].value).to.deep.equal({ slack: { command: 'npx' } });
    });

    it('writes nothing when none of the moved names is in the user scope', async () => {
        const { contribution, sets, migrated } = setup({ slack: { command: 'npx' } }, { wajo: { serverUrl: 'https://repo.example' } });
        contribution.onStart();
        migrated.fire(['wajo']);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(sets).to.deep.equal([]);
    });

    it('writes nothing when the user scope has no servers at all', async () => {
        const { contribution, sets, migrated } = setup(undefined);
        contribution.onStart();
        migrated.fire(['wajo']);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(sets).to.deep.equal([]);
    });
});
