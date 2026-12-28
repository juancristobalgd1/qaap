// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { environment } from '@theia/core/shared/@theia/application-package/lib/environment';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { ConfirmSaveDialog } from '@theia/core/lib/browser/dialogs';
import { open, OpenerService } from '@theia/core/lib/browser/opener-service';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';
import { UntitledResourceResolver } from '@theia/core/lib/common/resource';
import URI from '@theia/core/lib/common/uri';
import { MonacoTextModelService } from '@theia/monaco/lib/browser/monaco-text-model-service';
import { fetchQaapAuthSession } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { readQaapAuthUser } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { EditorDraft, QaapEditorRecovery } from './qaap-editor-recovery';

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
    protected account?: string;
    protected dialog?: EditorRecoveryDialog;
    protected stopped = false;

    onDidInitializeLayout(): void {
        if (!environment.electron.is()) {
            this.initializeRecovery().catch(() => undefined);
        }
    }

    protected async initializeRecovery(): Promise<void> {
        const [session] = await Promise.all([fetchQaapAuthSession(), this.workspace.ready]);
        const workspace = this.workspace.workspace?.resource.toString();
        if (this.stopped) {
            return;
        }
        if (!session.signedIn || !session.user?.login) {
            QaapEditorRecovery.clear(window.sessionStorage);
            return;
        }
        if (!workspace) {
            return;
        }
        this.account = session.user.provider + ':' + session.user.login;
        const recovery = this.recovery = new QaapEditorRecovery(window.sessionStorage, this.account, workspace);
        window.addEventListener('qaap-auth-session-changed', this.checkAccount);
        window.addEventListener('storage', this.checkAccount);
        window.addEventListener('pagehide', this.capture);
        for (const draft of recovery.read()) {
            if (this.recovery !== recovery) {
                break;
            }
            await this.offer(recovery, draft);
        }
    }

    protected readonly checkAccount = (event: Event): void => {
        if (event instanceof StorageEvent && event.key && !event.key.includes('qaap.auth.')) {
            return;
        }
        const user = readQaapAuthUser();
        if (!user || user.provider + ':' + user.login !== this.account) {
            QaapEditorRecovery.clear(window.sessionStorage);
            this.onStop();
        }
    };

    protected readonly capture = (event: PageTransitionEvent): void => {
        if (!event.persisted) {
            this.recovery?.capture(this.models.models);
        }
    };

    protected async offer(recovery: QaapEditorRecovery, draft: EditorDraft): Promise<void> {
        this.dialog = new EditorRecoveryDialog({
            title: nls.localize('qaap/editorRecovery/title', 'Recover unsaved text'),
            msg: nls.localize('qaap/editorRecovery/prompt',
                'This tab has unsaved text from {0}. Open it in a new editor to review before saving.', new URI(draft.uri).displayName),
            save: nls.localize('qaap/editorRecovery/open', 'Open a copy'),
            dontSave: nls.localize('qaap/editorRecovery/discard', 'Discard copy'),
            cancel: nls.localize('qaap/editorRecovery/later', 'Ask on next reload')
        });
        const action = await this.dialog.open();
        this.dialog = undefined;
        if (this.recovery !== recovery || !recovery.contains(draft)) {
            return;
        }
        if (action === false) {
            recovery.forget(draft);
        } else if (action === true) {
            // Never reopen the original as dirty. Autosave could overwrite a newer version on the server.
            try {
                const resource = await this.untitled.createUntitledResource(draft.text);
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
        this.stopped = true;
        this.dialog?.close();
        this.recovery = undefined;
        window.removeEventListener('qaap-auth-session-changed', this.checkAccount);
        window.removeEventListener('storage', this.checkAccount);
        window.removeEventListener('pagehide', this.capture);
    }
}
