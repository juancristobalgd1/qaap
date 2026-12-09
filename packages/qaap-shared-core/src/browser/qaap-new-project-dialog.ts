// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { AbstractDialog, DialogError, DialogMode } from '@theia/core/lib/browser/dialogs';
import { Widget } from '@theia/core/lib/browser/widgets';
import { nls } from '@theia/core/lib/common/nls';
import { QaapPlanLimit, type QaapPlanLimitReason } from '@theia/qaap-adapters/lib/common/qaap-plan-limit';

export type QaapNewProjectKind = 'local' | 'github';

export interface QaapNewProjectValue {
    readonly name: string;
    /** GitHub only: whether the new repository is private. Always `true` for local projects. */
    readonly private: boolean;
}

/** Why {@link QaapNewProjectDialogOptions.submit} did not create the project; shown inside the dialog. */
export interface QaapNewProjectSubmitFailure {
    readonly message: string;
    /** The plan refused it: the dialog offers "Upgrade plan" (when {@link QaapNewProjectDialogOptions.onUpgrade} is set). */
    readonly planLimit?: QaapPlanLimitReason;
}

export interface QaapNewProjectDialogOptions {
    readonly kind: QaapNewProjectKind;
    /** GitHub only: the account that will own the repository. */
    readonly owner?: string;
    /**
     * Creates the project while the dialog stays open in a busy state. Resolves `undefined` on success (the dialog
     * closes with the value) or the failure to show inline (the dialog stays open for another try). Without it the
     * dialog closes on Create and the caller does the work.
     */
    readonly submit?: (value: QaapNewProjectValue) => Promise<QaapNewProjectSubmitFailure | undefined>;
    /** Opens the billing sheet; the dialog closes first. */
    readonly onUpgrade?: () => void;
}

let nestedDialogsOpen = 0;

