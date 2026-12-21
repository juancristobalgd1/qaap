// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { PreferenceContribution, PreferenceSchema } from '@theia/core/lib/common/preferences';
import { injectable } from '@theia/core/shared/inversify';
import { QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF, QAAP_COMPOSER_LONG_PASTE_THRESHOLD } from '../common/qaap-composer-paste-attachment';

export const qaapComposerPastePreferenceSchema: PreferenceSchema = {
    properties: {
        [QAAP_COMPOSER_AUTO_CONVERT_LONG_PASTE_PREF]: {
            type: 'boolean',
            default: true,
            description: nls.localize(
                'qaap/preferences/autoConvertLongPaste',
                'Convert pasted text over {0} characters into text attachments.',
                QAAP_COMPOSER_LONG_PASTE_THRESHOLD,
            ),
        },
    },
};

@injectable()
export class QaapComposerPastePreferenceContribution implements PreferenceContribution {
    readonly schema = qaapComposerPastePreferenceSchema;
}
