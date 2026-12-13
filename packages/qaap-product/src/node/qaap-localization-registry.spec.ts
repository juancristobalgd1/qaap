// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { LocalizationRegistry } from '@theia/core/lib/node/i18n/localization-contribution';
import { LazyLocalization } from '@theia/core/lib/node/i18n/localization-provider';
import { QaapLocalizationRegistry } from './qaap-localization-registry';

const SAMPLE_PACK = {
    vscode: {
        dialog: { close: 'Cerrar', nested: { ok: 'Aceptar' } },
    },
    plain: 'Texto',
};

/** Counts every flatten call, the recursive ones included. */
class CountingLocalizationRegistry extends QaapLocalizationRegistry {
    flattenCalls = 0;

    protected override flattenTranslations(localization: unknown): Record<string, string> {
        this.flattenCalls++;
        return super.flattenTranslations(localization);
    }
}

/** The upstream behaviour: flattens while the pack is registered. */
class EagerLocalizationRegistry extends LocalizationRegistry {
    flatten(localization: unknown): Record<string, string> {
        return this.flattenTranslations(localization);
    }
}

class FakeLocalizationProvider {
    readonly localizations: LazyLocalization[] = [];

    addLocalizations(...localizations: LazyLocalization[]): void {
        this.localizations.push(...localizations);
    }
}

function withProvider<T extends LocalizationRegistry>(registry: T): { registry: T; provider: FakeLocalizationProvider } {
    const provider = new FakeLocalizationProvider();
    Object.assign(registry, { localizationProvider: provider });
    return { registry, provider };
}

describe('QaapLocalizationRegistry', () => {

    it('does not flatten the pack while it is registered', () => {
        const { registry, provider } = withProvider(new CountingLocalizationRegistry());
        registry.registerLocalizationFromRequire('de', SAMPLE_PACK);
        expect(registry.flattenCalls).to.equal(0);
        expect(provider.localizations.map(localization => localization.languageId)).to.deep.equal(['de']);
    });

    it('flattens the pack on the first translation read only, and memoizes the result', async () => {
        const { registry, provider } = withProvider(new CountingLocalizationRegistry());
        registry.registerLocalizationFromRequire('de', SAMPLE_PACK);
        const [localization] = provider.localizations;

        const first = await localization.getTranslations();
        const callsAfterFirstRead = registry.flattenCalls;
        expect(callsAfterFirstRead).to.be.greaterThan(0);

        const second = await localization.getTranslations();
        expect(registry.flattenCalls).to.equal(callsAfterFirstRead);
        expect(second).to.equal(first);
    });

    it('yields the same translations as the eager upstream registry', async () => {
        const { registry, provider } = withProvider(new CountingLocalizationRegistry());
        registry.registerLocalizationFromRequire({ languageId: 'de', languageName: 'Deutsch' }, SAMPLE_PACK);
        const [localization] = provider.localizations;

        const eager = new EagerLocalizationRegistry().flatten(SAMPLE_PACK);
        expect(await localization.getTranslations()).to.deep.equal(eager);
        expect(eager).to.deep.equal({
            'vscode/dialog/close': 'Cerrar',
            'vscode/dialog/nested/ok': 'Aceptar',
            plain: 'Texto',
        });
    });
});