/** True while a "New project" dialog is on screen. Parent dialogs must not treat its Escape as their own. */
export function isQaapNewProjectDialogOpen(): boolean {
    return nestedDialogsOpen > 0;
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

/**
 * "New local project" / "New GitHub repository". One dialog, so both entry points share the name
 * rules and Escape handling. A GitHub repository shows its owner and a visibility choice (Private by
 * default); a local project is a folder on this workspace only.
 */
export class QaapNewProjectDialog extends AbstractDialog<QaapNewProjectValue> {

    protected readonly nameInput: HTMLInputElement;
    protected privateRadio: HTMLInputElement | undefined;
    protected readonly kind: QaapNewProjectKind;
    protected readonly options: QaapNewProjectDialogOptions;
    /** True while {@link QaapNewProjectDialogOptions.submit} runs. */
    protected busy = false;
    protected submitErrorNode: HTMLElement | undefined;
    protected upgradeButton: HTMLButtonElement | undefined;
    protected acceptLabel = '';

    protected readonly onEscapeCapture = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') {
            return;
        }
        // Handled here in the capture phase so no parent overlay or workbench handler closes first.
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!this.busy) {
            this.close();
        }
    };

    constructor(options: QaapNewProjectDialogOptions) {
        super({
            title: options.kind === 'github'
                ? nls.localize('qaap/newProject/githubTitle', 'New GitHub repository')
                : nls.localize('qaap/newProject/localTitle', 'New local project'),
        });
        this.kind = options.kind;
        this.options = options;

        if (options.kind === 'github') {
            // Compact Work Hub styling (mobile-workbench-open-repo.css) for the repository form.
            this.node.classList.add('qaap-compact-input-dialog');
            this.contentNode.appendChild(this.createLabelledRow(
                nls.localize('qaap/newProject/owner', 'Owner'),
                options.owner ?? nls.localize('qaap/newProject/ownerSignedIn', 'Your GitHub account'),
            ));
        } else {
            this.contentNode.appendChild(this.createLabelledRow(
                nls.localize('qaap/newProject/location', 'Location'),
                nls.localize('qaap/newProject/locationValue', 'This workspace only. Nothing is pushed to GitHub.'),
            ));
        }

        this.nameInput = document.createElement('input');
        this.nameInput.type = 'text';
        this.nameInput.className = 'theia-input';
        this.nameInput.spellcheck = false;
        if (options.kind === 'github') {
            this.nameInput.classList.add('qaap-compact-input-dialog-input');
            this.nameInput.placeholder = nls.localize('qaap/mobileProjects/createGithubRepoPlaceholder', 'repository-name');
            this.nameInput.setAttribute('aria-label', nls.localize('qaap/newProject/repositoryNameLabel', 'Repository name'));
        } else {
            this.nameInput.placeholder = nls.localize('qaap/newProject/namePlaceholder', 'project-name');
            this.nameInput.setAttribute('aria-label', nls.localize('qaap/newProject/nameLabel', 'Project name'));
        }
        this.contentNode.appendChild(this.nameInput);

        if (options.kind === 'github') {
            this.contentNode.appendChild(this.createVisibilityGroup());
        }

        this.controlPanel.removeChild(this.errorMessageNode);
        this.contentNode.appendChild(this.errorMessageNode);
        if (options.submit) {
            this.contentNode.appendChild(this.createSubmitErrorArea());
        }
        this.acceptLabel = options.kind === 'github'
            ? nls.localize('qaap/newProject/createRepository', 'Create repository')
            : nls.localize('qaap/newProject/createProject', 'Create project');
        this.appendAcceptButton(this.acceptLabel);
    }

    /** True while the project is being created (the dialog stays open, its inputs locked). */
    get isBusy(): boolean {
        return this.busy;
    }

    protected override async accept(): Promise<void> {
        const submit = this.options.submit;
        if (!submit) {
            return super.accept();
        }
        if (!this.resolve || this.busy) {
            return;
        }
        const value = this.value;
        const error = await this.isValid(value, 'open');
        if (!DialogError.getResult(error)) {
            this.setErrorMessage(error);
            return;
        }
        this.showSubmitFailure(undefined);
        this.setBusy(true);
        let failure: QaapNewProjectSubmitFailure | undefined;
        try {
            failure = await submit(value);
        } catch (err) {
            failure = { message: err instanceof Error && err.message ? err.message : String(err) };
        }
        this.setBusy(false);
        if (failure) {
            this.showSubmitFailure(failure);
            return;
        }
        if (this.resolve) {
            this.resolve(value);
            Widget.detach(this);
        }
    }

    override close(): void {
        if (this.busy) {
            // The request is bounded by the client; closing now would hide its outcome.
            return;
        }
        super.close();
    }

    protected override setErrorMessage(error: DialogError): void {
        super.setErrorMessage(error);
        if (this.busy && this.acceptButton) {
            this.acceptButton.disabled = true;
        }
    }

    protected setBusy(busy: boolean): void {
        this.busy = busy;
        this.node.classList.toggle('qaap-mod-busy', busy);
        this.nameInput.disabled = busy;
        this.contentNode.querySelectorAll<HTMLInputElement>('input[type="radio"]').forEach(radio => { radio.disabled = busy; });
        if (this.closeButton) {
            this.closeButton.disabled = busy;
        }
        if (this.acceptButton) {
            this.acceptButton.disabled = busy;
            this.acceptButton.textContent = busy
                ? nls.localize('qaap/newProject/creating', 'Creating…')
                : this.acceptLabel;
        }
        this.contentNode.setAttribute('aria-busy', String(busy));
    }

    protected createSubmitErrorArea(): HTMLElement {
        const area = document.createElement('div');
        area.className = 'qaap-new-project-dialog-submit-error';
        area.setAttribute('role', 'alert');
        area.hidden = true;
        this.submitErrorNode = document.createElement('div');
        this.submitErrorNode.className = 'qaap-new-project-dialog-submit-error-message';
        area.appendChild(this.submitErrorNode);
        if (this.options.onUpgrade) {
            const onUpgrade = this.options.onUpgrade;
            this.upgradeButton = document.createElement('button');
            this.upgradeButton.type = 'button';
            this.upgradeButton.className = 'theia-button main qaap-new-project-dialog-upgrade';
            this.upgradeButton.textContent = QaapPlanLimit.ctaLabel('repo_limit');
            this.upgradeButton.hidden = true;
            this.upgradeButton.addEventListener('click', () => {
                this.close();
                onUpgrade();
            });
            area.appendChild(this.upgradeButton);
        }
        return area;
    }

    /** Shows (or, with `undefined`, clears) why the last Create did not go through. */
    protected showSubmitFailure(failure: QaapNewProjectSubmitFailure | undefined): void {
        const area = this.submitErrorNode?.parentElement;
        if (!area || !this.submitErrorNode) {
            return;
        }
        area.hidden = !failure;
        this.submitErrorNode.textContent = failure?.message ?? '';
        if (this.upgradeButton) {
            this.upgradeButton.hidden = !failure?.planLimit;
            if (failure?.planLimit) {
                this.upgradeButton.textContent = QaapPlanLimit.ctaLabel(failure.planLimit);
            }
        }
    }

    get value(): QaapNewProjectValue {
        return {
            name: this.nameInput.value.trim(),
            private: this.privateRadio ? this.privateRadio.checked : true,
        };
    }

    override open(disposeOnResolve: boolean = true): Promise<QaapNewProjectValue | undefined> {
        nestedDialogsOpen += 1;
        document.addEventListener('keydown', this.onEscapeCapture, true);
        const settle = (): void => {
            document.removeEventListener('keydown', this.onEscapeCapture, true);
            nestedDialogsOpen = Math.max(0, nestedDialogsOpen - 1);
        };
        return super.open(disposeOnResolve).finally(settle);
    }

    protected override isValid(value: QaapNewProjectValue, mode: DialogMode): DialogError {
        if (mode === 'preview') {
            return true;
        }
        if (this.kind === 'github') {
            // Same rules and wording as the former "Create GitHub repository" dialog.
            if (!value.name) {
                return nls.localize('qaap/mobileProjects/createGithubRepoRequired', 'Enter a repository name');
            }
            if (value.name.startsWith('.') || !NAME_PATTERN.test(value.name)) {
                return nls.localize('qaap/mobileProjects/createGithubRepoInvalid', 'Use letters, numbers, dashes, underscores, or dots');
            }
            return true;
        }
        if (!value.name) {
            return nls.localize('qaap/newProject/nameRequired', 'Enter a project name');
        }
        if (value.name.startsWith('.') || !NAME_PATTERN.test(value.name) || value.name.length > 100) {
            return nls.localize('qaap/newProject/nameInvalid', 'Use letters, numbers, dashes, underscores, or dots');
        }
        return true;
    }

    protected override onActivateRequest(): void {
        this.nameInput.focus();
    }

    protected createLabelledRow(label: string, text: string): HTMLElement {
        const row = document.createElement('div');
        row.className = 'qaap-new-project-dialog-row';
        const labelNode = document.createElement('span');
        labelNode.className = 'qaap-new-project-dialog-row-label';
        labelNode.textContent = label;
        const valueNode = document.createElement('span');
        valueNode.className = 'qaap-new-project-dialog-row-value';
        valueNode.textContent = text;
        row.append(labelNode, valueNode);
        return row;
    }

    protected createVisibilityGroup(): HTMLElement {
        const group = document.createElement('fieldset');
        group.className = 'qaap-new-project-dialog-visibility';
        const legend = document.createElement('legend');
        legend.textContent = nls.localize('qaap/newProject/visibility', 'Visibility');
        group.append(legend);
        const name = `qaap-new-project-visibility-${Math.random().toString(36).slice(2)}`;
        const choices: Array<{ label: string; isPrivate: boolean }> = [
            { label: nls.localize('qaap/newProject/private', 'Private (only you can see it)'), isPrivate: true },
            { label: nls.localize('qaap/newProject/public', 'Public (anyone can see it)'), isPrivate: false },
        ];
        for (const choice of choices) {
            const label = document.createElement('label');
            const radio = document.createElement('input');
            radio.type = 'radio';
            radio.name = name;
            radio.checked = choice.isPrivate;
            if (choice.isPrivate) {
                this.privateRadio = radio;
            }
            label.append(radio, document.createTextNode(` ${choice.label}`));
            group.append(label);
        }
        return group;
    }
}
