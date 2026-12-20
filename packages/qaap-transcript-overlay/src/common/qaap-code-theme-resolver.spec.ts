// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapCodeThemeResolver, QaapCodeThemeTokenSetting } from './qaap-code-theme-resolver';

describe('QaapCodeThemeResolver', () => {
    const resolver = new QaapCodeThemeResolver();

    const settings: QaapCodeThemeTokenSetting[] = [
        { settings: { foreground: '#d4d4d4' } },
        { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: '#6a9955' } },
        { scope: 'keyword, storage.type', settings: { foreground: '#569cd6' } },
        { scope: 'keyword.control', settings: { foreground: '#c586c0' } },
        { scope: ['string', 'string.quoted'], settings: { foreground: '#ce9178' } },
        { scope: 'constant.numeric', settings: { foreground: '#b5cea8' } },
        { scope: ['entity.name.function'], settings: { foreground: '#dcdcaa' } },
        { scope: ['entity.name.type', 'support.type'], settings: { foreground: '#4ec9b0' } },
        { scope: ['variable', 'variable.parameter'], settings: { foreground: '#9cdcfe' } },
        { scope: 'meta.function-call entity.name.function', settings: { foreground: '#ff0000' } },
        { scope: 'keyword.operator', settings: { foreground: 'not-a-color' } },
        { scope: 'punctuation', settings: { fontStyle: 'bold' } as never }
    ];

    it('resolves the most specific matching selector', () => {
        expect(resolver.resolveScopeColor(settings, 'keyword.control.ts')).to.equal('#c586c0');
        expect(resolver.resolveScopeColor(settings, 'keyword.other')).to.equal('#569cd6');
    });

    it('lets a later rule win a specificity tie', () => {
        const tie: QaapCodeThemeTokenSetting[] = [
            { scope: 'string', settings: { foreground: '#111111' } },
            { scope: 'string', settings: { foreground: '#222222' } }
        ];
        expect(resolver.resolveScopeColor(tie, 'string.quoted.double')).to.equal('#222222');
    });

    it('matches only at dot boundaries and ignores descendant selectors', () => {
        expect(resolver.resolveScopeColor(settings, 'keywords.control')).to.equal(undefined);
        expect(resolver.resolveScopeColor(settings, 'entity.name.function')).to.equal('#dcdcaa');
    });

    it('ignores invalid colors and rules without foreground', () => {
        expect(resolver.resolveScopeColor(settings, 'keyword.operator')).to.equal('#569cd6');
        expect(resolver.resolveScopeColor(settings, 'punctuation')).to.equal(undefined);
    });

    it('maps theme rules to the highlighter token classes', () => {
        const colors = resolver.resolveTokenColors(settings);
        expect(colors.comment).to.equal('#6a9955');
        expect(colors.keyword).to.equal('#569cd6');
        expect(colors.string).to.equal('#ce9178');
        expect(colors.number).to.equal('#b5cea8');
        expect(colors.function).to.equal('#dcdcaa');
        expect(colors.type).to.equal('#4ec9b0');
        expect(colors.parameter).to.equal('#9cdcfe');
        expect(colors.operator).to.equal('#569cd6');
        expect(colors.sep).to.equal(undefined);
    });

    it('produces no custom properties for an empty theme (Default keeps today\'s colors)', () => {
        expect(resolver.resolveTokenColors([])).to.deep.equal({});
        expect(resolver.toCssProperties({})).to.deep.equal({});
    });

    it('names the custom properties per token class', () => {
        expect(resolver.toCssProperties({ keyword: '#569cd6', comment: '#6a9955' })).to.deep.equal({
            '--qaap-code-theme-keyword': '#569cd6',
            '--qaap-code-theme-comment': '#6a9955'
        });
    });
});
