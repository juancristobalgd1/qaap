// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { BackendApplicationContribution } from '@theia/core/lib/node';
import { ContainerModule } from '@theia/core/shared/inversify';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QaapPluginEndpoint } from './qaap-plugin-endpoint';
import { QaapPluginGithubClient } from './qaap-plugin-github';
import { QaapPluginGithubTokenResolver } from './qaap-plugin-github-token';
import { QaapInstalledPluginsReader } from './qaap-installed-plugins-reader';
import { QaapPluginInstaller } from './qaap-plugin-installer';
import { QaapPluginStore } from './qaap-plugin-store';
import { bindQaapArchiveExtractor } from './qaap-archive-extractor-bindings';

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
    bindQaapArchiveExtractor(bind, isBound, rebind);
    bind(QaapPluginStore).toDynamicValue(() => new QaapPluginStore({ connections: QaapSqliteConnectionRegistry.shared })).inSingletonScope();
    bind(QaapPluginGithubClient).toSelf().inSingletonScope();
    bind(QaapPluginGithubTokenResolver).toSelf().inSingletonScope();
    bind(QaapPluginCatalogService).toSelf().inSingletonScope();
    bind(QaapPluginInstaller).toSelf().inSingletonScope();
    bind(QaapInstalledPluginsReader).toSelf().inSingletonScope();
    bind(QaapPluginEndpoint).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(QaapPluginEndpoint);
});
