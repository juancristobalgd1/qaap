// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { BackendApplicationContribution, BackendApplicationServer } from '@theia/core/lib/node';
import { LocalizationContribution, LocalizationRegistry } from '@theia/core/lib/node/i18n/localization-contribution';
import { QaapLocalizationRegistry } from './qaap-localization-registry';
import {
    PluginDeployerParticipant,
    PluginHostEnvironmentVariable,
    PluginServer,
} from '@theia/plugin-ext/lib/common/plugin-protocol';
import { QaapBackendStartupLogFilterContribution } from './qaap-backend-startup-log-filter';
import { QaapLocalizationContribution } from './qaap-localization-contribution';
import { QaapFrontendStaticServer } from './qaap-immutable-chunk-cache-contribution';
import { QaapDesktopDownloadLinksService } from './qaap-desktop-download-links';
import { QaapBrotliStaticContribution } from './qaap-brotli-static-contribution';
import { SocketWriteBuffer } from '@theia/core/lib/common/messaging/socket-write-buffer';
import { QaapSocketWriteBuffer } from '../common/qaap-socket-write-buffer';
import { QaapPluginDeployerSecurityParticipant } from './qaap-plugin-deployer-security-participant';
import { QaapPluginServerImpl } from './qaap-plugin-server-impl';
import { QaapTerminalEnvironmentContribution } from './qaap-terminal-environment-contribution';
import { bindQaapLazyPlugins } from './qaap-lazy-plugin-bindings';
import { HostedPluginLocalizationService } from '@theia/plugin-ext/lib/hosted/node/hosted-plugin-localization-service';
import { QaapHostedPluginLocalizationService } from './qaap-hosted-plugin-localization-service';
import { QaapTenantPluginHostEnvironment } from './qaap-tenant-plugin-host-environment';
import { bindQaapArchiveExtractor } from '@theia/qaap-plugins/lib/node/qaap-archive-extractor-bindings';

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
    // Keep archive limits available even when the optional plugin backend module is disabled.
    bindQaapArchiveExtractor(bind, isBound, rebind);
    bind(QaapLocalizationContribution).toSelf().inSingletonScope();
    bind(LocalizationContribution).toService(QaapLocalizationContribution);
    // Lazy flattening of the bundled nls packs (upstream flattens them all during boot).
    if (isBound(LocalizationRegistry)) {
        rebind(LocalizationRegistry).to(QaapLocalizationRegistry).inSingletonScope();
    }
    bind(QaapBackendStartupLogFilterContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapBackendStartupLogFilterContribution);
    bind(QaapTerminalEnvironmentContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapTerminalEnvironmentContribution);
    // Owns frontend static serving (the generated server.js default yields when this is bound):
    // adds immutable caching for hashed esbuild chunks.
    bind(QaapDesktopDownloadLinksService).toSelf().inSingletonScope();
    bind(QaapFrontendStaticServer).toSelf().inSingletonScope();
    bind(BackendApplicationServer).toService(QaapFrontendStaticServer);
    // Serves the pre-generated `.br` companions of frontend JS / CSS ahead of upstream's `.gz`.
    bind(QaapBrotliStaticContribution).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapBrotliStaticContribution);

    if (isBound(SocketWriteBuffer)) {
        rebind(SocketWriteBuffer).to(QaapSocketWriteBuffer);
    } else {
        bind(SocketWriteBuffer).to(QaapSocketWriteBuffer);
    }

    // Defense-in-depth for GHSA-mp2f-45pm-3cg9: block untrusted local VSIX/archives at the
    // PluginServer RPC choke point + filter drop-in local-file: entries at deployer start.
    // Extraction itself remains hardened by @theia/qaap-archive (see SECURITY.md).
    if (isBound(PluginServer)) {
        bind(QaapPluginServerImpl).toSelf().inSingletonScope();
        rebind(PluginServer).toService(QaapPluginServerImpl);
    }
    // Localizes each plugin once per version and language instead of on every IDE connection.
    if (isBound(HostedPluginLocalizationService)) {
        bind(QaapHostedPluginLocalizationService).toSelf().inSingletonScope();
        rebind(HostedPluginLocalizationService).toService(QaapHostedPluginLocalizationService);
    }
    bind(QaapPluginDeployerSecurityParticipant).toSelf().inSingletonScope();
    bind(PluginDeployerParticipant).toService(QaapPluginDeployerSecurityParticipant);
    // Per-tenant root backend only: plugin host git runs as the agent uid, and the backend's secrets stay out.
    bind(QaapTenantPluginHostEnvironment).toSelf().inSingletonScope();
    bind(PluginHostEnvironmentVariable).toService(QaapTenantPluginHostEnvironment);

    bindQaapLazyPlugins(bind, isBound, rebind);
});
