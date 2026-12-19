// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { CommandContribution, CommandRegistry, nls } from '@theia/core';
import {
    QAAP_WORK_HUB_ATTACH_COMPOSER_CONTEXT_COMMAND,
    QAAP_WORK_HUB_ATTACH_COMPOSER_IMAGES_COMMAND,
    QAAP_WORK_HUB_PICK_AGENT_AND_SUBMIT_PROMPT_COMMAND,
    QAAP_WORK_HUB_SUBMIT_COMPOSER_PROMPT_COMMAND,
    type QaapAttachComposerContextArgs,
    type QaapAttachComposerImageAttachment,
    type QaapWorkHubPickAgentAndSubmitPromptOptions,
    type QaapWorkHubSubmitComposerPromptOptions,
} from '@theia/qaap-composer/lib/common/qaap-work-hub-composer-prompt';
import { isQaapAttachComposerContextArgs, normalizeAttachComposerImages } from '@theia/qaap-shared-core/lib/common/qaap-preview-feedback-context';
import { QaapWorkHubComposerPromptService } from './qaap-work-hub-composer-prompt-service';

@injectable()
export class QaapWorkHubComposerPromptContribution implements CommandContribution {

    @inject(QaapWorkHubComposerPromptService)
    protected readonly composerPrompts: QaapWorkHubComposerPromptService;

    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand({
            id: QAAP_WORK_HUB_SUBMIT_COMPOSER_PROMPT_COMMAND,
            label: nls.localize('qaap/workHub/submitComposerPrompt', 'Submit prompt to Work Hub agent'),
            category: 'Qaap',
        }, {
            execute: (prompt: string, options?: QaapWorkHubSubmitComposerPromptOptions) =>
                this.composerPrompts.submitPrompt(prompt, options),
        });
        registry.registerCommand({
            id: QAAP_WORK_HUB_PICK_AGENT_AND_SUBMIT_PROMPT_COMMAND,
            label: nls.localize(
                'qaap/workHub/pickAgentAndSubmitComposerPrompt',
                'Choose agent and submit Work Hub prompt',
            ),
            category: 'Qaap',
        }, {
            execute: (prompt: string, options?: QaapWorkHubPickAgentAndSubmitPromptOptions) =>
                this.composerPrompts.pickAgentAndSubmitPrompt(prompt, options),
        });
        registry.registerCommand({
            id: QAAP_WORK_HUB_ATTACH_COMPOSER_CONTEXT_COMMAND,
            label: nls.localize('qaap/workHub/attachComposerContext', 'Attach context to Work Hub composer'),
            category: 'Qaap',
        }, {
            execute: (args: QaapAttachComposerContextArgs) => {
                if (!isQaapAttachComposerContextArgs(args)) {
                    return false;
                }
                return this.composerPrompts.attachComposerContext(args);
            },
        });
        registry.registerCommand({
            id: QAAP_WORK_HUB_ATTACH_COMPOSER_IMAGES_COMMAND,
            label: nls.localize('qaap/workHub/attachComposerImages', 'Attach images to Work Hub composer'),
            category: 'Qaap',
        }, {
            execute: (images: readonly QaapAttachComposerImageAttachment[]) => {
                const normalized = Array.isArray(images) ? normalizeAttachComposerImages(images) : [];
                if (!normalized.length) {
                    return false;
                }
                return this.composerPrompts.attachComposerImages(normalized);
            },
        });
    }
}
