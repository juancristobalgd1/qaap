// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { readFileSync } from 'node:fs';

const QAAP_BUILD_IDENTITY_FILE = '/etc/qaap-build-identity';

/** Image-baked identity wins over runtime environment variables, which Docker can override. */
export function resolveQaapBuildIdentity(bakedIdentity: string | undefined, runtimeIdentity: string | undefined): string | undefined {
    const baked = bakedIdentity?.trim();
    if (baked && /^[0-9a-f]{7,40}$/i.test(baked)) {
        return baked;
    }
    const runtime = runtimeIdentity?.trim();
    return runtime && /^[0-9a-f]{7,40}$/i.test(runtime) ? runtime : undefined;
}

export function getQaapBuildIdentity(): string | undefined {
    let bakedIdentity: string | undefined;
    try {
        bakedIdentity = readFileSync(QAAP_BUILD_IDENTITY_FILE, 'utf8');
    } catch {
        // Development and older images do not contain the baked identity file.
    }
    return resolveQaapBuildIdentity(bakedIdentity, process.env.QAAP_BUILD_SHA);
}
