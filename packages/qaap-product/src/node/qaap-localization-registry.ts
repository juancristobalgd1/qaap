// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { LanguageInfo } from '@theia/core/lib/common/i18n/localization';
import { LocalizationRegistry } from '@theia/core/lib/node/i18n/localization-contribution';

/**
 * Registers the bundled nls packs without flattening them at boot. Upstream flattens every pack while the backend
 * starts (about 125 ms in total); here the flattening runs on the first read of a locale and is memoized, so the
 * resulting translations are the same as upstream's and a locale nobody opens is never flattened.
 */
@injectable()
export class QaapLocalizationRegistry extends LocalizationRegistry {

    override registerLocalizationFromRequire(locale: string | LanguageInfo, required: unknown): void {
        let translations: Record<string, string> | undefined;
        this.registerLocalization(this.createLocalization(locale, () => {
            if (!translations) {
                translations = this.flattenTranslations(required);
            }
            return Promise.resolve(translations);
        }));
    }
}
