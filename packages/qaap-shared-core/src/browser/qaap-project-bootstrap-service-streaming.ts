import type { QaapProjectBootstrapServiceContext } from './qaap-project-bootstrap-service-context';
// Extracted from qaap-project-bootstrap-service.ts

import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import URI from '@theia/core/lib/common/uri';
import { matchesMobileOneColumnLayout } from '@theia/core/lib/browser/shell/mobile-layout-state';
import {
    QaapProjectDescriptor,
    QaapProjectKind,
    resolveQaapPreviewBuildTarget,
} from './qaap-project-bootstrap-types';
import {
    probeQaapDevPreviewPort,
} from './qaap-dev-preview-client';
import {
    isReservedIdePort,
    pickNextDevPort,
    wrapCommandForDevNodeEnv,
} from './qaap-project-bootstrap-port';
import { resolvePreviewClaimWorkspaceRoot } from './qaap-project-bootstrap-helpers';
import type { QaapPreviewPortClaimResult } from '@theia/qaap-adapters/lib/browser/qaap-preview-port-claim-service';
import {
    describeDevProcessExit,
    extractTerminalFailureLine,
    formatQaapPreviewBuildRequiredMessage,
    QaapBootstrapFailureKind,
    terminalOutputNeedsInstall,
} from './qaap-project-bootstrap-dev-errors';
import { normalizePersistedBootstrapPhase } from '../common/qaap-project-bootstrap-phase';
import { clearPreviewResumeExtracted, deferWorkspaceRefreshUntilDevRunRestsExtracted } from './qaap-project-bootstrap-service-tool-pills';
import {
    QAAP_PREVIEW_TERMINAL_KIND,
} from './qaap-preview-terminal-lifecycle';
import {
    shouldIgnoreWorkspaceRefreshForHubPin,
    waitForDevExitOutput,
} from './qaap-project-bootstrap-helpers';
import { DEV_PORT_RECOVERY_MAX_ATTEMPTS } from './qaap-project-bootstrap-service';
import { takePreviewStartupOutputListener } from './qaap-project-bootstrap-service-activity';
import { clearQaapPreviewDismissedByUser, isQaapPreviewDismissedByUser } from './qaap-preview-user-dismissal';
import type { PersistedEntry } from './qaap-project-bootstrap-service';
import { bootstrapPreviewDismissalDirectory } from './qaap-project-bootstrap-service-timeline';
import {
    mayHaveQaapAgentPreview, stopQaapAgentPreview, yieldToQaapAgentPreview, type QaapDevRunIntent,
} from './qaap-project-bootstrap-service-agent-preview';
import { wrapBootstrapInstallWithLock } from './qaap-project-bootstrap-install';

export async function runInstallExtracted(ctx: QaapProjectBootstrapServiceContext): Promise<void> {
        const descriptor = ctx._descriptor;
        if (!descriptor || ctx._phase === 'installing') {
            return;
        }
        if (descriptor.nodeModulesPresent && !ctx._needsInstall) {
            ctx.persistPhase('ready-to-run');
            ctx.setPhase('ready-to-run');
            if (ctx.resolveDevPlan()) {
                await ctx.runDevServer();
            }
            return;
        }
        const installId = ++ctx.installGeneration;
        ctx.setPhase('installing');
        try {
            const installPlan = ctx.resolveInstallPlan();
            if (!installPlan) {
                ctx.setPhase('install-failed');
                ctx._error = 'No install target for this workspace.';
                return;
            }
            const terminal = await ctx.spawnCommandWithRetry({
                title: `Install (${descriptor.packageManager})`,
                // NODE_ENV=production hosts would otherwise skip devDependencies (vite & friends). The lock keeps an
                // agent's `qaaq-bg` install and this one from running in the same tree at once.
                command: wrapBootstrapInstallWithLock(wrapCommandForDevNodeEnv(installPlan.command)),
                cwd: installPlan.cwd,
                reveal: false,
            });
            if (installId !== ctx.installGeneration) {
                ctx.disposeBootstrapTerminal(terminal);
                return;
            }
            ctx.installTerminal = terminal;
            const exitCode = await ctx.waitForExit(terminal);
            if (installId !== ctx.installGeneration || terminal.isDisposed) {
                return;
            }
            // node-pty / Theia can emit `code: undefined` on clean exits (see node-pty#751); treat
            // a missing code as a successful exit so a working install doesn't get flagged as
            // failed just because the kernel didn't surface the exit syscall value.
            if (exitCode !== undefined && exitCode !== 0) {
                const tail = ctx.readTerminalTail(terminal);
                ctx._needsInstall = terminalOutputNeedsInstall(tail);
                ctx._error = extractTerminalFailureLine(tail, `Install exited with code ${exitCode}`);
                ctx.setPhase('install-failed');
                return;
            }
            ctx._needsInstall = false;
            await ctx.refreshDescriptorAfterInstall();
            // The install just re-detected the descriptor, so a refresh it blocked has nothing left to add.
            ctx.deferredWorkspaceRefresh = undefined;
            ctx.persistPhase('ready-to-run');
            ctx.setPhase('ready-to-run');
            // Auto-chain to dev server when a runnable plan is available (single-package script or a
            // selected monorepo app). For monorepos with no app picked yet we stop here so the user
            // can choose which app to preview — running an arbitrary one would be surprising.
            if (ctx.resolveDevPlan()) {
                await ctx.runDevServer();
            }
        } catch (e) {
            const raw = e instanceof Error ? e.message : String(e);
            ctx._error = ctx.toUserFacingDevError(raw);
            ctx.setPhase('install-failed');
        } finally {
            ctx.installTerminal = undefined;
        }
}

