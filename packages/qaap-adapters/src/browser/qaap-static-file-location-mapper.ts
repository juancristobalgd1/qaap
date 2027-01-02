// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { MaybePromise } from '@theia/core/lib/common/types';
import { FileLocationMapper } from '@theia/mini-browser/lib/browser/location-mapper-service';
import { readQaapHostedRuntime } from '../common/qaap-hosted-runtime';
import { parseQaapIsolatedPreviewUrl } from '../common/qaap-isolated-preview-url';
import {
    QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH,
    QAAP_STATIC_FILE_PREVIEW_UNAVAILABLE_STATUS,
    type QaapStaticFilePreviewClaimResponse,
} from '../common/qaap-static-file-preview';

export type QaapStaticFilePreviewClaimResult =
    | { readonly kind: 'claimed'; readonly previewUrl: string }
    | { readonly kind: 'unavailable' }
    | { readonly kind: 'error'; readonly status?: number };

/**
 * Replaces upstream `FileLocationMapper` (priority 1) for `file://` locations ("Open Preview" of a
 * workspace HTML file).
 *
 * Upstream serves the file from `<uuid>.mini-browser.<hostname>`: on a hosted deployment that host has
 * no DNS or certificate, and serving it from the Qaap origin instead would let a cloned repository's
 * (or an agent's) HTML act with the user's Qaap session. Hosted, the backend grants an isolated preview
 * origin (`<capability>.<QAAP_PREVIEW_BASE_DOMAIN>`, the dev-server preview domain) for the file's
 * repository, and the frame loads it there. Locally and on the desktop (`*.localhost` resolves to
 * loopback), or when the backend has no isolated origin configured, the upstream mapping is kept.
 */
@injectable()
export class QaapStaticFileLocationMapper extends FileLocationMapper {

    override canHandle(location: string): MaybePromise<number> {
        return location.startsWith('file://') ? 2 : 0;
    }

    override async map(location: string): Promise<string> {
        if (!this.isHostedRuntime()) {
            await this.miniBrowserEnvironment?.hostPatternPromise;
            return super.map(location);
        }
        const claim = await this.claimIsolatedUrl(location);
        if (claim.kind === 'unavailable') {
            await this.miniBrowserEnvironment?.hostPatternPromise;
            return super.map(location);
        }
        if (claim.kind === 'error') {
            throw new Error(nls.localize('theia/qaap-adapters/staticFilePreviewFailed',
                'Could not open a preview of this file (HTTP {0}).', String(claim.status ?? 0)));
        }
        return claim.previewUrl;
    }

    protected isHostedRuntime(): boolean {
        return readQaapHostedRuntime();
    }

    protected appOrigin(): string | undefined {
        return typeof window === 'undefined' ? undefined : window.location.origin;
    }

    protected async claimIsolatedUrl(location: string): Promise<QaapStaticFilePreviewClaimResult> {
        let response: Response;
        try {
            response = await this.postClaim(location);
        } catch {
            return { kind: 'error' };
        }
        if (response.status === QAAP_STATIC_FILE_PREVIEW_UNAVAILABLE_STATUS) {
            return { kind: 'unavailable' };
        }
        if (!response.ok) {
            return { kind: 'error', status: response.status };
        }
        let body: Partial<QaapStaticFilePreviewClaimResponse> | undefined;
        try {
            body = await response.json();
        } catch {
            return { kind: 'error', status: response.status };
        }
        // Defense in depth: only ever frame an isolated preview origin, never the Qaap origin itself.
        const previewUrl = body?.previewUrl;
        if (typeof previewUrl !== 'string' || !parseQaapIsolatedPreviewUrl(previewUrl, this.appOrigin())) {
            return { kind: 'error', status: response.status };
        }
        return { kind: 'claimed', previewUrl };
    }

    protected postClaim(location: string): Promise<Response> {
        return fetch(QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ uri: location }),
        });
    }
}
