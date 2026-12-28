// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { TextReplacementContribution } from '@theia/core/lib/browser/preload/text-replacement-contribution';
import { Preloader } from '@theia/core/lib/browser/preload/preloader';
import { QaapMobileBootBudget } from '@theia/qaap-shared-core/lib/browser/qaap-mobile-boot-budget';
import { QaapResumableWebSocketConnectionSource } from '@theia/qaap-shared-core/lib/browser/qaap-resumable-ws-connection-source';
import { QaapPreloader } from '@theia/qaap-shared-core/lib/browser/qaap-preloader';
import { decorateQaapTenantAiUserPreferenceProvider } from '@theia/qaap-shared-core/lib/browser/qaap-tenant-ai-user-preference-provider';
import { SocketWriteBuffer } from '@theia/core/lib/common/messaging/socket-write-buffer';
import { QaapSocketWriteBuffer } from '../../common/qaap-socket-write-buffer';
import { QaapTextReplacementContribution } from './qaap-text-replacement-contribution';

export default new ContainerModule((bind, _unbind, isBound, rebind, _unbindAsync, onActivation) => {
    // Must be registered before anything resolves the User-scope PreferenceProvider: a singleton is cached
    // at its first resolution, and onActivation handlers registered later never see that instance. The
    // preload modules load before the frontend modules, so this is the earliest seam of the desktop build.
    decorateQaapTenantAiUserPreferenceProvider(onActivation);

    bind(QaapTextReplacementContribution).toSelf().inSingletonScope();
    bind(TextReplacementContribution).toService(QaapTextReplacementContribution);

    // A phone booting into the Work Hub does not wait for the backend during preload (or, in the
    // mobile entry, during the contributions' startup hooks): see QaapMobileBootBudget.
    bind(QaapMobileBootBudget).toSelf().inSingletonScope();
    rebind(Preloader).to(QaapPreloader).inSingletonScope();

    // Before the first backend call opens the socket: a cut RPC socket resumes without losing messages.
    QaapResumableWebSocketConnectionSource.rebindInBrowser(rebind);
    // The desktop app keeps Theia's connection sources; their backlog leaves message by message.
    if (isBound(SocketWriteBuffer)) {
        rebind(SocketWriteBuffer).to(QaapSocketWriteBuffer);
    }
});
