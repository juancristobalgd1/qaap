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
import { QaapRemoteAddProjectContribution } from './qaap-remote-add-project-contribution';
import { QaapRemoteServerPicker } from './qaap-remote-server-picker';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(PreferenceContribution).toConstantValue(QaapRemoteSshPreferenceContribution);

    // Same contribution as upstream's (`RemoteRegistryContribution` points at it), plus connecting to a given host.
    rebind(RemoteSSHContribution).to(QaapRemoteSSHContribution).inSingletonScope();
    bind(QaapRemoteSSHContribution).toService(RemoteSSHContribution);

    bind(QaapRemoteServerPicker).toSelf().inSingletonScope();
    bind(QaapRemoteAddProjectContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapRemoteAddProjectContribution);
});
