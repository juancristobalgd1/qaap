// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { environment } from '@theia/core/shared/@theia/application-package/lib/environment';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { ConfirmSaveDialog } from '@theia/core/lib/browser/dialogs';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { Saveable } from '@theia/core/lib/browser/saveable';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { open, OpenerService } from '@theia/core/lib/browser/opener-service';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';
import { UntitledResourceResolver } from '@theia/core/lib/common/resource';
import URI from '@theia/core/lib/common/uri';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { fetchQaapAuthSession, invalidateQaapAuthSessionCache } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { readQaapAuthUser } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { QAAP_FORCED_RELOAD_EVENT } from '@theia/qaap-shared-core/lib/browser/qaap-resumable-ws-connection-source';
import { QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND } from '@theia/qaap-work-hub/lib/browser/qaap-workbench-account-menu';
import { EditorDraft, QaapEditorRecovery } from './qaap-editor-recovery';

const GATE_RETRY_MS = 1000;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;

// Pressing Enter without clicking a button must never discard a backup.
class EditorRecoveryDialog extends ConfirmSaveDialog {
    protected override result = true;
}

/** A backend restart invalidates the RPC channel and forces a page reload, even with dirty editors. */
@injectable()
export class QaapEditorRecoveryContribution implements FrontendApplicationContribution {

    @inject(MonacoTextModelService) protected readonly models: MonacoTextModelService;
    @inject(WorkspaceService) protected readonly workspace: WorkspaceService;
    @inject(UntitledResourceResolver) protected readonly untitled: UntitledResourceResolver;
    @inject(OpenerService) protected readonly opener: OpenerService;
    @inject(ApplicationShell) protected readonly shell: ApplicationShell;
    @inject(WindowService) protected readonly windowService: WindowService;
    @inject(CommandRegistry) protected readonly commands: CommandRegistry;
    @inject(MessageService) protected readonly messages: MessageService;

    protected recovery?: QaapEditorRecovery;
    /** Whose text this page holds: the user the browser had stored when it started, confirmed by the server later. */
    protected account?: string;
    protected confirmed = false;
    protected dialog?: EditorRecoveryDialog;
    protected offering = false;
    protected gateTimer?: number;
    /** Already asked on this page: "Ask on next reload" means it. */
    protected readonly asked = new Set<string>();
    protected readonly toDispose = new DisposableCollection();

    onDidInitializeLayout(): void {
        if (!environment.electron.is()) {
            this.initializeRecovery().catch(() => undefined);
        }
    }

    protected async initializeRecovery(): Promise<void> {
        this.account = this.storedUser();
        // From the start, with or without a workspace or an answer of the server: none of them may cost the user's text.
        for (const type of ['qaap-auth-session-changed', 'storage']) {
            window.addEventListener(type, this.checkAccount);
            this.toDispose.push(Disposable.create(() => window.removeEventListener(type, this.checkAccount)));
        }
        window.addEventListener('pagehide', this.capture);
        window.addEventListener(QAAP_FORCED_RELOAD_EVENT, this.captureBeforeForcedReload);
        this.toDispose.push(Disposable.create(() => window.removeEventListener(QAAP_FORCED_RELOAD_EVENT, this.captureBeforeForcedReload)));
        this.toDispose.push(Disposable.create(() => window.removeEventListener('pagehide', this.capture)));

        const account = await this.requestAccount();
        if (this.toDispose.disposed) {
            return;
        }
        if (!account || this.account && this.account !== account) {
            this.forgetAll();
            return;
        }
        this.account = account;
        this.confirmed = true;
        const recovery = this.recovery = new QaapEditorRecovery(window.sessionStorage, account);
        const timer = window.setInterval(() => recovery.prune(), PRUNE_INTERVAL_MS);
        this.toDispose.push(Disposable.create(() => window.clearInterval(timer)));
        await this.workspace.ready;
        if (this.toDispose.disposed) {
            return;
        }
        // The Work Hub starts without a workspace and opens the project later, in the same page.
        this.toDispose.push(this.workspace.onWorkspaceLocationChanged(() => this.offerDrafts()));
        await this.offerDrafts();
    }

    /** The signed-in account, `undefined` when the server says there is none. Asks until the server answers. */
    protected async requestAccount(): Promise<string | undefined> {
        for (let attempt = 0; ; attempt++) {
            try {
                const { signedIn, user } = await fetchQaapAuthSession();
                return signedIn && user?.login ? this.accountOf(user) : undefined;
            } catch {
                await this.delay(Math.min(1000 * 2 ** attempt, 30_000));
                if (this.toDispose.disposed) {
                    return undefined;
                }
            }
        }
    }

    protected delay(ms: number): Promise<void> {
        return new Promise(resolve => window.setTimeout(resolve, ms));
    }

    protected accountOf(user: { readonly provider: string; readonly login: string }): string {
        // Local mode has one user: the browser stores a placeholder for it, the server gives it another login.
        return user.provider === 'gitlab' ? 'gitlab:local' : user.provider + ':' + user.login;
    }

    protected storedUser(): string | undefined {
        const user = readQaapAuthUser();
        return user && this.accountOf(user);
    }

    protected currentWorkspace(): string {
        return this.workspace.workspace?.resource.toString() ?? '';
    }

