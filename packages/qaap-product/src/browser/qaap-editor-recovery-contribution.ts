// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { environment } from '@theia/core/shared/@theia/application-package/lib/environment';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { ConfirmSaveDialog } from '@theia/core/lib/browser/dialogs';
import { open, OpenerService } from '@theia/core/lib/browser/opener-service';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';
import { UntitledResourceResolver } from '@theia/core/lib/common/resource';
import URI from '@theia/core/lib/common/uri';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { fetchQaapAuthSession } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { readQaapAuthUser } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { EditorDraft, QaapEditorRecovery } from './qaap-editor-recovery';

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
    @inject(MessageService) protected readonly messages: MessageService;

    protected recovery?: QaapEditorRecovery;
    /** The user the browser had stored at the start. In local mode it is a placeholder, not the login the server gives. */
    protected initialUser?: string;
    protected account?: string;
    protected dialog?: EditorRecoveryDialog;
    protected offering = false;
    /** Already asked on this page: "Ask on next reload" means it. */
    protected readonly asked = new Set<string>();
    protected readonly toDispose = new DisposableCollection();

    onDidInitializeLayout(): void {
        if (!environment.electron.is()) {
            this.initializeRecovery().catch(() => undefined);
        }
    }

    protected async initializeRecovery(): Promise<void> {
        this.initialUser = this.storedUser();
        // From the start, with or without a workspace or an answer of the server: none of them may cost the user's text.
        for (const type of ['qaap-auth-session-changed', 'storage']) {
            window.addEventListener(type, this.checkAccount);
            this.toDispose.push(Disposable.create(() => window.removeEventListener(type, this.checkAccount)));
        }
        window.addEventListener('pagehide', this.capture);
        this.toDispose.push(Disposable.create(() => window.removeEventListener('pagehide', this.capture)));

        const account = await this.requestAccount();
        if (this.toDispose.disposed) {
            return;
        }
        if (!account) {
            QaapEditorRecovery.clear(window.sessionStorage);
            this.onStop();
            return;
        }
        this.account = account;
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
        return user.provider + ':' + user.login;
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
        // Until the server has named the account, only a sign-out is certain.
        if (user ? this.account && user !== this.account && user !== this.initialUser : this.initialUser || this.account) {
            QaapEditorRecovery.clear(window.sessionStorage);
            this.onStop();
        }
    };

    protected readonly capture = (event: PageTransitionEvent): void => {
        if (event.persisted) {
            return;
        }
        const stored = this.storedUser();
        const recovery = this.recovery ?? (stored ? new QaapEditorRecovery(window.sessionStorage, stored) : undefined);
        recovery?.capture(this.models.models, this.currentWorkspace());
    };

    protected async offerDrafts(): Promise<void> {
        const recovery = this.recovery;
        if (!recovery || this.offering) {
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
        this.dialog?.close();
        this.recovery = undefined;
    }
}
