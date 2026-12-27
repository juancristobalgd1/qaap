// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { injectable } from '@theia/core/shared/inversify';
import { alignQaapAnimationsToGrid } from '@theia/qaap-shared-core/lib/browser/qaap-animation-grid';

/** Keeps the looping decorations of a working agent stepping on the same instants. */
@injectable()
export class QaapAnimationGridContribution implements FrontendApplicationContribution {

    protected stopAligning: (() => void) | undefined;

    onStart(): void {
        this.stopAligning = alignQaapAnimationsToGrid(document);
    }

    onStop(): void {
        this.stopAligning?.();
        this.stopAligning = undefined;
    }
}
