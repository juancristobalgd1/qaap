// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QAAP_ACP_FLAVOR_FLAGS, type QaapAcpFlavorId } from '../harness/acp/qaap-acp-flavor-flags';

/**
 * ACP is on by default for Copilot, Grok and Antigravity. A spec that asserts the native contract of one of them
 * (its one-shot argv, its native MCP transport) pins that flavor's kill switch to `0` with this helper. It returns the
 * function that restores the environment, for a `before`/`after` pair or an `afterEach`.
 */
export function pinQaapAcpFlavorsNative(flavors: readonly QaapAcpFlavorId[]): () => void {
    const saved = flavors.map(flavor => ({ key: QAAP_ACP_FLAVOR_FLAGS[flavor], value: process.env[QAAP_ACP_FLAVOR_FLAGS[flavor]] }));
    for (const { key } of saved) {
        process.env[key] = '0';
    }
    return (): void => {
        for (const { key, value } of saved) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    };
}
