// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setNativeModelCatalogStoreDirForTests } from '../qaap-agent-native-models';

/**
 * Mocha `require` for `@theia/qaap-cloud-workspace`: keeps native model catalog persistence
 * out of the developer's real `~/.qaap/native-model-catalogs.json` on macOS/Linux/Windows.
 */
const isolatedCatalogStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-spec-native-models-'));
setNativeModelCatalogStoreDirForTests(isolatedCatalogStoreDir);

process.once('exit', () => {
    try {
        fs.rmSync(isolatedCatalogStoreDir, { recursive: true, force: true });
    } catch {
        // Ignore cleanup errors on process exit.
    }
});
