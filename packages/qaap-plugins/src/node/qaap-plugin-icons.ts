// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import { QAAP_PLUGINS_API_PATH } from '../common/qaap-plugin-types';
import { QAAP_BUILTIN_MARKETPLACE } from '../common/qaap-browser-plugin';
import { QAAP_OFFICE_MARKETPLACE } from '../common/qaap-office-apps';
import { builtinPluginIconFile, builtinPluginIconUrl } from './qaap-builtin-plugins';
import { officeAppIconFile, officeAppIconUrl } from './qaap-office-apps';

const OFFICIAL = 'claude-plugins-official';
const SOURCES: Readonly<Record<string, string>> = require('../../src/icons/claude-plugins-official.json');

export function qaapPluginIconUrl(name: string, marketplace: string, declared: string | undefined): string | undefined {
    if (marketplace === QAAP_BUILTIN_MARKETPLACE) {
        return builtinPluginIconUrl(name);
    }
    if (marketplace === QAAP_OFFICE_MARKETPLACE) {
        return officeAppIconUrl(name);
    }
    return declared ?? (hasOfficialIcon(name, marketplace) ? `${QAAP_PLUGINS_API_PATH}/icons/${marketplace}/${name}.png` : undefined);
}

export function findQaapPluginIcon(name: string, marketplace: string): string | undefined {
    if (marketplace === QAAP_BUILTIN_MARKETPLACE) {
        return builtinPluginIconFile(name);
    }
    if (marketplace === QAAP_OFFICE_MARKETPLACE) {
        return officeAppIconFile(name);
    }
    if (!hasOfficialIcon(name, marketplace)) {
        return undefined;
    }
    const relative = path.join('src', 'icons', `${name}.png`);
    return findQaapPackageFile('@theia/qaap-plugins', relative, {
        directCandidate: path.join(__dirname, '../..', relative),
        startDirectory: __dirname,
    });
}

function hasOfficialIcon(name: string, marketplace: string): boolean {
    return marketplace === OFFICIAL && Object.hasOwn(SOURCES, name);
}
