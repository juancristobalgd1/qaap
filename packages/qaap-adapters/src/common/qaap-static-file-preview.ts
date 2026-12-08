// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * `POST` endpoint that grants an isolated-origin URL for a workspace file ("Open Preview" of an HTML
 * file). Body: {@link QaapStaticFilePreviewClaimRequest}; answer: {@link QaapStaticFilePreviewClaimResponse}.
 * The file is then served from `<hostLabel>.<QAAP_PREVIEW_BASE_DOMAIN>`, never from the Qaap origin,
 * so workspace HTML (a cloned repository's or an agent's) cannot use the user's Qaap session.
 */
export const QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH = '/qaap/api/static-preview/claim';

/**
 * Status of a claim when this backend has no isolated preview origin (`QAAP_PREVIEW_BASE_DOMAIN`
 * unset, or a request host without local isolation): the caller keeps its previous behaviour.
 */
export const QAAP_STATIC_FILE_PREVIEW_UNAVAILABLE_STATUS = 501;

export interface QaapStaticFilePreviewClaimRequest {
    /** `file://` URI of the file to preview. */
    readonly uri: string;
}

export interface QaapStaticFilePreviewClaimResponse {
    /** Host label of the isolated origin (the capability); advertised to the control plane for routing. */
    readonly previewId: string;
    /** `https://<hostLabel>.<baseDomain>/<path of the file below the served directory>`. */
    readonly previewUrl: string;
}
