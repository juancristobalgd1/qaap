import type { QaapProjectBootstrapServiceContext } from './qaap-project-bootstrap-service-context';
// Extracted from qaap-project-bootstrap-service.ts

import { DisposableCollection, type Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import URI from '@theia/core/lib/common/uri';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { syncQaapMiniBrowserPreviewSuspension } from '@theia/qaap-adapters/lib/browser/qaap-mini-browser-preview-frame';
import {
    parsePreviewIdentityUrl,
    parsePreviewProxyPath,
    resolveEffectivePreviewUrl,
} from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import { staticEntryPathFromDevCommand } from '../common/qaap-project-bootstrap-static';
import { qaapPreviewWidgetKeyFromCoordinates } from '@theia/qaap-adapters/lib/browser/qaap-preview-widget-uri';
import { TerminalWidget } from '@theia/terminal/lib/browser/base/terminal-widget';
import { QaapPreviewWidgetKey, QaapProjectPreviewOpener } from './qaap-project-preview-opener';
import {
    QaapProjectKind,
    resolveQaapPreviewBuildTarget,
} from './qaap-project-bootstrap-types';
import {
    probeQaapDevPreviewPort,
    probeQaapIdentityPreview,
} from './qaap-dev-preview-client';
import {
    isReservedIdePort,
    pickNextDevPort,
} from './qaap-project-bootstrap-port';
import {
    appendLastDevOutput,
    buildDevRunFailureLogFields,
    describeDevProcessExit,
    diagnoseBootstrapFailure,
    diagnoseBuildFirstPreviewFailure,
    formatQaapPreviewBuildRequiredMessage,
    extractDevOutputProbePorts,
    DEV_OUT_OF_MEMORY_NOTICE,
    extractTerminalFailureLine,
    isTerminalDoesNotExistError,
    terminalOutputNeedsInstall,
    terminalOutputNextDevLock,
    terminalOutputOutOfMemory,
} from './qaap-project-bootstrap-dev-errors';
import { peekPreferDesktopIde } from './mobile-projects-open';
import { waitForDevExitOutput } from './qaap-project-bootstrap-helpers';
import { clearQaapPreviewDismissedByUser } from './qaap-preview-user-dismissal';
import { bootstrapPreviewDismissalDirectory } from './qaap-project-bootstrap-service-timeline';
import { resolveDevPreviewPublicOrigin } from '../common/qaap-dev-preview';
import {
    QAAP_PREVIEW_TERMINAL_KIND,
    extractQaapPreviewTerminalPort,
    isQaapBootRestoredPreviewTerminal,
    isQaapRestoredPreviewTerminal,
    isRestoredPreviewProbeOwned,
    shouldDisposeRestoredPreviewTerminal,
} from './qaap-preview-terminal-lifecycle';
import {
    followQaapAgentPreview, isAdoptedQaapAgentPreview, isQaapAgentPreviewAlive, mayHaveQaapAgentPreview, readQaapAgentPreview,
} from './qaap-project-bootstrap-service-agent-preview';
import { buildQaapManagedShellInvocation, resolveWorkspaceHostFsPath } from './qaap-project-bootstrap-shell';
import { DEV_PREVIEW_AUTO_RETRY_DELAY_MS, DEV_PREVIEW_AUTO_RETRY_MAX_ATTEMPTS, DEV_PORT_RECOVERY_MAX_ATTEMPTS, PORT_IN_USE_REGEX, RESTORED_PREVIEW_TERMINAL_STOP_DELAY_MS, TERMINAL_READY_DELAY_MS, TERMINAL_SPAWN_MAX_ATTEMPTS, TERMINAL_SPAWN_RETRY_DELAY_MS } from './qaap-project-bootstrap-service';

const previewStartupOutputListeners = new WeakMap<TerminalWidget, Disposable>();

export interface QaapDevRunFailureOptions {
    /** The process exited with code 0 before its preview answered (see `describeDevProcessExit`). */
    readonly exitedWithoutListening?: boolean;
}

/** Takes the listener installed before a preview process starts, avoiding a fast-exit output gap. */
export function takePreviewStartupOutputListener(terminal: TerminalWidget): Disposable | undefined {
        const listener = previewStartupOutputListeners.get(terminal);
        previewStartupOutputListeners.delete(terminal);
        return listener;
}

export async function failDevRunExtracted(ctx: QaapProjectBootstrapServiceContext, message: string,
        plan: { command: string; cwd: URI; expectedPort?: number; kind: QaapProjectKind },
        runId: number,
        options?: QaapDevRunFailureOptions,): Promise<void> {
        if (runId !== ctx.devRunGeneration || ctx.devRunCancelledByUser) {
            return;
        }
        if (ctx._phase !== 'starting' && ctx._phase !== 'running') {
            return;
        }
        // A dying Dev terminal reports both process exit and widget close (Theia disposes the widget
        // on exit). Both pass the guards above while the first report awaits the attach probe, so
        // without this the second one consumed another auto-retry for the same death.
        if (ctx.failingDevRunId === runId) {
            return;
        }
        ctx.failingDevRunId = runId;
        try {
            await handleDevRunFailure(ctx, message, plan, runId, options);
        } finally {
            if (ctx.failingDevRunId === runId) {
                ctx.failingDevRunId = undefined;
            }
        }
}

/** Whether the failed run died from memory exhaustion, per its output or the backend OOM counter. */
async function devRunRanOutOfMemory(ctx: QaapProjectBootstrapServiceContext, message: string): Promise<boolean> {
    if (terminalOutputOutOfMemory(`${ctx.devOutputTail}\n${message}`)) {
        return true;
    }
    const baseline = await ctx.devRunOomKillBaseline;
    if (baseline === undefined) {
        return false;
    }
    const current = await ctx.readOomKillCount();
    if (current === undefined || current <= baseline) {
        return false;
    }
    // The killed process usually prints nothing (Next's parent exits quietly when its server
    // child is OOM-killed). Record the cause where the user and every diagnosis reads it.
    ctx.appendDevOutput(`\r\n${DEV_OUT_OF_MEMORY_NOTICE}\r\n`);
    return true;
}

async function handleDevRunFailure(ctx: QaapProjectBootstrapServiceContext, message: string,
        plan: { command: string; cwd: URI; expectedPort?: number; kind: QaapProjectKind },
        runId: number,
        options?: QaapDevRunFailureOptions,): Promise<void> {
        // A previously opened iframe is not proof that its process is still alive. Continue through
        // the ownership-scoped probe and failure path so closed/crashed servers release their
        // durable registration instead of leaving a stale "running" preview behind.
        const adopted = isAdoptedQaapAgentPreview(ctx);
        if (mayHaveQaapAgentPreview(ctx) || adopted) {
            // The agent's server is restarting or gone: never guess a command in its place.
            const agent = await readQaapAgentPreview(ctx);
            if (runId !== ctx.devRunGeneration || ctx.devRunCancelledByUser) {
                return;
            }
            const ownRunOutlivedIt = !adopted && agent !== undefined && !isQaapAgentPreviewAlive(agent)
                && agent.previewId !== ctx.activePreviewClaim?.previewId;
            if (adopted || (agent !== undefined && !ownRunOutlivedIt)) {
                followQaapAgentPreview(ctx);
                return;
            }
        }
        ctx._previewUrl = undefined;
        const nextLock = terminalOutputNextDevLock(ctx.devOutputTail);
        const portConflict = ctx._portConflictDetected || PORT_IN_USE_REGEX.test(message) || nextLock;
        const conflictPort = ctx._portConflictPort
            ?? extractDevOutputProbePorts(ctx.devOutputTail)[0]
            ?? ctx.activeDevPortHint
            ?? plan.expectedPort;
        const outOfMemory = !portConflict && await devRunRanOutOfMemory(ctx, message);
        if (runId !== ctx.devRunGeneration || ctx.devRunCancelledByUser) {
            return;
        }
        // An OOM-killed server is gone and every retry is killed the same way (Next.js + Webpack
        // on a 2 GiB tenant): skip the attach probe and the auto-retries so Preview fails now
        // instead of after several full compile attempts. The OOM notice in the output makes
        // the diagnosis below `out-of-memory`, which is never auto-retried.
        if (!portConflict && !outOfMemory) {
            const attached = await ctx.tryAttachToExistingServer(ctx.collectProbePorts(plan));
            if (runId !== ctx.devRunGeneration || ctx.devRunCancelledByUser) {
                return;
            }
            if (attached || ctx._previewUrl) {
                ctx._error = undefined;
                ctx._portConflictDetected = false;
                ctx.cleanupDevTerminal();
                return;
            }
        }
        const descriptor = ctx._descriptor;
        // An opted-in build chained before the server (`npm run build && npm run start`): every retry
        // reruns the whole build (an OOM-killed build is killed again), so its failure is final.
        const buildTarget = resolveQaapPreviewBuildTarget(descriptor, ctx._selectedApp);
        // A recovery relaunch runs only the start half, so this run's command is what decides.
        const startedByBuildAndStart = !!buildTarget?.buildAndStartCommand && plan.command === buildTarget.buildAndStartCommand;
        const buildFirst = buildTarget?.buildScript && plan.command !== buildTarget.previewStartCommand
            ? buildTarget.buildScript
            : startedByBuildAndStart ? 'build' : undefined;
        const buildOrigin = startedByBuildAndStart ? 'build-and-start' : 'preview-config';
        const baseDiagnosis = diagnoseBootstrapFailure(ctx.devOutputTail || message, message);
        const diagnosis = buildFirst ? diagnoseBuildFirstPreviewFailure(baseDiagnosis, buildFirst, buildOrigin) : baseDiagnosis;
        // A clean exit with nothing listening is the same exit next time: report it, don't retry.
        const exitedWithoutListening = options?.exitedWithoutListening === true
            && (diagnosis.kind === 'process-exit' || diagnosis.kind === 'unknown');
        const canAutoRetry = !portConflict
            && !buildFirst
            && !exitedWithoutListening
            && !terminalOutputNeedsInstall(ctx.devOutputTail || message)
            && (diagnosis.kind === 'process-exit' || diagnosis.kind === 'unknown')
            && ctx.previewAutoRetryAttempts < DEV_PREVIEW_AUTO_RETRY_MAX_ATTEMPTS
            && typeof window !== 'undefined';
        console.warn('[qaap-bootstrap] dev run failed', buildDevRunFailureLogFields({
            message,
            output: ctx.devOutputTail || '',
            diagnosisKind: diagnosis.kind,
            command: plan.command,
            cwd: plan.cwd.toString(),
            conversationId: ctx.activePreviewConversationId,
            autoRetryAttempt: ctx.previewAutoRetryAttempts,
            willAutoRetry: !!(canAutoRetry && descriptor),
        }));
        if (canAutoRetry && descriptor) {
            ctx.previewAutoRetryAttempts++;
            ctx.cleanupDevTerminal();
            // Same identity re-claimed moments later: keep its link valid so the open tab survives.
            ctx.releaseActivePreview('failDevRun.autoRetry', { keepAccessToken: true });
            ctx._previewReadiness = 'starting';
            ctx._previewWaitTimedOut = false;
            ctx._error = nls.localize(
                'qaap/projectBootstrap/previewAutoRetry',
                'Preview did not become ready. Retrying automatically ({0}/{1})…',
                String(ctx.previewAutoRetryAttempts),
                String(DEV_PREVIEW_AUTO_RETRY_MAX_ATTEMPTS),
            );
            ctx.setPhase('starting');
            const retryRunId = runId;
            ctx.previewAutoRetryTimer = window.setTimeout(() => {
                ctx.previewAutoRetryTimer = undefined;
                if (retryRunId !== ctx.devRunGeneration || ctx.devRunCancelledByUser || !ctx._descriptor) {
                    return;
                }
                ctx._phase = 'ready-to-run';
                ctx.devRunIntent = 'retry';
                void ctx.startDevServer({ ...plan }, ctx._descriptor);
            }, DEV_PREVIEW_AUTO_RETRY_DELAY_MS * ctx.previewAutoRetryAttempts);
            return;
        }
        // A conflict while the chained server binds means `build &&` already exited 0: recover with
        // the start command alone so the next port never reruns the build. Without a known start
        // command the conflict is reported instead of relaunching the build.
        const recoveryCommand = buildFirst ? buildTarget?.previewStartCommand : plan.command;
        if (portConflict && conflictPort !== undefined && descriptor && !nextLock && recoveryCommand
            && ctx.automaticPortRecoveryAttempts < DEV_PORT_RECOVERY_MAX_ATTEMPTS) {
            const alternatePort = pickNextDevPort(conflictPort, [...ctx.attemptedDevPorts]);
            if (alternatePort !== undefined) {
                ctx.automaticPortRecoveryAttempts++;
                ctx.portRecoveryFrom = conflictPort;
                ctx.devPortOverride = alternatePort;
                ctx.cleanupDevTerminal();
                // startDevServer transitions to `starting` immediately; assigning directly avoids
                // flashing a misleading ready-to-run banner between the two attempts.
                ctx._phase = 'ready-to-run';
                ctx.devRunIntent = 'retry';
                await ctx.startDevServer({ ...plan, command: recoveryCommand }, descriptor);
                return;
            }
        }
        if (runId !== ctx.devRunGeneration || ctx.devRunCancelledByUser) {
            return;
        }
        // The output listener can miss a fast exit (restored or attached terminals): the exit
        // message then carries the only copy of the output, so diagnose it instead of quoting it raw.
        const failureOutput = ctx.devOutputTail || message;
        ctx._needsInstall = terminalOutputNeedsInstall(failureOutput);
        const autoInstallRoot = ctx._needsInstall && descriptor?.installCommand ? descriptor.rootUri.toString() : undefined;
        if (autoInstallRoot && !ctx.devFailureAutoInstalledRoots.has(autoInstallRoot)) {
            // Missing (dev) dependencies are fixed by the install Qaap would offer next anyway; its
            // command already forces NODE_ENV=development, and a good install chains the dev server.
            // Once per root, so a dependency the install cannot provide still surfaces the error.
            ctx.devFailureAutoInstalledRoots.add(autoInstallRoot);
            ctx.releaseActivePreview('failDevRun.autoInstall');
            ctx.cleanupDevTerminal();
            ctx._error = undefined;
            ctx._phase = 'run-failed';
            await ctx.runInstall();
            return;
        }
        const diagnosedError = nextLock
            ? extractTerminalFailureLine(ctx.devOutputTail, ctx.toUserFacingDevError(message))
            : portConflict && conflictPort && !recoveryCommand
                ? `Port :${conflictPort} is already in use. Qaap does not relaunch a preview that builds first on another port; `
                    + 'free the port or stop the other server, then start the preview again.'
                : portConflict && conflictPort
                ? `Port :${conflictPort} is already in use. Qaap exhausted ${DEV_PORT_RECOVERY_MAX_ATTEMPTS} alternate ports; stop stale dev servers, then retry.`
                : exitedWithoutListening
                    ? message
                    : buildFirst
                        ? diagnoseBuildFirstPreviewFailure(
                            diagnoseBootstrapFailure(failureOutput, ctx.toUserFacingDevError(message)), buildFirst, buildOrigin,
                        ).message
                        : diagnosis.kind === 'build-required'
                            // Name Build and start only where the card actually offers it.
                            ? formatQaapPreviewBuildRequiredMessage(!!buildTarget?.buildAndStartCommand)
                            : extractTerminalFailureLine(failureOutput, ctx.toUserFacingDevError(message));
        // A generic diagnosis (one error line, or none) also quotes the last output lines, so the
        // user sees why the dev server stopped without having to find its hidden terminal.
        const quotesOutput = !nextLock && !portConflict && !buildFirst && !exitedWithoutListening
            && (diagnosis.kind === 'process-exit' || diagnosis.kind === 'unknown');
        const enrichedError = ctx.enrichDevRunError(diagnosedError);
        ctx._error = quotesOutput ? appendLastDevOutput(enrichedError, failureOutput) : enrichedError;
        recordDevRunFailure(ctx);
        ctx.releaseActivePreview('failDevRun');
        ctx.setPhase('run-failed');
}

/** Counts a final (post-retry) dev-run failure toward the root's automatic-restart bound. */
function recordDevRunFailure(ctx: QaapProjectBootstrapServiceContext): void {
    const root = ctx._descriptor?.rootUri?.toString();
    if (root !== ctx.devRunFailureStreakRoot) {
        ctx.devRunFailureStreakRoot = root;
        ctx.devRunFailureStreak = 0;
    }
    ctx.devRunFailureStreak++;
}

export async function spawnCommandWithRetryExtracted(ctx: QaapProjectBootstrapServiceContext, options: {
        title: string;
        command: string;
        cwd: URI;
        reveal?: boolean;
    }): Promise<TerminalWidget> {
        let lastError: unknown;
        for (let attempt = 0; attempt < TERMINAL_SPAWN_MAX_ATTEMPTS; attempt++) {
            if (attempt > 0) {
                await ctx.delay(TERMINAL_SPAWN_RETRY_DELAY_MS * attempt);
            }
            try {
                const terminal = await ctx.spawnCommand(options);
                await ctx.delay(TERMINAL_READY_DELAY_MS);
                return terminal;
            } catch (e) {
                lastError = e;
                const message = e instanceof Error ? e.message : String(e);
                if (!isTerminalDoesNotExistError(message)) {
                    throw e;
                }
            }
        }
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function refreshDescriptorAfterInstallExtracted(ctx: QaapProjectBootstrapServiceContext): Promise<void> {
        const roots = ctx.activeWorkspaceRoot ? undefined : await ctx.workspaceService.roots;
        const root = ctx.activeWorkspaceRoot ?? ctx._descriptor?.rootUri ?? roots?.[0]?.resource;
        if (!root) {
            return;
        }
        const descriptor = await ctx.detector.detect(root);
        if (descriptor) {
            ctx._descriptor = descriptor;
        }
}

export function previewWidgetKeyExtracted(ctx: QaapProjectBootstrapServiceContext): QaapPreviewWidgetKey | undefined {
        const workspaceRoot = ctx.activeWorkspaceRoot ?? ctx._descriptor?.rootUri;
        if (!workspaceRoot) {
            return undefined;
        }
        return {
            workspaceId: workspaceRoot.toString(),
            projectId: ctx.previewProjectId(workspaceRoot)
        };
}

export async function openPreviewWidgetExtracted(ctx: QaapProjectBootstrapServiceContext, url: string): Promise<void> {
        let key = ctx.previewWidgetKey();
        if (!key) {
            key = await resolvePreviewWidgetKeyFromUrl(url);
        }
        const handler = ctx.miniBrowser as Partial<QaapProjectPreviewOpener>;
        if (key && typeof handler.openProjectPreview === 'function') {
            console.info('[qaap-preview] open project widget', {
                workspaceId: key.workspaceId,
                projectId: key.projectId,
                url,
            });
            await handler.openProjectPreview(url, key);
            return;
        }
        console.info('[qaap-preview] open legacy widget (no project key)', { url });
        await ctx.miniBrowser.openPreview(url);
}

async function resolvePreviewWidgetKeyFromUrl(url: string): Promise<QaapPreviewWidgetKey | undefined> {
        try {
            const parsed = new URL(url, resolveDevPreviewPublicOrigin());
            // Isolated-origin URLs carry the host label, which the backend accepts as a preview id.
            const identity = parsePreviewIdentityUrl(parsed.toString(), resolveDevPreviewPublicOrigin());
            if (identity) {
                const probe = await probeQaapIdentityPreview(identity.previewId);
                return qaapPreviewWidgetKeyFromCoordinates(probe.workspaceId, probe.projectId);
            }
            const proxy = parsePreviewProxyPath(parsed.pathname);
            if (proxy) {
                const probe = await probeQaapDevPreviewPort(proxy.port);
                return qaapPreviewWidgetKeyFromCoordinates(probe.workspaceId, probe.projectId);
            }
        } catch {
            return undefined;
        }
        return undefined;
}

export async function openPreviewExtracted(ctx: QaapProjectBootstrapServiceContext, url: string,
        isPrimary: boolean = true,
        options?: { auto?: boolean; silent?: boolean; skipProbe?: boolean },): Promise<void> {
        // Same-origin `/qaap-preview/:id/` or an isolated origin whose host label aliases the id.
        const identity = parsePreviewIdentityUrl(url, resolveDevPreviewPublicOrigin());
        if (identity && !options?.skipProbe) {
            const probe = await probeQaapIdentityPreview(identity.previewId);
            if (!probe.ready) {
                await ctx.reconcileSupersededPreviewClaim();
            }
        }
        // Re-claim the target port right before opening: claims are TTL'd server-side and the
        // proxy fails closed, so an open without a live claim 403s the owner's own preview.
        const targetPortForClaim = ctx.extractPort(url);
        if (targetPortForClaim !== undefined && !isReservedIdePort(targetPortForClaim)) {
            await ctx.claimDevPreviewPort(targetPortForClaim);
        }
        const activeClaim = ctx.activePreviewClaim;
        const nestedEntry = staticEntryPathFromDevCommand(ctx._descriptor?.devCommand);
        const targetUrl = resolveEffectivePreviewUrl({
            candidateUrl: url,
            identityUrl: activeClaim && activeClaim.port === targetPortForClaim
                ? activeClaim.previewUrl
                : undefined,
            nestedEntry,
            rememberedUrls: [ctx._previewUrl],
        });
        if (!options?.auto && !options?.silent) {
            // Explicit request ("Open preview", "Focus preview"): lift a previous user close.
            clearQaapPreviewDismissedByUser(bootstrapPreviewDismissalDirectory(ctx));
        }
        if (options?.auto) {
            // An automatic trigger (port detected, attach, agent tool) never opens the preview: it
            // stages the ready URL and flips to `running` so the transcript offers the "View
            // preview" pill, and the user opens it. Opening on its own pulled the user out of an
            // unrelated conversation, often onto a page that was still compiling.
            ctx._previewUrl = targetUrl;
            ctx.persistPhase('running');
            ctx.setPhase('running');
            ctx.syncHubSession('running');
            return;
        }
        try {
            await ctx.openPreviewWidget(targetUrl);
            ctx._previewUrl = targetUrl;
            if (isPrimary) {
                const targetPort = ctx.extractPort(targetUrl);
                if (targetPort !== undefined) {
                    ctx.markPortOpened(targetPort, true);
                }
            }
            ctx.persistPhase('running');
            ctx.setPhase('running');
            ctx.syncHubSession('running');
            if (typeof window !== 'undefined' && !options?.silent) {
                window.dispatchEvent(new CustomEvent('qaap-bootstrap-preview-opened', {
                    detail: { url: targetUrl, userInitiated: !options?.auto },
                }));
            }
            ctx.syncMiniBrowserPreviewSuspensionAfterOpen();
        } catch (e) {
            console.error('[qaap-project-bootstrap] failed to open preview', e);
            ctx._error = e instanceof Error ? e.message : String(e);
            ctx.setPhase('run-failed');
        }
}

export function syncMiniBrowserPreviewSuspensionAfterOpenExtracted(ctx: QaapProjectBootstrapServiceContext): void {
        if (!matchesMobileOneColumnLayout()) {
            return;
        }
        syncQaapMiniBrowserPreviewSuspension(ctx.shell, peekPreferDesktopIde());
}

export async function spawnCommandExtracted(ctx: QaapProjectBootstrapServiceContext, options: {
        title: string;
        command: string;
        cwd: URI;
        kind?: string;
        /** When false, skip `terminalService.open` (avoids mobile races during long installs). */
        reveal?: boolean;
    }): Promise<TerminalWidget> {
        // Spawn the command DIRECTLY (no interactive shell wrapper) so the process actually exits
        // when the command completes. We use a login shell so the user's `node` / `pnpm` / `npm`
        // resolve from `~/.nvm`, `/opt/homebrew/bin`, etc. Without `-l` the PATH would be the
        // minimal one inherited from the IDE, which on macOS often lacks node entirely.
        const terminalCwd = resolveWorkspaceHostFsPath(options.cwd);
        const { shellPath, shellArgs } = ctx.buildShellInvocation(options.command, terminalCwd);
        const terminal = await ctx.terminalService.newTerminal({
            title: options.title,
            cwd: terminalCwd,
            shellPath,
            shellArgs,
            // Preview bootstrap terminals must never run inside a task sandbox (it is destroyed after
            // linger and would kill the install or dev server); the backend honours this exact value only.
            env: { QAAP_TERMINAL_PLACEMENT: 'tenant' },
            destroyTermOnClose: true,
            kind: options.kind,
        });
        if (options.kind === QAAP_PREVIEW_TERMINAL_KIND) {
            const runId = ctx.devRunGeneration;
            const expectedPort = ctx.activeDevPortHint;
            previewStartupOutputListeners.set(terminal, terminal.onOutput(data => {
                if (runId !== ctx.devRunGeneration) {
                    return;
                }
                ctx.appendDevOutput(data);
                ctx.scanDevOutput(data, { expectedPort });
            }));
        }
        if (options.kind === QAAP_PREVIEW_TERMINAL_KIND) {
            // Visible in `terminalService.all` from here on, but not `devTerminal` until the caller
            // adopts it: shield it from restored-terminal cleanup running concurrently.
            ctx.spawningPreviewTerminals.add(terminal);
        }
        try {
            await terminal.start();
        } catch (e) {
            takePreviewStartupOutputListener(terminal)?.dispose();
            ctx.spawningPreviewTerminals.delete(terminal);
            throw e;
        }
        // Mobile mode never attaches a terminal to the shell: the process keeps running detached and its
        // output is mirrored to the hub through the preview log tail.
        if (options.reveal !== false && !matchesMobileOneColumnLayout()) {
            ctx.terminalService.open(terminal, { mode: 'reveal' });
        }
        return terminal;
}

/**
 * True for the terminal this service is running or still spawning. Re-checked after every await in
 * the restored-terminal scans, because `startDevServer` can spawn/adopt one in the meantime.
 */
function isLivePreviewTerminal(ctx: QaapProjectBootstrapServiceContext, terminal: TerminalWidget): boolean {
    return terminal === ctx.devTerminal || terminal.isDisposed || ctx.spawningPreviewTerminals.has(terminal);
}

export async function reconcileRestoredPreviewTerminalsExtracted(ctx: QaapProjectBootstrapServiceContext): Promise<void> {
        const roots = await ctx.workspaceService.roots;
        const workspaceRoots = roots.map(entry => entry.resource.toString());
        if (workspaceRoots.length === 0) {
            return;
        }
        const toDispose: TerminalWidget[] = [];
        for (const terminal of [...ctx.terminalService.all]) {
            if (isLivePreviewTerminal(ctx, terminal)) {
                continue;
            }
            let terminalCwd = terminal.lastCwd?.toString() ?? '';
            try {
                const resolved = await (terminal as TerminalWidget & { readonly cwd?: Promise<URI> }).cwd;
                terminalCwd = resolved?.toString() || terminalCwd;
            } catch {
                // A restoring terminal may not have a backend id yet; use its last known cwd.
            }
            if (!isQaapBootRestoredPreviewTerminal({
                kind: terminal.kind,
                title: terminal.title.label,
                cwd: terminalCwd,
                disposed: terminal.isDisposed,
            }, workspaceRoots)) {
                continue;
            }
            let hasPortMarker = false;
            let port: number | undefined;
            try {
                port = extractQaapPreviewTerminalPort((await terminal.processInfo).arguments);
                hasPortMarker = port !== undefined;
            } catch {
                hasPortMarker = false;
            }
            let probeReady = false;
            let probeOwned = false;
            if (hasPortMarker && port !== undefined) {
                const probe = await probeQaapDevPreviewPort(port);
                probeReady = probe.ready;
                probeOwned = isRestoredPreviewProbeOwned(probe);
            }
            // A dev run may have spawned or adopted this terminal while the probes above awaited.
            if (shouldDisposeRestoredPreviewTerminal({ hasPortMarker, probeReady, probeOwned })
                && !isLivePreviewTerminal(ctx, terminal)) {
                toDispose.push(terminal);
            }
        }
        if (toDispose.length === 0) {
            return;
        }
        for (const terminal of toDispose) {
            ctx.disposeBootstrapTerminal(terminal);
        }
        await new Promise<void>(resolve => window.setTimeout(resolve, RESTORED_PREVIEW_TERMINAL_STOP_DELAY_MS));
}

export async function disposeRestoredPreviewTerminalsExtracted(ctx: QaapProjectBootstrapServiceContext, cwd: URI,
        title: string,
        keepPort?: number,): Promise<TerminalWidget | undefined> {
        const expectedCwd = cwd.toString();
        const matches: TerminalWidget[] = [];
        let retained: TerminalWidget | undefined;
        for (const terminal of [...ctx.terminalService.all]) {
            if (isLivePreviewTerminal(ctx, terminal)) {
                continue;
            }
            let terminalCwd = terminal.lastCwd?.toString() ?? '';
            try {
                const resolved = await (terminal as TerminalWidget & { readonly cwd?: Promise<URI> }).cwd;
                terminalCwd = resolved?.toString() || terminalCwd;
            } catch {
                // A restoring terminal may not have a backend id yet; use its last known cwd.
            }
            if (isQaapRestoredPreviewTerminal({
                kind: terminal.kind,
                title: terminal.title.label,
                cwd: terminalCwd,
                disposed: terminal.isDisposed,
            }, title, expectedCwd)) {
                if (keepPort !== undefined) {
                    try {
                        const terminalPort = extractQaapPreviewTerminalPort((await terminal.processInfo).arguments);
                        // Keep the terminal serving the authoritative claim. Fail closed when a
                        // restored command has no allocator marker: do not kill an unknown process.
                        if (terminalPort === undefined) {
                            continue;
                        }
                        if (terminalPort === keepPort && !retained) {
                            retained = terminal;
                            continue;
                        }
                    } catch {
                        continue;
                    }
                }
                if (isLivePreviewTerminal(ctx, terminal)) {
                    continue;
                }
                matches.push(terminal);
            }
        }
        if (matches.length === 0) {
            return retained;
        }
        for (const terminal of matches) {
            ctx.disposeBootstrapTerminal(terminal);
        }
        await new Promise<void>(resolve => window.setTimeout(resolve, RESTORED_PREVIEW_TERMINAL_STOP_DELAY_MS));
        return retained;
}

export function watchAttachedDevTerminalExtracted(ctx: QaapProjectBootstrapServiceContext, terminal: TerminalWidget,
        plan: { command: string; cwd: URI; expectedPort?: number; kind: QaapProjectKind },): void {
        if (terminal === ctx.devTerminal) {
            return;
        }
        const runId = ctx.devRunGeneration;
        ctx.devTerminal = terminal;
        ctx.devTerminalConversationId = ctx.activePreviewConversationId;
        ctx.devTerminalListener.dispose();
        const onOutput = terminal.onOutput(data => ctx.appendDevOutput(data));
        let processExitReported = false;
        const onProcessExit = ctx.terminalWatcher.onTerminalExit(event => {
            if (event.terminalId === terminal.terminalId && runId === ctx.devRunGeneration) {
                processExitReported = true;
                // Same output race as a fresh run (see startDevServer): report once the output arrived.
                void waitForDevExitOutput(terminal).then(() => {
                    if (runId !== ctx.devRunGeneration) {
                        return;
                    }
                    const exit = describeDevProcessExit(
                        event.code,
                        ctx.readTerminalTail(terminal) || ctx.devOutputTail,
                        ctx.activePreviewClaim?.port ?? plan.expectedPort,
                        event.signal,
                    );
                    void ctx.failDevRun(exit.message, plan, runId, { exitedWithoutListening: exit.exitedWithoutListening });
                });
            }
        });
        const onWidgetClose = terminal.onTerminalDidClose(() => {
            if (runId !== ctx.devRunGeneration || ctx.devRunCancelledByUser || processExitReported) {
                return;
            }
            if (ctx._phase === 'starting' || ctx._phase === 'running') {
                void ctx.failDevRun(nls.localize(
                    'qaap/projectBootstrap/devServerTabClosed',
                    'Dev server tab closed.',
                ), plan, runId);
            }
        });
        ctx.devTerminalListener = new DisposableCollection(onOutput, onProcessExit, onWidgetClose);
        ctx.toDispose.push(ctx.devTerminalListener);
        // Register in the per-conversation map (multi-preview support).
        ctx.registerDevTerminalForConversation(ctx.activePreviewConversationId, terminal, ctx.devTerminalListener);
        const previewId = ctx.activePreviewClaim?.previewId;
        if (previewId) {
            ctx.monitorPreviewProcessLifetime(terminal, previewId);
        }
}

export function toUserFacingDevErrorExtracted(ctx: QaapProjectBootstrapServiceContext, message: string): string {
        if (isTerminalDoesNotExistError(message)) {
            return 'The install/dev terminal was closed too early (often a double tap on Preview or a workspace refresh). Wait a moment, then tap Retry once.';
        }
        if (/ENOENT|no such file or directory/i.test(message)) {
            return 'Project folder not found on the server. Re-open the repo from Projects.';
        }
        if (/command not found|not found:/i.test(message)) {
            const pm = ctx._descriptor?.packageManager ?? 'npm';
            const kind = ctx._descriptor?.kind;
            if (pm === 'native') {
                const runtime = kind === 'python-django' || kind === 'python-fastapi'
                    || kind === 'python-flask' || kind === 'python-generic'
                    ? 'Python'
                    : kind === 'dotnet' ? '.NET' : kind === 'custom' ? 'configured runtime' : kind ?? 'runtime';
                return `${runtime} is not available in the workspace environment. Install its runtime in the Qaap image or update .qaap/preview.json to an available executable.`;
            }
            if (pm === 'pnpm' && /pnpm/.test(message)) {
                return 'pnpm is not available in this environment. Rebuild the Qaap Docker image (Corepack + pnpm) or run Install from a terminal with pnpm in PATH.';
            }
            return `Node/${pm} not available in the server shell. Install Node and ${pm} in the Docker image or run Install first.`;
        }
        return message;
}

export function buildShellInvocationExtracted(ctx: QaapProjectBootstrapServiceContext, command: string, cwd: string): { shellPath: string; shellArgs: string[] } {
        // Keep `cwd` in the terminal options for normal Theia behavior AND make it part of the
        // managed command. The latter is a fail-safe for mobile terminal restoration: live VPS
        // evidence showed a recreated widget falling back to the IDE's `/app/examples/browser`
        // working directory and running another package's npm scripts.
        return buildQaapManagedShellInvocation(command, cwd);
}