/**
 * The explicit "Build and start" after a `build-required` failure: runs the package's declared
 * build, then its preview script, once. A failure is reported, never retried (see failDevRun).
 */
export async function buildAndStartPreviewExtracted(ctx: QaapProjectBootstrapServiceContext, options?: { conversationId?: string }): Promise<void> {
        const command = resolveQaapPreviewBuildTarget(ctx._descriptor, ctx._selectedApp)?.buildAndStartCommand;
        await runDevServerExtracted(ctx, options, command);
}

/** Identity of a dev start: the same app launched with the same command on the same folder. */
function devRunPlanKeyOf(plan: { command: string; cwd: URI }): string {
    return `${plan.cwd.toString()}\n${plan.command}`;
}

export async function runDevServerExtracted(ctx: QaapProjectBootstrapServiceContext,
        options?: { conversationId?: string; userInitiated?: boolean; explicit?: boolean },
        commandOverride?: string): Promise<void> {
        if (options?.conversationId !== undefined) {
            ctx.bindPreviewConversation(options.conversationId);
        }
        const resolved = ctx.resolveDevPlan();
        const plan = resolved && commandOverride ? { ...resolved, command: commandOverride } : resolved;
        const descriptor = ctx._descriptor;
        if (!plan || !descriptor) {
            return;
        }
        const busyForActiveConversation = (ctx._phase === 'starting' || ctx._phase === 'running')
            && ctx.devTerminalConversationId === ctx.activePreviewConversationId;
        if (busyForActiveConversation) {
            return;
        }
        // A start of this very app (same cwd and command, so same root) is still booting, or the
        // install of the active root is running: do not begin another run, which would release the
        // claim and kill the process that is coming up. The caller waits for the run in flight.
        const startInFlight = ctx._phase === 'installing'
            || (ctx._phase === 'starting' && ctx.devRunPlanKey === devRunPlanKeyOf(plan));
        if (startInFlight) {
            console.info('[qaap-bootstrap] start already in flight, reusing it', {
                phase: ctx._phase,
                root: descriptor.rootUri.toString(),
                conversationId: ctx.activePreviewConversationId,
            });
            return;
        }
        ctx.devPortOverride = undefined;
        ctx.automaticPortRecoveryAttempts = 0;
        ctx.previewAutoRetryAttempts = 0;
        if (typeof window !== 'undefined' && ctx.previewAutoRetryTimer !== undefined) {
            window.clearTimeout(ctx.previewAutoRetryTimer);
            ctx.previewAutoRetryTimer = undefined;
        }
        ctx.attemptedDevPorts.clear();
        ctx.portRecoveryFrom = undefined;
        ctx.devRunIntent = commandOverride || options?.explicit ? 'explicit' : options?.userInitiated ? 'user' : 'auto';
        await ctx.startDevServer(plan, descriptor);
}

export async function startDevServerExtracted(ctx: QaapProjectBootstrapServiceContext, plan: { command: string; cwd: URI; expectedPort?: number; kind: QaapProjectKind; isTheiaApp?: boolean },
        descriptor: QaapProjectDescriptor,): Promise<void> {
        const intent = ctx.devRunIntent ?? 'auto';
        ctx.devRunIntent = undefined;
        ctx.devRunTakeover = intent === 'user' || intent === 'explicit' ? ctx.activePreviewConversationId : undefined;
        if (intent === 'explicit' || !mayHaveQaapAgentPreview(ctx)) {
            return launchDevServer(ctx, plan, descriptor, intent);
        }
        const key = `${ctx.activePreviewConversationId}\n${intent}\n${devRunPlanKeyOf(plan)}`;
        if (ctx.devRunPreflight?.key === key) {
            return ctx.devRunPreflight.done;
        }
        const generation = ctx.devRunGeneration;
        const done = (async () => {
            // Stopped, switched or superseded while asking: that decision wins over this start.
            if (!await yieldToQaapAgentPreview(ctx, intent) && generation === ctx.devRunGeneration) {
                await launchDevServer(ctx, plan, descriptor, intent);
            }
        })();
        ctx.devRunPreflight = { key, done };
        try {
            await done;
        } finally {
            if (ctx.devRunPreflight?.done === done) {
                ctx.devRunPreflight = undefined;
            }
        }
}