    protected readonly checkAccount = (event: Event): void => {
        if (event instanceof StorageEvent && event.key && !event.key.includes('qaap.auth.')) {
            return;
        }
        const user = this.storedUser();
        if (user && (!this.account || user === this.account)) {
            this.account = user;
            this.offerDrafts();
        } else if (this.account) {
            if (event instanceof StorageEvent) {
                this.confirmSignOut();
            } else {
                this.forgetAll();
            }
        }
    };

    /**
     * Another tab forgets the user also when the server fails its session check, and writes the next one key by key, so this
     * one sees a half-written user: only the server knows whether the account changed. Nothing is captured under another user.
     */
    protected async confirmSignOut(): Promise<void> {
        if (!this.confirmed) {
            return; // The answer is already on its way.
        }
        this.confirmed = false;
        invalidateQaapAuthSessionCache();
        const account = await this.requestAccount();
        if (this.toDispose.disposed) {
            return;
        }
        if (account !== this.account) {
            this.forgetAll();
            return;
        }
        this.confirmed = true;
        await this.offerDrafts();
    }

    protected forgetAll(): void {
        QaapEditorRecovery.clear(window.sessionStorage);
        this.onStop();
    }

    protected readonly capture = (event: PageTransitionEvent): void => {
        if (!event.persisted) {
            this.captureNow();
        }
    };

    /** The backend is gone and the page reloads: nothing can be saved, so the browser only asks when some text has no copy. */
    protected readonly captureBeforeForcedReload = (): void => {
        if (this.captureNow() && this.isOnlyTextUnsaved()) {
            this.windowService.setSafeToShutDown();
        }
    };

    /** Returns whether the text of every unsaved model is stored. */
    protected captureNow(): boolean {
        const stored = this.storedUser();
        return !!this.account && (!stored || stored === this.account)
            && new QaapEditorRecovery(window.sessionStorage, this.account).capture(this.models.models, this.currentWorkspace());
    }

    /** Other editors (spreadsheets, notebooks, custom editors) keep their changes elsewhere: those have no copy here. */
    protected isOnlyTextUnsaved(): boolean {
        const models = new Set<unknown>(this.models.models);
        return this.shell.widgets.every(widget => {
            const saveable = Saveable.getDirty(widget);
            return !saveable || models.has(saveable);
        });
    }

    protected async offerDrafts(): Promise<void> {
        const recovery = this.recovery;
        if (!recovery || !this.confirmed || this.offering) {
            return;
        }
        // Theia makes everything outside a dialog inert, the sign-in screen too.
        if (document.getElementById('qaap-login-host')) {
            window.clearTimeout(this.gateTimer);
            this.gateTimer = window.setTimeout(() => this.offerDrafts(), GATE_RETRY_MS);
            return;
        }
        this.offering = true;
        try {
            for (let draft = this.nextDraft(recovery); draft && this.recovery === recovery; draft = this.nextDraft(recovery)) {
                this.asked.add(this.idOf(draft));
                await this.offer(recovery, draft);
            }
        } finally {
            this.offering = false;
        }
    }

    protected nextDraft(recovery: QaapEditorRecovery): EditorDraft | undefined {
        return recovery.read(this.currentWorkspace()).find(draft => !this.asked.has(this.idOf(draft)));
    }

    protected idOf(draft: EditorDraft): string {
        return draft.at + ' ' + draft.uri;
    }

    protected async offer(recovery: QaapEditorRecovery, draft: EditorDraft): Promise<void> {
        const uri = new URI(draft.uri);
        this.dialog = new EditorRecoveryDialog({
            title: nls.localize('qaap/editorRecovery/title', 'Recover unsaved text'),
            msg: nls.localize('qaap/editorRecovery/prompt',
                'This tab has unsaved text from {0}. Open it in a new editor to review before saving.', uri.displayName),
            save: nls.localize('qaap/editorRecovery/open', 'Open a copy'),
            dontSave: nls.localize('qaap/editorRecovery/discard', 'Discard copy'),
            cancel: nls.localize('qaap/editorRecovery/later', 'Ask on next reload')
        });
        const action = await this.dialog.open();
        this.dialog = undefined;
        // The draft is not read again: it may have expired in the storage while the question was on screen.
        if (this.recovery !== recovery) {
            return;
        }
        if (action === false) {
            recovery.forget(draft);
        } else if (action === true) {
            // Never reopen the original as dirty. Autosave could overwrite a newer version on the server.
            try {
                const resource = await this.untitled.createUntitledResource(draft.text, uri.path.ext);
                if (await open(this.opener, resource.uri) && recovery.confirmCopy(draft, this.models.get(resource.uri.toString()))) {
                    // Over the Work Hub the copy would open behind it. The command is off while the IDE is in front.
                    if (this.commands.isEnabled(QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND)) {
                        await this.commands.executeCommand(QAAP_MOBILE_OPEN_DESKTOP_IDE_COMMAND);
                    }
                    return;
                }
            } catch {
                // Leave the backup in place if opening or restoring the model failed.
            }
            await this.messages.error(nls.localize('qaap/editorRecovery/failed', 'Could not open the copy. Reload this tab to try again.'));
        }
    }

    onStop(): void {
        this.toDispose.dispose();
        window.clearTimeout(this.gateTimer);
        this.dialog?.close();
        this.recovery = undefined;
        this.account = undefined;
    }
}
