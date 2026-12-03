// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { ContainerModule } from '@theia/core/shared/inversify';
import { RemoteSSHContribution } from '@theia/remote/lib/electron-browser/remote-ssh-contribution';
import { QaapRemoteSshPreferenceContribution } from '../common/qaap-remote-ssh-preferences';
import { QaapRemoteSSHContribution } from './qaap-remote-ssh-contribution';
import { QaapRemoteServersContribution } from './qaap-remote-servers-contribution';
import { QaapRemoteServersSection } from './qaap-remote-servers-section';
import '../../src/electron-browser/style/qaap-remote-servers.css';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(PreferenceContribution).toConstantValue(QaapRemoteSshPreferenceContribution);

    // Same contribution as upstream's (`RemoteRegistryContribution` points at it), plus connecting to a given host.
    rebind(RemoteSSHContribution).to(QaapRemoteSSHContribution).inSingletonScope();
    bind(QaapRemoteSSHContribution).toService(RemoteSSHContribution);

    bind(QaapRemoteServersSection).toSelf().inSingletonScope();
    bind(QaapRemoteServersContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapRemoteServersContribution);
});
