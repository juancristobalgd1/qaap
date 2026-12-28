// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { getPlanLabel, QaapPlan } from '@theia/qaap-shared-core/lib/common/qaap-text-utils';

export class QaapPreviewPill {

    create(plan: QaapPlan = 'free'): HTMLSpanElement {
        const node = document.createElement('span');
        node.className = 'qaap-preview-pill';
        node.title = getPlanLabel(plan);
        node.textContent = 'preview ready';
        return node;
    }
}
