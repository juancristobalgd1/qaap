// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { isOSX } from '@theia/core/lib/common/os';
import type { QaapCloudHandoffNewTaskTarget, QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';

/** The new-task "This Mac | Cloud" choice under the Work Hub welcome line (`doc/qaap-cloud-handoff.md`, step 4). */
export const QAAP_CLOUD_HANDOFF_TARGET_CHIP_CLASS = 'qaap-cloud-handoff-target';

function paintTarget(chip: HTMLElement, target: QaapCloudHandoffNewTaskTarget): void {
    chip.dataset.target = target;
    for (const button of Array.from(chip.querySelectorAll<HTMLButtonElement>('button[data-target]'))) {
        const selected = button.dataset.target === target;
        button.setAttribute('aria-checked', selected ? 'true' : 'false');
        button.classList.toggle('qaap-mod-selected', selected);
    }
}

/**
 * A two-way choice for where the next task runs: this computer (default) or Qaaq cloud. "Cloud" without a linked
 * account opens the link prompt and stays on this computer. `undefined` off the desktop app or with the flag off.
 */
export function createCloudHandoffTargetChip(service: QaapCloudHandoffService | undefined, projectId: string,
    doc: Document = document): HTMLElement | undefined {
    if (!service?.isAvailable()) {
        return undefined;
    }
    const chip = doc.createElement('div');
    chip.className = QAAP_CLOUD_HANDOFF_TARGET_CHIP_CLASS;
    chip.dataset.projectId = projectId;
    chip.setAttribute('role', 'radiogroup');
    chip.setAttribute('aria-label', nls.localize('qaap/handoff/target/aria', 'Where this task runs'));
    const option = (target: QaapCloudHandoffNewTaskTarget, icon: string, label: string, title: string): HTMLButtonElement => {
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'qaap-cloud-handoff-target-option';
        button.dataset.target = target;
        button.setAttribute('role', 'radio');
        button.title = title;
        const glyph = doc.createElement('span');
        glyph.className = `codicon ${icon}`;
        glyph.setAttribute('aria-hidden', 'true');
        const text = doc.createElement('span');
        text.textContent = label;
        button.append(glyph, text);
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            if (chip.dataset.target === target) {
                return;
            }
            void service.chooseNewTaskTarget(projectId, target).then(chosen => paintTarget(chip, chosen));
        });
        return button;
    };
    chip.append(
        option('local', 'codicon-device-desktop',
            isOSX ? nls.localize('qaap/handoff/target/thisMac', 'This Mac') : nls.localize('qaap/handoff/target/thisComputer', 'This computer'),
            nls.localize('qaap/handoff/target/localTitle', 'Run the task on this computer.')),
        option('cloud', 'codicon-cloud', nls.localize('qaap/handoff/target/cloud', 'Cloud'),
            nls.localize('qaap/handoff/target/cloudTitle', 'Run the task in Qaaq cloud: it keeps going when this computer sleeps.')),
    );
    paintTarget(chip, service.newTaskTarget(projectId));
    return chip;
}

/**
 * Keeps the chips in `root` in step with the service: adds one to each welcome controls row when the handoff became
 * available, removes them when it is not, and repaints the selection.
 */
export function syncCloudHandoffTargetChips(root: HTMLElement, service: QaapCloudHandoffService | undefined, projectId: string | undefined): void {
    const rows = Array.from(root.querySelectorAll<HTMLElement>('.qaap-empty-welcome-workspace-controls'));
    for (const row of rows) {
        const existing = row.querySelector<HTMLElement>(`.${QAAP_CLOUD_HANDOFF_TARGET_CHIP_CLASS}`);
        if (!service?.isAvailable() || !projectId) {
            existing?.remove();
            continue;
        }
        if (existing && existing.dataset.projectId === projectId) {
            paintTarget(existing, service.newTaskTarget(projectId));
            continue;
        }
        const chip = createCloudHandoffTargetChip(service, projectId, row.ownerDocument);
        if (chip) {
            if (existing) {
                existing.replaceWith(chip);
            } else {
                row.append(chip);
            }
        }
    }
}
