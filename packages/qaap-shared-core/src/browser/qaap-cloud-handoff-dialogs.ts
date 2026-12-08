// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { AbstractDialog, DialogProps } from '@theia/core/lib/browser/dialogs';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapLocalHandoffPreview } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { formatQaapCloudHandoffBytes } from '../common/qaap-cloud-handoff-ui-model';

/** How many paths a list in the move dialog names; the count always covers all of them. */
const LISTED_PATH_LIMIT = 6;

export interface QaapCloudHandoffMoveChoice {
    /** "Remember for this project": later moves of this project skip the dialog. */
    readonly remember: boolean;
}

function appendPathList(parent: HTMLElement, doc: Document, title: string, paths: readonly string[], className: string): void {
    if (paths.length === 0) {
        return;
    }
    const section = doc.createElement('div');
    section.className = `qaap-cloud-handoff-dialog-section ${className}`;
    const heading = doc.createElement('div');
    heading.className = 'qaap-cloud-handoff-dialog-section-title';
    heading.textContent = title;
    const list = doc.createElement('ul');
    list.className = 'qaap-cloud-handoff-dialog-paths';
    for (const path of paths.slice(0, LISTED_PATH_LIMIT)) {
        const item = doc.createElement('li');
        item.textContent = path;
        list.append(item);
    }
    if (paths.length > LISTED_PATH_LIMIT) {
        const more = doc.createElement('li');
        more.className = 'qaap-cloud-handoff-dialog-more';
        more.textContent = nls.localize('qaap/handoff/dialog/morePaths', '…and {0} more', String(paths.length - LISTED_PATH_LIMIT));
        list.append(more);
    }
    section.append(heading, list);
    parent.append(section);
}

/**
 * Body of the "Move to cloud" confirmation built from a dry-run preview: what will be uploaded (files, commits, size,
 * repository and branch), what is left out (secrets, oversized files), and the standing note that `.env` and key files
 * never travel. Exported for the specs.
 */
export function createQaapCloudHandoffPreviewContent(preview: QaapLocalHandoffPreview, doc: Document = document): HTMLElement {
    const root = doc.createElement('div');
    root.className = 'qaap-cloud-handoff-dialog';
    const intro = doc.createElement('p');
    intro.className = 'qaap-cloud-handoff-dialog-intro';
    intro.textContent = nls.localize('qaap/handoff/dialog/intro',
        'The conversation continues in Qaaq cloud with a copy of your working tree. Bring it back here whenever you want.');
    root.append(intro);

    const summary = doc.createElement('ul');
    summary.className = 'qaap-cloud-handoff-dialog-summary';
    const repo = preview.repoIdentity.replace(/^github:/, '');
    const rows = [
        preview.branch
            ? nls.localize('qaap/handoff/dialog/repoBranch', 'Repository {0} · branch {1}', repo, preview.branch)
            : nls.localize('qaap/handoff/dialog/repo', 'Repository {0}', repo),
        preview.changedFiles === 1
            ? nls.localize('qaap/handoff/dialog/oneFile', '1 changed file (uncommitted changes travel as they are)')
            : nls.localize('qaap/handoff/dialog/files', '{0} changed files (uncommitted changes travel as they are)', String(preview.changedFiles)),
        ...(preview.unpushedCommits === 1
            ? [nls.localize('qaap/handoff/dialog/oneCommit', '1 commit not pushed to GitHub yet')]
            : preview.unpushedCommits > 1
                ? [nls.localize('qaap/handoff/dialog/commits', '{0} commits not pushed to GitHub yet', String(preview.unpushedCommits))]
                : []),
        nls.localize('qaap/handoff/dialog/size', 'About {0} to upload', formatQaapCloudHandoffBytes(preview.bytes)),
    ];
    for (const text of rows) {
        const item = doc.createElement('li');
        item.textContent = text;
        summary.append(item);
    }
    root.append(summary);

    appendPathList(root, doc, nls.localize('qaap/handoff/dialog/excluded', 'Not uploaded (secrets):'), preview.excluded, 'qaap-mod-excluded');
    appendPathList(root, doc, nls.localize('qaap/handoff/dialog/skipped', 'Not uploaded (over 5 MB):'), preview.skipped, 'qaap-mod-skipped');

    const note = doc.createElement('p');
    note.className = 'qaap-cloud-handoff-dialog-note';
    const icon = doc.createElement('span');
    icon.className = 'codicon codicon-shield';
    icon.setAttribute('aria-hidden', 'true');
    const noteText = doc.createElement('span');
    noteText.textContent = nls.localize('qaap/handoff/dialog/neverUploaded',
        '.env and key files (.pem, .key, id_*, credentials…) are never uploaded.');
    note.append(icon, noteText);
    root.append(note);
    return root;
}

/** "Move this conversation to Qaaq cloud?" with the preview, "Remember for this project", Move / Cancel. */
export class QaapCloudHandoffMoveDialog extends AbstractDialog<QaapCloudHandoffMoveChoice | undefined> {

    protected readonly rememberInput: HTMLInputElement;
    protected confirmed = false;

    constructor(preview: QaapLocalHandoffPreview) {
        super({ title: nls.localize('qaap/handoff/dialog/title', 'Move this conversation to Qaaq cloud?') } as DialogProps);
        this.contentNode.append(createQaapCloudHandoffPreviewContent(preview, this.node.ownerDocument));
        const label = this.node.ownerDocument.createElement('label');
        label.className = 'qaap-cloud-handoff-dialog-remember';
        this.rememberInput = this.node.ownerDocument.createElement('input');
        this.rememberInput.type = 'checkbox';
        // A native checkbox, not `theia-input`: the Work Hub dialog stretches `input.theia-input` to a full-width 40px field.
        this.rememberInput.className = 'qaap-cloud-handoff-dialog-remember-input';
        const text = this.node.ownerDocument.createElement('span');
        text.textContent = nls.localize('qaap/handoff/dialog/remember', 'Remember for this project');
        label.append(this.rememberInput, text);
        this.contentNode.append(label);
        this.appendCloseButton(nls.localizeByDefault('Cancel'));
        this.appendAcceptButton(nls.localize('qaap/handoff/dialog/move', 'Move'));
    }

    protected override accept(): Promise<void> {
        this.confirmed = true;
        return super.accept();
    }

    get value(): QaapCloudHandoffMoveChoice | undefined {
        return this.confirmed ? { remember: this.rememberInput.checked } : undefined;
    }
}

export interface QaapCloudHandoffChoiceDialogOptions {
    readonly title: string;
    readonly message: string;
    readonly confirmLabel: string;
}

/** A two-button question (Cancel / a primary action) for the link-first and stop-the-cloud-turn prompts. */
export class QaapCloudHandoffChoiceDialog extends AbstractDialog<boolean> {

    protected confirmed = false;

    constructor(options: QaapCloudHandoffChoiceDialogOptions) {
        super({ title: options.title } as DialogProps);
        const message = this.node.ownerDocument.createElement('p');
        message.className = 'qaap-cloud-handoff-dialog-intro';
        message.textContent = options.message;
        this.contentNode.append(message);
        this.appendCloseButton(nls.localizeByDefault('Cancel'));
        this.appendAcceptButton(options.confirmLabel);
    }

    protected override accept(): Promise<void> {
        this.confirmed = true;
        return super.accept();
    }

    get value(): boolean {
        return this.confirmed;
    }
}
