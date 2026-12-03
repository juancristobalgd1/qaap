// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { inject, injectable } from '@theia/core/shared/inversify';
import { qaapWorkHubSidebarSections } from '@theia/qaap-shared-core/lib/browser/qaap-work-hub-sidebar-sections';
import { QaapRemoteServersSection } from './qaap-remote-servers-section';

/** Registers the "Servers" block with the Work Hub sidebar (`qaap-work-hub` renders whatever is registered). */
@injectable()
export class QaapRemoteServersContribution implements FrontendApplicationContribution {

    @inject(QaapRemoteServersSection)
    protected readonly section: QaapRemoteServersSection;

    protected readonly toDispose = new DisposableCollection();

    onStart(): void {
        this.toDispose.push(qaapWorkHubSidebarSections.register(this.section));
    }

    onStop(): void {
        this.toDispose.dispose();
    }
}
