// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapUserMcpProbeResult } from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QaapUserMcpEgressBlockedError, QaapUserMcpEgressGuard, QaapUserMcpUnsafeUrlError } from './qaap-user-mcp-egress-guard';

const PROBE_TIMEOUT_MS = 8_000;
const MAX_CONCURRENT_PROBES = 2;

/**
 * Calls a remote MCP server URL ONCE, from the backend, to learn whether it asks for credentials (`401`),
 * before the user adds it and before the UI offers a sign-in. It sends a plain MCP `initialize` request without
 * any credential and reads nothing but the status code: no response body or header ever leaves this class, so a
 * hostile server cannot use the probe to talk to the browser.
 *
 * The call goes through the same {@link QaapUserMcpEgressGuard} as the gateway (https and public hosts only in a
 * hosted backend, every redirect re-validated, the egress proxy as the enforcement point), and at most
 * {@link MAX_CONCURRENT_PROBES} probes run at once so the endpoint cannot be used to fan requests out.
 */
export class QaapUserMcpProbe {

    protected inFlight = 0;

    /**
     * `proxyRequired` tells whether a strict backend is running without its egress proxy: then the proxy's
     * allowlist is not in force, and a probe would reach out where `connect` refuses to (and would let the
     * answer's timing say what the backend can reach).
     */
    constructor(protected readonly guard: QaapUserMcpEgressGuard, protected readonly proxyRequired: () => boolean = () => false) { }

    async probe(rawUrl: string): Promise<QaapUserMcpProbeResult> {
        let url: URL;
        try {
            url = this.guard.assertAllowed(rawUrl.trim());
        } catch {
            return { kind: 'invalid-url' };
        }
        const host = url.hostname;
        if (this.proxyRequired()) {
            return { kind: 'unreachable', host, detail: 'egress-proxy-missing' };
        }
        if (this.inFlight >= MAX_CONCURRENT_PROBES) {
            return { kind: 'unreachable', host, detail: 'busy' };
        }
        this.inFlight++;
        try {
            const response = await this.guard.fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    'MCP-Protocol-Version': '2025-06-18',
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'qaaq-probe', version: '1' } },
                }),
                signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            });
            // The body is never read: release the socket.
            void response.body?.cancel().catch(() => undefined);
            if (response.status === 401) {
                return { kind: 'oauth', host };
            }
            if (response.ok) {
                return { kind: 'open', host };
            }
            return { kind: 'unreachable', host, detail: `http-${response.status}` };
        } catch (error) {
            if (error instanceof QaapUserMcpEgressBlockedError) {
                // A redirect can move the request to a host the person never typed.
                return { kind: 'egress-blocked', host: error.host, ...(error.host !== host ? { advertised: true } : {}) };
            }
            if (error instanceof QaapUserMcpUnsafeUrlError) {
                return { kind: 'invalid-url' };
            }
            const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
            return { kind: 'unreachable', host, detail: timedOut ? 'timeout' : 'network' };
        } finally {
            this.inFlight--;
        }
    }
}
