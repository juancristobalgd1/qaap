// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { TreeElement } from '@theia/core/lib/browser/source-tree';
import { MCPExtensionsContribution } from '@theia/ai-registry/lib/browser/mcp/mcp-extensions-contribution';
import { SkillExtensionsContribution } from '@theia/ai-registry/lib/browser/skill/skill-extensions-contribution';
import { PluginExtensionsContribution } from '@theia/ai-registry/lib/browser/plugin/plugin-extensions-contribution';
import { RegistryAutoUpdateContribution } from '@theia/ai-registry/lib/browser/auto-update/registry-auto-update-contribution';
import { QaapRegistryDemand } from './qaap-registry-on-demand';

/** Lists installed MCP servers only once the catalog is needed; the other sections never wait for it. */
@injectable()
export class QaapMcpExtensionsContribution extends MCPExtensionsContribution {

    @inject(QaapRegistryDemand)
    protected readonly demand: QaapRegistryDemand;

    protected override init(): void {
        super.init();
        this.toDispose.push(this.demand.onDidShowView(() => this.onDidChangeEmitter.fire()));
    }

    override async resolveInstalled(): Promise<Iterable<TreeElement>> {
        return this.demand.defer(() => this.onDidChangeEmitter.fire()) ? [] : super.resolveInstalled();
    }
}

/** Lists installed skills only once the catalog is needed; the other sections never wait for it. */
@injectable()
export class QaapSkillExtensionsContribution extends SkillExtensionsContribution {

    @inject(QaapRegistryDemand)
    protected readonly demand: QaapRegistryDemand;

    protected override init(): void {
        super.init();
        this.toDispose.push(this.demand.onDidShowView(() => this.onDidChangeEmitter.fire()));
    }

    override async resolveInstalled(): Promise<Iterable<TreeElement>> {
        return this.demand.defer(() => this.onDidChangeEmitter.fire()) ? [] : super.resolveInstalled();
    }
}

/** Lists installed Agent Plugins only once the catalog is needed; the other sections never wait for it. */
@injectable()
export class QaapPluginExtensionsContribution extends PluginExtensionsContribution {

    @inject(QaapRegistryDemand)
    protected readonly demand: QaapRegistryDemand;

    protected override init(): void {
        super.init();
        this.toDispose.push(this.demand.onDidShowView(() => this.onDidChangeEmitter.fire()));
    }

    override async resolveInstalled(): Promise<Iterable<TreeElement>> {
        return this.demand.defer(() => this.onDidChangeEmitter.fire()) ? [] : super.resolveInstalled();
    }
}

/**
 * Upstream downloads the whole catalog on every window load to look for updates, whatever the auto-update
 * preference says. Qaap only loads it on demand; the Extensions view still offers each update by hand.
 */
@injectable()
export class QaapRegistryAutoUpdateContribution extends RegistryAutoUpdateContribution {

    override onDidInitializeLayout(): void {
        // No update check at startup.
    }
}
