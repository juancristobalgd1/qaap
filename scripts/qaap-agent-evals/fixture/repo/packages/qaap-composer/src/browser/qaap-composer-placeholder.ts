// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { collapseWhitespace, getPlanLabel, QaapPlan } from '@theia/qaap-shared-core/lib/common/qaap-text-utils';

export function composerPlaceholder(plan: QaapPlan, hint: string): string {
    return collapseWhitespace(`${getPlanLabel(plan)}: ${hint}`);
}
