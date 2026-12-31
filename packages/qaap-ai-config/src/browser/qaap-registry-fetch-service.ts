// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { RequestContext } from '@theia/core/shared/@theia/request';
import { RegistryFetchServiceImpl } from '@theia/ai-registry/lib/common/registry-fetch-service';

export type QaapRegistryResponse = Awaited<ReturnType<RegistryFetchServiceImpl['fetchResponse']>>;

/**
 * The AI registry catalog is several MB, so concurrent callers share one download. Upstream only caches
 * once the response has arrived, which made every caller of a cold cache download it again.
 */
@injectable()
export class QaapRegistryFetchService extends RegistryFetchServiceImpl {

    protected inFlight: { forced: boolean, response: Promise<QaapRegistryResponse> } | undefined;
    protected startedRequests = 0;
    protected storedRequest = 0;
    protected lastAttemptFailed = false;

    /** The catalog is cached: reading entries costs no request. */
    isLoaded(): boolean {
        return this.cachedResponse !== undefined;
    }

    /** Nothing is cached because the last download failed. */
    hasFailed(): boolean {
        return !this.isLoaded() && this.lastAttemptFailed;
    }

    protected override fetchResponse(forceRefresh: boolean): Promise<QaapRegistryResponse> {
        if (this.cachedResponse && !forceRefresh) {
            return Promise.resolve(this.cachedResponse);
        }
        // A forced refresh never joins a request that started before it was asked for, unless that one is a refresh too.
        if (this.inFlight && (this.inFlight.forced || !forceRefresh)) {
            return this.inFlight.response;
        }
        const request = ++this.startedRequests;
        const response = this.download().then(
            data => this.store(request, data),
            error => {
                this.lastAttemptFailed = true;
                throw error;
            }
        );
        const inFlight = { forced: forceRefresh, response };
        this.inFlight = inFlight;
        const settled = () => {
            if (this.inFlight === inFlight) {
                this.inFlight = undefined;
            }
        };
        response.then(settled, settled);
        return response;
    }

    protected async download(): Promise<QaapRegistryResponse> {
        const url = this.buildEndpointUrl();
        const context = await this.requestWithTimeout(url);
        if (!RequestContext.isSuccess(context)) {
            throw new Error(`Failed to fetch AI registry from ${url}: HTTP ${context.res.statusCode ?? 'unknown'}`);
        }
        return RequestContext.asJson<QaapRegistryResponse>(context);
    }

    protected store(request: number, data: QaapRegistryResponse): QaapRegistryResponse {
        this.lastAttemptFailed = false;
        // An older request that resolves after a newer refresh must not bring the old catalog back.
        if (request < this.storedRequest && this.cachedResponse) {
            return this.cachedResponse;
        }
        this.storedRequest = request;
        this.cachedResponse = data;
        this.cachedEntries = undefined;
        this.cachedSkills = undefined;
        this.cachedPlugins = undefined;
        this.onDidChangeEmitter.fire();
        return data;
    }
}
