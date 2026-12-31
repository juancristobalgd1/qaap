// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { interfaces } from '@theia/core/shared/inversify';
import { ArchiveExtractor } from '@theia/filesystem/lib/node/archive/archive-extractor';
import { QaapArchiveExtractor } from './qaap-archive-extractor';

export function bindQaapArchiveExtractor(bind: interfaces.Bind, isBound: interfaces.IsBound, rebind: interfaces.Rebind): void {
    if (isBound(QaapArchiveExtractor)) {
        return;
    }
    bind(QaapArchiveExtractor).toSelf().inSingletonScope();
    if (isBound(ArchiveExtractor)) {
        rebind(ArchiveExtractor).toService(QaapArchiveExtractor);
    } else {
        bind(ArchiveExtractor).toService(QaapArchiveExtractor);
    }
}
