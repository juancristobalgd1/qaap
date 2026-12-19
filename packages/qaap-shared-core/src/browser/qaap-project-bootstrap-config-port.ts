// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapProjectKind } from './qaap-project-bootstrap-types';

export {
    QAAP_VITE_CONFIG_FILE_NAMES,
    parseQaapViteConfigServerPort,
} from '../common/qaap-project-config-port';

/**
 * Whether a project kind's dev server is configured through a Vite config file, so its
 * `server.port` should be honoured when the dev scripts do not pin a port themselves.
 *
 * @param kind the detected project kind
 * @returns `true` for Vite-based kinds (`node-vite`, `node-svelte`)
 */
export function qaapKindReadsViteConfigPort(kind: QaapProjectKind): boolean {
    return kind === 'node-vite' || kind === 'node-svelte';
}
