// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The `qaap-dev-preview-endpoint-*.ts` modules were split out of `QaapDevPreviewEndpoint` for size,
// but each extracted function still needs to call back into (now-public) endpoint members. This
// interface pins down exactly that surface. `import type` only: these are compile-time-only
// dependencies and must not create a runtime import cycle with the endpoint module, which already
// imports constants back out of the extracted files.
import type { Request, Response } from '@theia/core/shared/express';
import type * as http from 'http';
import type * as net from 'net';
import type { QaapGithubAuthGuard } from './qaap-github-auth-guard';
import type { QaapDevPreviewPortRegistry, QaapDevPreviewRecord } from './qaap-dev-preview-port-registry';
import type { QaapProcessPreviewIdentity } from '../common/qaap-preview-identity';
import type { QaapDevServerProbeState } from './qaap-dev-preview-endpoint-timeline';
import type { QaapPreviewPidLiveness } from './qaap-dev-preview-process-liveness';

/** A process-preview registration still waiting for its port (see `allocatePreviewPort`). */
export type QaapDevPreviewAllocation = QaapProcessPreviewIdentity & {
    readonly previewId: string;
    readonly ownerLogin: string;
    /** Canonical (realpath) app root, as produced by `canonicalizeQaapPreviewRoot`. */
    readonly root: string;
    readonly osProcessId?: number;
};

/**
 * The subset of `QaapDevPreviewEndpoint` used (via `ctx.`) by the extracted
 * `qaap-dev-preview-endpoint-render.ts` / `-timeline.ts` / `-streaming.ts` modules.
 */
export interface QaapDevPreviewEndpointContext {

    readonly auth: QaapGithubAuthGuard;

    readonly portRegistry: QaapDevPreviewPortRegistry;

    reaperRunning: boolean;

    requireHttpAuth(req: Request, res: Response): boolean;

    handleClaim(req: Request, res: Response): Promise<void>;

    handleProcessClaim(
        req: Request,
        res: Response,
        owner: string,
        root: string,
        preferredPort: number,
        claim: {
            readonly workspaceId: string;
            readonly projectId: string;
            readonly processId: string;
            readonly conversationId?: string;
        },
    ): Promise<void>;

    supersedeConversationPreviews(scope: {
        readonly previewId: string;
        readonly workspaceId: string;
        readonly projectId: string;
        readonly conversationId: string;
    }, owner: string): void;

    terminatePreviewProcess(record: { readonly osProcessId?: number; readonly port?: number; readonly ownerLogin?: string }): void;

    isPreviewProcessDead(record: { readonly osProcessId?: number; readonly osProcessFingerprint?: string; readonly port?: number; readonly ownerLogin?: string; readonly adopted?: true }): boolean;

    /** Liveness of the record's recorded process; `unknown` when no local pid describes it (adopted, tunnelled, none). */
    previewPidLiveness(record: { readonly osProcessId?: number; readonly osProcessFingerprint?: string; readonly port?: number; readonly ownerLogin?: string; readonly adopted?: true }): QaapPreviewPidLiveness;

    /**
     * Canonical working directories of the processes listening on `port`. Empty when unknown
     * (nothing listens, a tunnelled tenant runtime, an unreadable listener): callers fail closed.
     */
    resolvePortListenerCwds(port: number, ownerLogin?: string): string[];

    /**
     * Hands `port` back to `claimingRoot` when it is held by a process-less identity of ANOTHER
     * project of the same owner and the server answering there provably runs from `claimingRoot`.
     * Detaches the identity without signalling the listener. True when it released one.
     */
    releaseSupersededProcesslessPreview(port: number, owner: string, claimingRoot: string): Promise<boolean>;

    nextAllocationCandidate(preferredPort: number, offset: number): number;

    /** Reserves and registers the first safe port at or after `preferredPort`; undefined when none is safe. */
    allocatePreviewPort(registration: QaapDevPreviewAllocation, preferredPort: number): Promise<QaapDevPreviewRecord | undefined>;

    handleRelease(req: Request, res: Response): void;

    mayProxyPort(req: Request | http.IncomingMessage, port: number): boolean;

    previewForRequest(req: Request | http.IncomingMessage, previewId: string): QaapDevPreviewRecord | undefined;

    reapStoppedPreviews(): Promise<void>;

    handleProbe(req: Request, res: Response): Promise<void>;

    handleCurrentProjectPreview(req: Request, res: Response): Promise<void>;

    handleIdentityProbe(req: Request, res: Response): Promise<void>;

    handleMemoryStatus(req: Request, res: Response): Promise<void>;

    handleProxy(req: Request, res: Response): void;

    handleIdentityProxy(req: Request, res: Response): void;

    resolveTargetHost(port: number, ownerLogin?: string): Promise<string | undefined>;
    /** Agent reaching the dev server on `port` (tunnelled runtimes), or undefined for loopback. */
    upstreamAgentFor(port: number, ownerLogin?: string): http.Agent | undefined;

    invalidateTargetHost(port: number): void;

    handleWebSocketUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void;

    /** Theia's WebSocket validators for an upgrade of the IDE's own origin; resolves `false` after answering 403 and closing the socket. */
    admitWebSocketUpgrade(req: http.IncomingMessage, socket: net.Socket): Promise<boolean>;

    proxyWebSocket(req: http.IncomingMessage, socket: net.Socket, head: Buffer, port: number, path: string): Promise<void>;

    forwardHttp(
        incoming: Request,
        outgoing: Response,
        targetPort: number,
        targetPath: string,
        publicPrefix?: string,
    ): Promise<void>;

    shouldRewriteProxyBody(proxyRes: http.IncomingMessage): boolean;

    rewriteDevPreviewLocation(location: string, targetPort: number, publicPrefix?: string): string;

    rewriteDevPreviewBody(body: string, targetPort: number, publicPrefix?: string): string;

    rewriteViteHmrClient(body: string, publicPrefix: string): string;

    rewritePreviewFrameHeaders(headers: http.OutgoingHttpHeaders, parentOrigin: string): void;

    isIdeListenPort(port: number): boolean;

    probeLocalDevServer(port: number, ownerLogin?: string): Promise<boolean>;

    /** Three-way liveness: `busy` when the port accepts connections but has not answered yet. */
    probeLocalDevServerState(port: number, ownerLogin?: string): Promise<QaapDevServerProbeState>;

    /** True when a new dev server could bind `port` (real bind test; tunnelled runtimes always pass). */
    isPortBindable(port: number, ownerLogin?: string, root?: string): Promise<boolean>;
    /** True when every unclaimed listener of this runtime belongs to `login` (single-tenant backend). */
    ownsUnclaimedPorts(login: string | undefined): boolean;

    resolvePublicOrigin(req: Request): string;

    buildIdentityPreviewUrl(req: Request, record: Pick<QaapDevPreviewRecord, 'previewId' | 'accessToken'>): string;

    /** Isolated-host base domain; with a request, the local default may derive it from the Host. */
    previewBaseDomain(req?: Request | http.IncomingMessage): string | undefined;

    /** Host label of an isolated preview host request (the label is the access capability). */
    previewHostLabel(req: Request | http.IncomingMessage): string | undefined;

    firstHeaderValue(value: string | string[] | undefined): string | undefined;

    /**
     * Serves an isolated host whose label is a static workspace-file grant (not a dev server); false
     * when the label is no such grant. Optional: absent, every unregistered label is unknown.
     */
    serveStaticFilePreview?(hostLabel: string, req: Request, res: Response): boolean;
}
