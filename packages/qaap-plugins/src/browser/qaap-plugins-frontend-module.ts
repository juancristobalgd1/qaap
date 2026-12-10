// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The stylesheet lives in src (not lib), like the other Qaap frontend modules import theirs.
import '../../src/browser/style/qaap-plugins-marketplace.css';
import { ContainerModule } from '@theia/core/shared/inversify';
import { CommandContribution } from '@theia/core/lib/common/command';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { QaapPluginsClient } from './qaap-plugins-client';
import { QaapPluginsAvailability } from './qaap-plugins-availability';
import { QaapPluginsMarketplaceDialog } from './qaap-plugins-marketplace-dialog';
import { QaapPluginsCommandContribution } from './qaap-plugins-command-contribution';

export default new ContainerModule(bind => {
    bind(QaapPluginsClient).toSelf().inSingletonScope();
    bind(QaapPluginsAvailability).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapPluginsAvailability);
    bind(QaapPluginsMarketplaceDialog).toSelf().inSingletonScope();
    bind(CommandContribution).to(QaapPluginsCommandContribution).inSingletonScope();
});