async function launchDevServer(ctx: QaapProjectBootstrapServiceContext,
        plan: { command: string; cwd: URI; expectedPort?: number; kind: QaapProjectKind; isTheiaApp?: boolean },
        descriptor: QaapProjectDescriptor, intent: QaapDevRunIntent): Promise<void> {
        // The start script runs build output that does not exist and the project did not opt in to
        // building first: fail now with how to build, instead of a server that cannot run (or an
        // implicit build that can exhaust the workspace memory).
        // The folder is re-checked so a build the user ran by hand since detection is honoured.
        const buildTarget = resolveQaapPreviewBuildTarget(descriptor, ctx._selectedApp);
        if (buildTarget?.buildRequired && plan.command !== buildTarget.buildAndStartCommand
            && !(buildTarget.buildOutputUri && await ctx.detector.pathExists(buildTarget.buildOutputUri))) {
            ctx._needsInstall = false;
            ctx._error = formatQaapPreviewBuildRequiredMessage(!!buildTarget.buildAndStartCommand);
            ctx.setPhase('run-failed');
            return;
        }
        ctx.beginDevRun();
        ctx.clearForwardedPorts();
        ctx._portConflictDetected = false;
        ctx._portConflictPort = undefined;
        ctx._error = undefined;
        ctx._reservationFailure = undefined;
        ctx._needsInstall = false;
        ctx._previewReadiness = 'starting';
        ctx._previewWaitTimedOut = false;
        ctx.devOutputTail = '';
        ctx.activeDevPortHint = undefined;
        const runId = ++ctx.devRunGeneration;
        ctx.devRunOomKillBaseline = ctx.readOomKillCount();
        ctx.devRunPlanKey = devRunPlanKeyOf(plan);
        ctx.setPhase('starting');

        let spawnPlan = ctx.buildDevSpawnPlan(plan);
        ctx.activeDevPortHint = spawnPlan.targetPort;
        const label = ctx._selectedApp?.name ?? descriptor.name;
        // Reattach only to THIS section's claim. Using the global `_lastPort` would collapse a new
        // conversation onto another section's live server (shared project, independent previews).
        const sectionPort = ctx.previewClaimByConversation.get(ctx.activePreviewConversationId)?.port;
        if (sectionPort !== undefined && await ctx.tryAttachToExistingServer([sectionPort])) {
            return;
        }

        // A server already answering on the framework's own port that the backend attributes to
        // THIS project (external Vite, a run that outlived a reload) is the preview. Reserving
        // instead makes the allocator skip the occupied port and park a second copy of the app on
        // the next free one (:5174, or :5176 when earlier runs left :5174/:5175 behind). Ownership
        // is verified by the probe inside the attach (a registered identity of this project), so
        // another project's or an unregistered listener is never adopted — the reservation below
        // then moves past the occupied port. A live managed terminal means this run is a
        // restart whose old server may still be shutting down: spawn then, do not attach to it.
        const hasLiveManagedTerminal = ctx.devTerminal !== undefined && !ctx.devTerminal.isDisposed;
        if (spawnPlan.targetPort !== undefined && spawnPlan.targetPort !== sectionPort && !hasLiveManagedTerminal
            && await ctx.tryAttachToExistingServer([spawnPlan.targetPort])) {
            if (runId === ctx.devRunGeneration) {
                ctx._error = undefined;
            }
            return;
        }

        // VPS/container restore can resurrect Dev terminals whose durable claim was already reaped.
        // Reconcile globally before cwd-scoped disposal so orphan listeners do not respawn.
        await ctx.reconcileRestoredPreviewTerminals();

        // Persistent Theia terminals can be reconstructed after a backend/workspace restore after
        // their durable claim has already been reaped. Letting that old Dev terminal keep booting
        // while allocating a fresh claim produces two servers for the same project (observed on the
        // VPS at :3002 and :3003). A live registered process returned above; anything matched here
        // is an unclaimed restored terminal for this exact cwd and must be stopped before restart.
        await ctx.disposeRestoredPreviewTerminals(plan.cwd, `Dev (${label})`);

        ctx.ensurePreviewProcessIdForConversation(ctx.activePreviewConversationId);
        if (spawnPlan.targetPort !== undefined) {
            ctx.attemptedDevPorts.add(spawnPlan.targetPort);
            const reservation = await reserveActivePreviewWithRetryExtracted(ctx, spawnPlan.targetPort, plan.cwd, runId);
            if (runId !== ctx.devRunGeneration) {
                if (reservation.kind === 'claimed' && reservation.previewId) {
                    void ctx.previewPortClaimService.release?.(reservation.previewId);
                }
                return;
            }
            if (reservation.kind !== 'claimed' || reservation.port === undefined
                || !reservation.previewId || !reservation.previewUrl) {
                // The backend refuses to replace the agent's preview with a start nobody asked for.
                if (ctx.devRunTakeover !== ctx.activePreviewConversationId && mayHaveQaapAgentPreview(ctx) && await yieldToQaapAgentPreview(ctx, intent)) {
                    return;
                }
                if (reservation.kind === 'conflict'
                    && await recoverPreviewPortClaimConflictExtracted(ctx, plan, descriptor, spawnPlan.targetPort)) {
                    return;
                }
                const error = reservation.kind === 'conflict'
                    ? nls.localize(
                        'qaap/projectBootstrap/previewPortConflict',
                        'Port {0} is already in use, and Qaap could not reserve an alternate preview port.',
                        String(spawnPlan.targetPort),
                    )
                    : nls.localize('qaap/projectBootstrap/previewReservationFailed', 'Qaap could not reserve an isolated preview port.');
                // A host failure: the agent must not be asked to fix a port the backend refused.
                const kind: QaapBootstrapFailureKind = reservation.kind === 'conflict' ? 'port-conflict' : 'preview-reservation';
                ctx._error = error;
                ctx._reservationFailure = { error, kind };
                ctx.setPhase('run-failed');
                return;
            }
            ctx.rememberActivePreviewClaim({
                previewId: reservation.previewId,
                previewUrl: reservation.previewUrl,
                port: reservation.port,
            });
            // Persist the stable identity URL as soon as the reservation exists. If the user
            // switches projects while the process is still booting, the other section can resolve
            // this exact preview instead of scanning global ports.
            void ctx.hubProjects.recordProjectSession({
                repoKey: ctx.activeProjectId,
                bootstrapPhase: 'starting',
                previewUrl: reservation.previewUrl,
                agentState: 'working',
                lastTask: nls.localize('qaap/projectBootstrap/startingDevServer', 'Starting dev server…'),
            }).catch(() => undefined);
            if (reservation.port !== spawnPlan.targetPort) {
                ctx.devPortOverride = reservation.port;
                spawnPlan = ctx.buildDevSpawnPlan(plan);
                ctx.activeDevPortHint = reservation.port;
                ctx.attemptedDevPorts.add(reservation.port);
            }
        }

        try {
            const spawnOptions = {
                title: `Dev (${label})`,
                command: spawnPlan.command,
                cwd: plan.cwd,
                kind: QAAP_PREVIEW_TERMINAL_KIND,
                // Work Hub owns this terminal; revealing the bottom-panel terminal on mobile can
                // dispose/recreate the widget while it is starting and lose its launch options.
                reveal: false,
            };
            const terminal = matchesMobileOneColumnLayout()
                ? await ctx.spawnCommandWithRetry(spawnOptions)
                : await ctx.spawnCommand(spawnOptions);
            // Adopted below without another await, or abandoned by a superseding run: either way it
            // is no longer an in-flight spawn (an abandoned one may be reaped as an orphan).
            ctx.spawningPreviewTerminals.delete(terminal);
            if (runId !== ctx.devRunGeneration) {
                takePreviewStartupOutputListener(terminal)?.dispose();
                return;
            }
            const processClaim = ctx.activePreviewClaim;
            if (processClaim) {
                ctx.monitorPreviewProcessLifetime(terminal, processClaim.previewId);
                ctx.attachTerminalOsProcessId(terminal, processClaim.previewId, processClaim.port, plan.cwd);
            }
            ctx.devTerminal = terminal;
            ctx.devTerminalConversationId = ctx.activePreviewConversationId;
            ctx.devTerminalListener.dispose();
            const onOutput = takePreviewStartupOutputListener(terminal) ?? terminal.onOutput(data => {
                ctx.appendDevOutput(data);
                ctx.scanDevOutput(data, { expectedPort: spawnPlan.targetPort });
            });
            // Process exit is broadcast through TerminalWatcher (not via onTerminalDidClose, which
            // only fires when the *widget* is disposed). We filter by terminalId so a parallel
            // install terminal exiting doesn't accidentally flip the dev phase.
            // Set once the backend reported the process exit: that report (with the exit code) is
            // the one that fails the run, after the output caught up; the widget close it causes
            // must not race it with a code-less "tab closed".
            let processExitReported = false;
            const onProcessExit = ctx.terminalWatcher.onTerminalExit(event => {
                if (event.terminalId !== terminal.terminalId
                    || runId !== ctx.devRunGeneration
                    || ctx.devRunCancelledByUser) {
                    return;
                }
                if (ctx._phase === 'starting' || ctx._phase === 'running') {
                    processExitReported = true;
                    // The exit notification can arrive before the process output (another channel):
                    // wait until the terminal received it, so a fast startup failure is diagnosable
                    // (and port recovery / auto-install can run) instead of collapsing to the
                    // generic exit-code message.
                    void waitForDevExitOutput(terminal).then(() => {
                        if (runId !== ctx.devRunGeneration || ctx.devRunCancelledByUser) {
                            return;
                        }
                        const exit = describeDevProcessExit(
                            event.code,
                            ctx.readTerminalTail(terminal) || ctx.devOutputTail,
                            ctx.activePreviewClaim?.port ?? spawnPlan.targetPort,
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
                    // A strict-port dev server can exit while its terminal widget is being
                    // disposed (for example after EADDRINUSE). Read the terminal tail before
                    // falling back to the generic close message so conflict recovery and the
                    // visible diagnostic keep the actual process error.
                    const terminalTail = ctx.readTerminalTail(terminal);
                    void ctx.failDevRun(
                        terminalTail || nls.localize(
                            'qaap/projectBootstrap/devServerTabClosed',
                            'Dev server tab closed.',
                        ),
                        plan,
                        runId,
                    );
                }
            });
            ctx.devTerminalListener = new DisposableCollection(onOutput, onProcessExit, onWidgetClose);
            ctx.toDispose.push(ctx.devTerminalListener);
            // Register in the per-conversation map (multi-preview support).
            ctx.registerDevTerminalForConversation(ctx.activePreviewConversationId, terminal, ctx.devTerminalListener, descriptor.rootUri.toString());

            // Fallback: if the user has a known framework we already know the default port; route
            // through the port-forwarding machinery so the fallback shows up in the strip just like
            // a stdout-detected URL would.
            if (spawnPlan.targetPort) {
                ctx.scheduleDevPreviewFallback(runId, spawnPlan.targetPort);
            }
        } catch (e) {
            if (runId !== ctx.devRunGeneration) {
                return;
            }
            const raw = e instanceof Error ? e.message : String(e);
            await ctx.failDevRun(ctx.toUserFacingDevError(raw), plan, runId);
        }
}

/** Waits before the second and third try of a reservation that failed on a transient backend error. */
export const PREVIEW_RESERVATION_RETRY_DELAYS_MS: readonly number[] = [1000, 3000];

/**
 * No answer from the backend (network failure) or a 5xx. Conflict, 401, 403 and 429 are decisions, not transient.
 * The bare error of a run with no id or root is excluded by `canRequest` in the caller.
 */
function isTransientReservationError(reservation: QaapPreviewPortClaimResult): boolean {
    return reservation.kind === 'error' && (reservation.status === undefined || reservation.status >= 500);
}

/**
 * Reserves a preview port, retrying transient backend errors. A run superseded during a wait stops retrying and
 * returns the last result; the caller then drops it (releasing it when it was claimed), as for any superseded run.
 */
export async function reserveActivePreviewWithRetryExtracted(
    ctx: QaapProjectBootstrapServiceContext,
    port: number,
    cwd: URI,
    runId: number,
    retryDelaysMs: readonly number[] = PREVIEW_RESERVATION_RETRY_DELAYS_MS,
): Promise<QaapPreviewPortClaimResult> {
    // Same precondition as reserveActivePreviewExtracted: without a run id or root it sends nothing, so nothing to retry.
    const canRequest = !!ctx.activePreviewRunId && !!resolvePreviewClaimWorkspaceRoot(ctx, cwd);
    let reservation = await ctx.reserveActivePreview(port, cwd);
    for (const delayMs of retryDelaysMs) {
        if (!canRequest || !isTransientReservationError(reservation)) {
            break;
        }
        await ctx.delay(delayMs);
        if (runId !== ctx.devRunGeneration) {
            break;
        }
        reservation = await ctx.reserveActivePreview(port, cwd);
    }
    return reservation;
}

/** A backend claim can detect an occupied port before a terminal exists to emit the usual Vite error. */
export async function recoverPreviewPortClaimConflictExtracted(
    ctx: QaapProjectBootstrapServiceContext,
    plan: { command: string; cwd: URI; expectedPort?: number; kind: QaapProjectKind },
    descriptor: QaapProjectDescriptor,
    conflictedPort: number,
): Promise<boolean> {
    if (ctx.automaticPortRecoveryAttempts >= DEV_PORT_RECOVERY_MAX_ATTEMPTS) {
        return false;
    }
    const alternatePort = pickNextDevPort(conflictedPort, [...ctx.attemptedDevPorts]);
    if (alternatePort === undefined) {
        return false;
    }
    ctx.automaticPortRecoveryAttempts++;
    ctx.portRecoveryFrom = conflictedPort;
    ctx.devPortOverride = alternatePort;
    ctx._phase = 'ready-to-run';
    ctx.devRunIntent = ctx.devRunTakeover ? 'explicit' : 'retry';
    await ctx.startDevServer({ ...plan }, descriptor);
    return true;
}

export function cancelActivePreviewLaunchExtracted(ctx: QaapProjectBootstrapServiceContext): void {
        ctx.devRunCancelledByUser = true;
        ctx.devRunGeneration++;
        ctx.installGeneration++;
        clearPreviewResumeExtracted(ctx);
        stopQaapAgentPreview(ctx);
        ctx.releaseActivePreview('cancelActivePreviewLaunch');
        ctx.cancelDevPreviewFallbacks();
    ctx.cancelDevPreviewHealthMonitor();
    if (typeof window !== 'undefined' && ctx.previewAutoRetryTimer !== undefined) {
        window.clearTimeout(ctx.previewAutoRetryTimer);
        ctx.previewAutoRetryTimer = undefined;
    }
        ctx.cleanupDevTerminal();
        ctx.disposeBootstrapTerminal(ctx.installTerminal);
        ctx.installTerminal = undefined;
        ctx.devTerminalConversationId = undefined;
    ctx._previewUrl = undefined;
    ctx._previewReadiness = undefined;
    ctx._previewWaitTimedOut = false;
        ctx._error = undefined;
        ctx._needsInstall = false;
        if (ctx._phase === 'installing' || ctx._phase === 'starting' || ctx._phase === 'running') {
            ctx.setPhase(ctx._descriptor?.nodeModulesPresent ? 'ready-to-run' : 'detected');
        }
}

export function skipExtracted(ctx: QaapProjectBootstrapServiceContext): void {
        if (ctx._descriptor) {
            ctx.persistPhase('dismissed');
        }
        clearPreviewResumeExtracted(ctx);
        ctx.setPhase('dismissed');
}

export function resetExtracted(ctx: QaapProjectBootstrapServiceContext): void {
        ctx.hubPinnedWorkspaceRoot = undefined;
        ctx.hubProjectRootEmitter.fire(undefined);
        if (ctx._descriptor) {
            ctx.persistPhase(ctx._descriptor.nodeModulesPresent ? 'ready-to-run' : 'detected');
        }
        clearPreviewResumeExtracted(ctx);
        void ctx.refreshFromCurrentWorkspace();
}

export async function focusPreviewExtracted(ctx: QaapProjectBootstrapServiceContext): Promise<void> {
        // Always a user action: the attach path below opens with `{ auto: true }` and would
        // otherwise only stage while a previous close is remembered.
        clearQaapPreviewDismissedByUser(bootstrapPreviewDismissalDirectory(ctx));
        const rememberedPort = ctx._previewUrl ? ctx.extractPort(ctx._previewUrl) : ctx._lastPort;
        if (rememberedPort !== undefined && !isReservedIdePort(rememberedPort)) {
            // The probe endpoint fails closed on unclaimed ports (SEC-8) — re-claim before probing
            // so a backend restart or an expired claim does not lock the owner out of their preview.
            await ctx.claimDevPreviewPort(rememberedPort);
            // The claim may resolve to a different allocated port than the remembered one (stale
            // localStorage, inline PORT=… in the dev script) — probe the authoritative target.
            const target = ctx.resolvePrimaryPreviewTarget(rememberedPort, '');
            const probe = await probeQaapDevPreviewPort(target.port);
            if (probe.ready) {
                await ctx.openPreview(target.url || probe.previewUrl);
                return;
            }
        }
        if (await ctx.tryAttachToExistingServer(ctx.collectProbePorts())) {
            return;
        }
        if (ctx.resolveDevPlan() && (ctx._phase === 'ready-to-run' || ctx._phase === 'run-failed' || ctx._phase === 'running')) {
            await ctx.runDevServer({ userInitiated: true });
            return;
        }
        if (ctx._previewUrl) {
            await ctx.openPreview(ctx._previewUrl);
        }
}

export async function openExistingPreviewExtracted(ctx: QaapProjectBootstrapServiceContext, options?: { auto?: boolean }): Promise<void> {
        if (!options?.auto) {
            clearQaapPreviewDismissedByUser(bootstrapPreviewDismissalDirectory(ctx));
        }
        // Default (user tap): if a ready URL was staged by the auto-open gate, honor the tap and
        // open it now. Agent/tool callers pass `{ auto: true }` to stage without navigating.
        if (ctx._previewUrl) {
            await ctx.openPreview(ctx._previewUrl, true, options);
            ctx._error = undefined;
            ctx._portConflictDetected = false;
            ctx._portConflictPort = undefined;
            return;
        }
        const plan = ctx.resolveDevPlan();
        // Attach path already uses `{ auto: true }` via recordForwardedPort → openPreview, so it
        // stages when the gate forbids navigation (agent/tool). User taps with a staged URL hit
        // the branch above and navigate via openPreview without auto.
        const attached = await ctx.tryAttachToExistingServer(ctx.collectProbePorts(plan));
        if (attached) {
            ctx._error = undefined;
            ctx._portConflictDetected = false;
            ctx._portConflictPort = undefined;
            ctx.cleanupDevTerminal();
            return;
        }
        ctx._error = 'No dev server responded on the expected port.';
        ctx.setPhase('run-failed');
}

export function scheduleRefreshFromCurrentWorkspaceExtracted(ctx: QaapProjectBootstrapServiceContext): void {
        if (typeof window === 'undefined') {
            void ctx.refreshFromCurrentWorkspace();
            return;
        }
        if (ctx.refreshDebounceTimer !== undefined) {
            window.clearTimeout(ctx.refreshDebounceTimer);
        }
        ctx.refreshDebounceTimer = window.setTimeout(() => {
            ctx.refreshDebounceTimer = undefined;
            void ctx.refreshFromCurrentWorkspace();
        }, 450);
}

export async function refreshFromCurrentWorkspaceExtracted(ctx: QaapProjectBootstrapServiceContext): Promise<void> {
        const roots = await ctx.workspaceService.roots;
        const first = roots[0];
        const pinned = ctx.hubPinnedWorkspaceRoot?.toString();
        if (shouldIgnoreWorkspaceRefreshForHubPin(pinned, first?.resource.toString())) {
            return;
        }
        ctx.activeProjectId = first ? `ws:${first.resource.toString()}` : undefined;
        ctx.activeWorkspaceRoot = first?.resource;
        await ctx.refreshFromRoot(first?.resource);
}

/**
 * True when a refresh names the root already in the session and that root has a live dev run: a
 * running preview, or a ready-to-run session whose dev terminal still belongs to this root. Such a
 * refresh is a no-op; resetting would release the claim and dispose the terminal of a live server.
 */
function isSameRootWithLiveDevRunExtracted(ctx: QaapProjectBootstrapServiceContext, nextRootKey: string, currentRootKey: string): boolean {
        if (nextRootKey.length === 0 || nextRootKey !== currentRootKey || ctx._descriptor === undefined) {
            return false;
        }
        if (ctx._phase === 'running') {
            return true;
        }
        if (ctx._phase !== 'ready-to-run') {
            return false;
        }
        for (const entry of ctx.devTerminalByConversationId.values()) {
            if (entry.rootKey === nextRootKey) {
                return true;
            }
        }
        return false;
}

/**
 * Coalesces concurrent same-root refreshes so overlapping callers (e.g. a submit kickoff and a
 * workspace refresh, or a settle relaunch and a poll kickoff) share one detection pass instead of
 * bumping `refreshGeneration` under each other and resolving with an unpopulated `_descriptor`.
 */
/** A preview older than this is not resumed after a restart: it was probably left on purpose. */
const PREVIEW_RESUME_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Roots whose preview was already resumed in this page load, so a repeated restore never restarts it again. */
const previewResumedRoots = new Set<string>();

/**
 * True when a preview that was running before a backend restart may be restarted now. Never installs:
 * without `node_modules` the restore stays in `detected`. A live server found by the attach probe
 * makes the restart unnecessary, which is checked after this gate.
 */
function canResumePreviewAfterRestoreExtracted(ctx: QaapProjectBootstrapServiceContext, persisted: PersistedEntry, descriptor: QaapProjectDescriptor): boolean {
        if (persisted.resumeOnRestore !== true || !descriptor.nodeModulesPresent) {
            return false;
        }
        if (persisted.runningSince === undefined || Date.now() - persisted.runningSince >= PREVIEW_RESUME_MAX_AGE_MS) {
            return false;
        }
        if (persisted.selectedAppPath !== ctx._selectedApp?.relativePath) {
            return false;
        }
        if (isQaapPreviewDismissedByUser(bootstrapPreviewDismissalDirectory(ctx))) {
            return false;
        }
        return !previewResumedRoots.has(descriptor.rootUri.toString());
}

/** Restarts the preview once after a backend restart, unless a live server already answers on its port. */
async function resumePreviewAfterRestoreExtracted(ctx: QaapProjectBootstrapServiceContext, descriptor: QaapProjectDescriptor, lastPort: number | undefined): Promise<void> {
        const root = descriptor.rootUri.toString();
        previewResumedRoots.add(root);
        const plan = ctx.resolveDevPlan();
        if (!plan) {
            return;
        }
        const ports = lastPort !== undefined ? [lastPort] : ctx.collectProbePorts(plan);
        if (await ctx.tryAttachToExistingServer(ports)) {
            return;
        }
        // The user may have started or stopped the preview while the probe was in flight.
        if (ctx._phase !== 'ready-to-run') {
            return;
        }
        console.info('[qaap-bootstrap] resuming the preview after a restart', { root });
        await ctx.startDevServer({ ...plan }, descriptor);
}

const inFlightRefreshByCtx = new WeakMap<QaapProjectBootstrapServiceContext, {
    readonly rootKey: string;
    readonly promise: Promise<void>;
}>();

export async function refreshFromRootExtracted(ctx: QaapProjectBootstrapServiceContext, resource: URI | undefined): Promise<void> {
        const nextRootKey = resource?.toString() ?? '';
        const currentRootKey = ctx._descriptor?.rootUri.toString() ?? '';
        if (
            (ctx._phase === 'installing' || ctx._phase === 'starting')
            && resource
            && nextRootKey.length > 0
            && nextRootKey === currentRootKey
        ) {
            // Applying the refresh now would kill the live run; replay it once the run is at rest.
            deferWorkspaceRefreshUntilDevRunRestsExtracted(ctx, resource);
            return;
        }
        if (isSameRootWithLiveDevRunExtracted(ctx, nextRootKey, currentRootKey)) {
            // Nothing changed for this project: a reset here would drop its claim and dispose its
            // dev terminal, so the live server is released and restarted on every poll tick.
            return;
        }
        const existing = inFlightRefreshByCtx.get(ctx);
        if (existing && existing.rootKey === nextRootKey) {
            return existing.promise;
        }
        const promise = (async (): Promise<void> => {
            const refreshId = ++ctx.refreshGeneration;
            // This refresh reads the descriptor afresh, so a replay postponed by an earlier run is moot.
            ctx.deferredWorkspaceRefresh = undefined;
            ctx.resetBootstrapSessionForWorkspace('refreshFromRoot', resource?.toString() ?? ctx._descriptor?.rootUri.toString());
            ctx.clearForwardedPorts();
            if (!resource) {
                ctx._descriptor = undefined;
                ctx._previewUrl = undefined;
                ctx._selectedApp = undefined;
                ctx.setPhase('idle');
                return;
            }
            const devRunGeneration = ctx.devRunGeneration;
            const installGeneration = ctx.installGeneration;
            const descriptor = await ctx.detector.detect(resource);
            if (refreshId !== ctx.refreshGeneration) {
                // A newer refresh started while `detect` was in flight, possibly for another root.
                // It owns the session now; applying this older snapshot would overwrite it.
                return;
            }
            if ((devRunGeneration !== ctx.devRunGeneration || installGeneration !== ctx.installGeneration)
                && ctx._descriptor?.rootUri.toString() === nextRootKey) {
                // A run/install for this same root started while `detect` was in flight. Applying this
                // older snapshot would flip `starting` back to `ready-to-run` under the live process:
                // its "Local: http://…" line is then ignored, the preview never stages, and the server
                // is orphaned on its port. Replay the refresh once the run is at rest instead, so real
                // descriptor changes (package.json, .qaap/preview.json, node_modules) still land.
                deferWorkspaceRefreshUntilDevRunRestsExtracted(ctx, resource);
                return;
            }
            ctx._descriptor = descriptor;
            ctx._previewUrl = undefined;
            ctx._error = undefined;
            ctx._selectedApp = undefined;
            ctx._lastPort = undefined;
            ctx._portConflictDetected = false;
            ctx._portConflictPort = undefined;
            if (!descriptor) {
                const hint = await ctx.getMissingDescriptorHint(resource);
                if (refreshId !== ctx.refreshGeneration) {
                    return;
                }
                ctx._missingDescriptorHint = hint;
                ctx.setPhase('idle');
                return;
            }
            ctx._missingDescriptorHint = undefined;
            const persisted = ctx.readPersisted(descriptor.rootUri.toString());
            // Restore the previously selected monorepo app when it still exists; this avoids the user
            // having to repick after a reload.
            if (persisted?.selectedAppPath) {
                ctx._selectedApp = descriptor.apps.find(app => app.relativePath === persisted.selectedAppPath);
            }
            if (persisted?.lastPort !== undefined) {
                ctx._lastPort = isReservedIdePort(persisted.lastPort)
                    ? undefined
                    : persisted.lastPort;
            }
            if (!ctx._selectedApp && descriptor.apps.length === 1) {
                // Only one runnable app — pick it implicitly so the user gets one-tap "Run & Preview".
                ctx._selectedApp = descriptor.apps[0];
            }
            if (persisted && persisted.name === descriptor.name) {
                // Transient phases (`running`, `starting`, `installing`) are not real after a reload:
                // the spawned terminal is gone, the dev URL no longer responds, and the user is back
                // at "ready to launch". Downgrade them so the banner reappears with a `Run & Preview`
                // (or `Install`) action instead of silently restoring a dead `running` state.
                const restored = normalizePersistedBootstrapPhase(persisted.phase, descriptor.nodeModulesPresent);
                ctx.setPhase(restored);
                if (canResumePreviewAfterRestoreExtracted(ctx, persisted, descriptor)) {
                    void resumePreviewAfterRestoreExtracted(ctx, descriptor, persisted.lastPort);
                    return;
                }
                ctx.scheduleDevPreviewWarmup();
                return;
            }
            ctx.setPhase(descriptor.nodeModulesPresent ? 'ready-to-run' : 'detected');
            ctx.scheduleDevPreviewWarmup();
        })();
        inFlightRefreshByCtx.set(ctx, { rootKey: nextRootKey, promise });
        try {
            await promise;
        } finally {
            if (inFlightRefreshByCtx.get(ctx)?.promise === promise) {
                inFlightRefreshByCtx.delete(ctx);
            }
        }
}

