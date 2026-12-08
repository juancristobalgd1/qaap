// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, type Event } from '@theia/core/lib/common/event';
import { environment } from '@theia/core/lib/common';
import { nls } from '@theia/core/lib/common/nls';
import { MessageService } from '@theia/core/lib/common/message-service';
import { StorageService } from '@theia/core/lib/browser/storage-service';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import {
    QaapCloudLinkService,
    QAAP_CLOUD_DEFAULT_URL,
    type QaapCloudLinkStatus,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import {
    qaapLocalHandoffBringBackPath,
    qaapLocalHandoffMovePath,
    qaapLocalHandoffPreviewPath,
    type QaapLocalHandoffPreview,
    type QaapLocalHandoffResult,
} from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import {
    describeQaapCloudHandoffFailure,
    resolveQaapCloudHandoffUiState,
    resolveQaapCloudOpenUrl,
    type QaapCloudHandoffFailure,
    type QaapCloudHandoffLeaseView,
    type QaapCloudHandoffUiState,
} from '../common/qaap-cloud-handoff-ui-model';
import {
    QaapCloudHandoffChoiceDialog,
    QaapCloudHandoffMoveDialog,
    QaapCloudHandoffPhoneDialog,
    type QaapCloudHandoffMoveChoice,
} from './qaap-cloud-handoff-dialogs';

/** A refused or failed request to the desktop backend's handoff routes. */
export class QaapCloudHandoffRequestError extends Error implements QaapCloudHandoffFailure {
    constructor(readonly code: string, message: string | undefined, readonly status: number, readonly paths?: readonly string[]) {
        super(message ?? code);
        this.name = 'QaapCloudHandoffRequestError';
    }
}

export type QaapCloudHandoffMoveOutcome = 'moved' | 'cancelled' | 'failed' | 'unavailable';
export type QaapCloudHandoffBringBackOutcome = 'returned' | 'cancelled' | 'failed' | 'unavailable';

/** Where a new task from the Work Hub composer runs: this computer (default) or Qaaq cloud. */
export type QaapCloudHandoffNewTaskTarget = 'local' | 'cloud';

export interface QaapCloudHandoffMoveRequest {
    readonly conversationId: string;
    /** The project the conversation belongs to (its source repository path): "Remember for this project" is keyed by it. */
    readonly projectKey: string;
    /** Start a cloud turn right after the move with this message (new task created for the cloud). */
    readonly start?: string;
}

const REMEMBERED_PROJECTS_KEY = 'qaap.cloudHandoff.confirmedProjects';

function normalizeProjectKey(key: string): string {
    return key.trim().replace(/[\\/]+$/, '');
}

/**
 * Desktop ↔ cloud handoff in the Work Hub (`doc/qaap-cloud-handoff.md`, step 4). Available only in the Electron desktop
 * app with `QAAP_CLOUD_HANDOFF` on (the Electron main process reports it through {@link QaapCloudLinkService}); every
 * entry point renders nothing otherwise.
 *
 * Owns the flows behind the UI: "Move to cloud" (link first → confirmation from a dry-run preview, once per project when
 * remembered → move), "Bring back" (offering to stop a running cloud turn), the new-task "This Mac | Cloud" choice, and
 * the transfer this window has in flight, so the views show a spinner before the lease changes on the backend.
 */
@injectable()
export class QaapCloudHandoffService {

    @inject(QaapCloudLinkService) @optional()
    protected readonly linkService: QaapCloudLinkService | undefined;

    @inject(StorageService) @optional()
    protected readonly storage: StorageService | undefined;

    @inject(MessageService) @optional()
    protected readonly messageService: MessageService | undefined;

    @inject(WindowService) @optional()
    protected readonly windowService: WindowService | undefined;

    protected status: QaapCloudLinkStatus | undefined;
    protected readonly inFlight = new Map<string, 'moving' | 'returning'>();
    protected readonly newTaskTargets = new Map<string, QaapCloudHandoffNewTaskTarget>();
    protected rememberedProjects: Promise<Set<string>> | undefined;
    protected linkSettingsOpener: (() => unknown) | undefined;

    protected readonly onDidChangeEmitter = new Emitter<string | undefined>();
    /** Fires with a conversation id when its handoff state may have changed, or `undefined` when availability did. */
    readonly onDidChange: Event<string | undefined> = this.onDidChangeEmitter.event;

    @postConstruct()
    protected init(): void {
        if (this.isDesktop() && this.linkService) {
            void this.refreshStatus();
        }
    }

    /** Running in the Electron desktop app (overridable for specs). */
    protected isDesktop(): boolean {
        return environment.electron.is();
    }

    /**
     * The web/mobile app (qaaq.dev), which holds the cloud copy of a moved conversation. Never true in the desktop
     * app, even with the handoff flag off: there a returned conversation is simply local.
     */
    isCloudSide(): boolean {
        return !this.isDesktop();
    }

    /** Desktop app with `QAAP_CLOUD_HANDOFF` on: the handoff UI renders. */
    isAvailable(): boolean {
        return this.isDesktop() && !!this.linkService && !!this.status?.enabled;
    }

    /** Linked to a qaaq.dev account (as of the last status check). */
    isLinked(): boolean {
        return this.isAvailable() && !!this.status?.linked;
    }

    cloudUrl(): string {
        return this.status?.cloudUrl ?? QAAP_CLOUD_DEFAULT_URL;
    }

    async refreshStatus(): Promise<QaapCloudLinkStatus | undefined> {
        if (!this.isDesktop() || !this.linkService) {
            return undefined;
        }
        const wasAvailable = this.isAvailable();
        const wasLinked = this.isLinked();
        try {
            this.status = await this.linkService.getStatus();
        } catch {
            this.status = undefined;
        }
        if (wasAvailable !== this.isAvailable() || wasLinked !== this.isLinked()) {
            this.onDidChangeEmitter.fire(undefined);
        }
        return this.status;
    }

    /** What the views show for a conversation: its lease, or the transfer this window has in flight. */
    stateOf(conversation: { readonly id: string; readonly handoff?: QaapCloudHandoffLeaseView }): QaapCloudHandoffUiState {
        return resolveQaapCloudHandoffUiState(conversation.handoff, this.inFlight.get(conversation.id));
    }

    /** Opens Settings → Profile → Qaaq cloud account; set by the Work Hub that owns the settings sheet. */
    setLinkSettingsOpener(opener: (() => unknown) | undefined): void {
        this.linkSettingsOpener = opener;
    }

    /** Deep link to this conversation on qaaq.dev (or the Work Hub root when no id is passed). */
    cloudConversationUrl(conversationId?: string): string {
        return resolveQaapCloudOpenUrl(this.cloudUrl(), conversationId);
    }

    /** Opens the moved conversation (or the cloud's Work Hub) in the system browser. */
    openOnWeb(conversationId?: string): void {
        const url = this.cloudConversationUrl(conversationId);
        if (this.windowService) {
            this.windowService.openNewWindow(url, { external: true });
        } else {
            window.open(url, '_blank', 'noopener');
        }
    }

    /** Shows a QR code + copyable deep link to continue this conversation directly on a phone. */
    showContinueOnPhone(conversationId: string): void {
        const url = this.cloudConversationUrl(conversationId);
        void new QaapCloudHandoffPhoneDialog({
            url,
            onOpenBrowser: () => this.openOnWeb(conversationId),
            onCopyUrl: async () => {
                try {
                    await navigator.clipboard?.writeText(url);
                } catch {
                    // Clipboard may be unavailable in restricted contexts; URL remains selectable in the dialog.
                }
            },
        }).open();
    }

    // -----------------------------------------------------------------------------------------------------------
    // New task: "This Mac | Cloud"
    // -----------------------------------------------------------------------------------------------------------

    newTaskTarget(projectKey: string): QaapCloudHandoffNewTaskTarget {
        return this.isAvailable() ? this.newTaskTargets.get(normalizeProjectKey(projectKey)) ?? 'local' : 'local';
    }

    /** Picks where new tasks of a project run. Cloud needs a linked account: when missing, the link prompt shows instead. */
    async chooseNewTaskTarget(projectKey: string, target: QaapCloudHandoffNewTaskTarget): Promise<QaapCloudHandoffNewTaskTarget> {
        const key = normalizeProjectKey(projectKey);
        if (target === 'cloud') {
            await this.refreshStatus();
            if (!this.isAvailable()) {
                return 'local';
            }
            if (!this.isLinked()) {
                await this.promptLink();
                return this.newTaskTarget(key);
            }
        }
        this.newTaskTargets.set(key, target);
        this.onDidChangeEmitter.fire(undefined);
        return target;
    }

    // -----------------------------------------------------------------------------------------------------------
    // Flows
    // -----------------------------------------------------------------------------------------------------------

    /**
     * "Move to cloud": link first when needed, confirm with a dry-run preview (skipped for a remembered project), then
     * move (and start a cloud turn with `start`).
     */
    async moveToCloud(request: QaapCloudHandoffMoveRequest): Promise<QaapCloudHandoffMoveOutcome> {
        if (!this.isAvailable()) {
            return 'unavailable';
        }
        const { conversationId } = request;
        if (this.inFlight.has(conversationId)) {
            return 'cancelled';
        }
        await this.refreshStatus();
        if (!this.isLinked()) {
            await this.promptLink();
            return 'cancelled';
        }
        if (!(await this.isProjectRemembered(request.projectKey))) {
            let preview: QaapLocalHandoffPreview;
            try {
                preview = await this.post<QaapLocalHandoffPreview>(qaapLocalHandoffPreviewPath(conversationId), {});
            } catch (error) {
                this.notifyFailure(error);
                return 'failed';
            }
            const choice = await this.confirmMove(preview);
            if (!choice) {
                return 'cancelled';
            }
            if (choice.remember) {
                await this.rememberProject(request.projectKey);
            }
        }
        this.setInFlight(conversationId, 'moving');
        // A new task for the cloud is not open yet (no banner): say what is happening until the move answers.
        const progress = !!request.start?.trim();
        if (progress) {
            this.notifyProgress(nls.localize('qaap/handoff/banner/moving', 'Moving to the cloud…'));
        }
        try {
            const start = request.start?.trim();
            await this.post<QaapLocalHandoffResult>(qaapLocalHandoffMovePath(conversationId), start ? { start: { message: start } } : {});
            this.notifySuccess(nls.localize('qaap/handoff/moved', 'Moved to Qaaq cloud'));
            return 'moved';
        } catch (error) {
            if (progress) {
                this.endProgress();
            }
            this.notifyFailure(error);
            return 'failed';
        } finally {
            this.setInFlight(conversationId, undefined);
        }
    }

    /** "Bring back": when a cloud turn is running, offers to stop it ("Bring back now"). */
    async bringBack(conversationId: string): Promise<QaapCloudHandoffBringBackOutcome> {
        if (!this.isAvailable()) {
            return 'unavailable';
        }
        if (this.inFlight.has(conversationId)) {
            return 'cancelled';
        }
        let force = false;
        for (;;) {
            this.setInFlight(conversationId, 'returning');
            try {
                const result = await this.post<QaapLocalHandoffResult>(qaapLocalHandoffBringBackPath(conversationId), { force });
                this.setInFlight(conversationId, undefined);
                this.notifySuccess(result.ok && result.applied === 'conflict'
                    ? nls.localize('qaap/handoff/broughtBackConflict',
                        'Back on this computer. Your local copy changed meanwhile, so the cloud work is in a separate worktree to review.')
                    : nls.localize('qaap/handoff/broughtBack', 'Back on this computer'));
                return 'returned';
            } catch (error) {
                this.setInFlight(conversationId, undefined);
                if (!force && error instanceof QaapCloudHandoffRequestError && error.code === 'busy' && error.status === 409) {
                    if (await this.confirmForceBringBack()) {
                        force = true;
                        continue;
                    }
                    return 'cancelled';
                }
                this.notifyFailure(error);
                return 'failed';
            }
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Seams (dialogs, notifications, HTTP): overridable, replaced in specs.
    // -----------------------------------------------------------------------------------------------------------

    /** "Link this computer first" with a "Link to qaaq.dev" button that opens Settings → Profile. */
    protected async promptLink(): Promise<void> {
        const link = await new QaapCloudHandoffChoiceDialog({
            title: nls.localize('qaap/handoff/linkFirst/title', 'Link this computer to qaaq.dev'),
            message: nls.localize('qaap/handoff/linkFirst/message',
                'To move conversations to Qaaq cloud, link this desktop app to your qaaq.dev account first. It takes one approval in your browser.'),
            confirmLabel: nls.localize('qaap/handoff/link', 'Link to qaaq.dev'),
        }).open();
        if (link) {
            this.linkSettingsOpener?.();
        }
    }

    protected confirmMove(preview: QaapLocalHandoffPreview): Promise<QaapCloudHandoffMoveChoice | undefined> {
        return new QaapCloudHandoffMoveDialog(preview).open();
    }

    protected async confirmForceBringBack(): Promise<boolean> {
        return await new QaapCloudHandoffChoiceDialog({
            title: nls.localize('qaap/handoff/force/title', 'A turn is running in the cloud'),
            message: nls.localize('qaap/handoff/force/message',
                'Bringing the conversation back now stops the running cloud turn. What it did so far comes back with it.'),
            confirmLabel: nls.localize('qaap/handoff/force/confirm', 'Bring back now (stops the cloud turn)'),
        }).open() === true;
    }

    /** A progress toast that stays until the next notification (or {@link endProgress}). */
    protected notifyProgress(message: string): void {
        MobileSnackbar.show(message, { kind: 'loading', duration: 0 });
    }

    protected endProgress(): void {
        MobileSnackbar.dismiss();
    }

    protected notifySuccess(message: string): void {
        MobileSnackbar.show(message, { kind: 'success', duration: 2400 });
    }

    protected notifyFailure(error: unknown): void {
        const failure: QaapCloudHandoffFailure = error instanceof QaapCloudHandoffRequestError
            ? error
            : { code: 'cloud_unreachable', message: error instanceof Error ? error.message : String(error) };
        const text = describeQaapCloudHandoffFailure(failure);
        if (this.messageService) {
            void this.messageService.error(text);
        } else {
            MobileSnackbar.show(text, { kind: 'warning', duration: 6000 });
        }
    }

    /** Same-origin JSON POST to the desktop backend (the Electron security cookie goes with it). */
    protected async post<T>(path: string, body: object): Promise<T> {
        let response: Response;
        try {
            response = await fetch(path, {
                method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            });
        } catch (error) {
            throw new QaapCloudHandoffRequestError('cloud_unreachable', error instanceof Error ? error.message : undefined, 0);
        }
        let payload: Record<string, unknown> = {};
        try {
            payload = await response.json() as Record<string, unknown>;
        } catch {
            payload = {};
        }
        if (!response.ok || payload.ok === false) {
            const paths = Array.isArray(payload.paths) ? payload.paths.filter((item): item is string => typeof item === 'string') : undefined;
            throw new QaapCloudHandoffRequestError(typeof payload.error === 'string' ? payload.error : `http_${response.status}`,
                typeof payload.message === 'string' ? payload.message : undefined, response.status, paths);
        }
        return payload as T;
    }

    protected setInFlight(conversationId: string, phase: 'moving' | 'returning' | undefined): void {
        if (phase) {
            this.inFlight.set(conversationId, phase);
        } else {
            this.inFlight.delete(conversationId);
        }
        this.onDidChangeEmitter.fire(conversationId);
    }

    // -----------------------------------------------------------------------------------------------------------
    // "Remember for this project"
    // -----------------------------------------------------------------------------------------------------------

    async isProjectRemembered(projectKey: string): Promise<boolean> {
        return (await this.loadRememberedProjects()).has(normalizeProjectKey(projectKey));
    }

    protected async rememberProject(projectKey: string): Promise<void> {
        const projects = await this.loadRememberedProjects();
        projects.add(normalizeProjectKey(projectKey));
        await this.storage?.setData(REMEMBERED_PROJECTS_KEY, [...projects]);
    }

    protected loadRememberedProjects(): Promise<Set<string>> {
        if (!this.rememberedProjects) {
            this.rememberedProjects = (async () => {
                let stored: unknown;
                try {
                    stored = await this.storage?.getData<string[]>(REMEMBERED_PROJECTS_KEY, []);
                } catch {
                    stored = [];
                }
                return new Set((Array.isArray(stored) ? stored : []).filter((key): key is string => typeof key === 'string'));
            })();
        }
        return this.rememberedProjects;
    }
}
