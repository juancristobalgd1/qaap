// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_PLUGIN_MONOGRAM_TONES, QaapPluginDisplayName } from './qaap-plugin-display-name';

describe('qaap-plugin-display-name', () => {

    describe('humanize', () => {
        it('turns hyphenated and underscored slugs into title words', () => {
            expect(QaapPluginDisplayName.humanize('aws-transform')).to.equal('Aws Transform');
            expect(QaapPluginDisplayName.humanize('ai-plugins')).to.equal('Ai Plugins');
            expect(QaapPluginDisplayName.humanize('ai_plugins')).to.equal('Ai Plugins');
        });

        it('drops empty words and surrounding whitespace', () => {
            expect(QaapPluginDisplayName.humanize('  doc--0  ')).to.equal('Doc 0');
        });

        it('keeps the rest of each word as written', () => {
            expect(QaapPluginDisplayName.humanize('iOS-helper')).to.equal('IOS Helper');
            expect(QaapPluginDisplayName.humanize('gitHub')).to.equal('GitHub');
        });

        it('falls back to the trimmed input when no word is left', () => {
            expect(QaapPluginDisplayName.humanize('---')).to.equal('---');
            expect(QaapPluginDisplayName.humanize('')).to.equal('');
        });
    });

    describe('monogramTone', () => {
        it('is deterministic for the same name', () => {
            expect(QaapPluginDisplayName.monogramTone('aws-transform')).to.equal(QaapPluginDisplayName.monogramTone('aws-transform'));
        });

        it('always returns one of the theme chart tones', () => {
            for (const name of ['a', 'aws-transform', 'ai-plugins', 'zcode-sites', '42crunch', '']) {
                expect(QAAP_PLUGIN_MONOGRAM_TONES).to.include(QaapPluginDisplayName.monogramTone(name));
            }
        });

        it('spreads names over more than one tone', () => {
            const tones = new Set(['aikido', 'atlan', 'cloudinary', 'data-engineering', 'fastly-agent-toolkit', 'fiftyone', 'brightdata-plugin']
                .map(name => QaapPluginDisplayName.monogramTone(name)));
            expect(tones.size).to.be.greaterThan(1);
        });
    });
});
