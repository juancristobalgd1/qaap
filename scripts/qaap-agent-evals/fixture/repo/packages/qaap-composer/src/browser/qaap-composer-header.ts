// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { formatSessionLabel } from '@theia/qaap-shared-core/lib/common/qaap-session-label';
import { getPlanLabel, QaapPlan } from '@theia/qaap-shared-core/lib/common/qaap-text-utils';

export function composerHeader(title: string, plan: QaapPlan): string {
    return `${formatSessionLabel(title, 32)} · ${getPlanLabel(plan)}`;
}
