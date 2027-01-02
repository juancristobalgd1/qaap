// *****************************************************************************
// Copyright (C) 2027 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';

/** Stylesheet of the workspace trust dialog, read from the source tree (CSS is not compiled). */
const stylesheetPath = path.resolve(__dirname, '../../src/browser/style/qaap-workspace-trust-dialog.css');
const frontendModulePath = path.resolve(__dirname, '../../src/browser/qaap-product-theme-frontend-module.ts');

const readStylesheet = (): string => fs.readFileSync(stylesheetPath, 'utf8').replace(/\r\n/g, '\n');

/** Declarations of every rule whose selector list contains `selectorPart`, comments removed, media queries kept apart. */
const declarationsFor = (css: string, selectorPart: string): string[] => {
    const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules: string[] = [];
    const pattern = /([^{}]+)\{([^{}]*)\}/g;
    let match = pattern.exec(withoutComments);
    while (match) {
        if (match[1].includes(selectorPart)) {
            rules.push(match[2]);
        }
        match = pattern.exec(withoutComments);
    }
    return rules;
};

describe('workspace trust dialog stylesheet', () => {

    it('is imported by the product theme frontend module, after the narrow dialog rules it refines', () => {
        const module = fs.readFileSync(frontendModulePath, 'utf8');
        const narrow = module.indexOf("qaap-dialog-narrow-viewport.css'");
        const trust = module.indexOf("qaap-workspace-trust-dialog.css'");
        expect(narrow).to.be.greaterThan(-1);
        expect(trust).to.be.greaterThan(narrow);
    });

    it('scopes every rule to the workspace trust dialog', () => {
        const css = readStylesheet().replace(/\/\*[\s\S]*?\*\//g, '');
        const selectors = css.split('{').slice(0, -1).map(part => part.split('}').pop()!.trim());
        expect(selectors.length).to.be.greaterThan(10);
        for (const selector of selectors.filter(part => !part.startsWith('@media'))) {
            for (const part of selector.split(',')) {
                expect(part.trim(), selector).to.match(/^(@media|\.lm-Widget\.dialogOverlay\.workspace-trust-dialog)/);
            }
        }
    });

    it('uses one inset for the left and the right edge of the content, the buttons and the title bar', () => {
        const css = readStylesheet();
        expect(declarationsFor(css, '.workspace-trust-content').join('\n')).to.match(/padding:\s*0\s+var\(--qaap-trust-side\)/);
        const control = declarationsFor(css, '.dialogControl').join('\n');
        expect(control).to.match(/padding-left:\s*var\(--qaap-trust-side\)/);
        expect(control).to.match(/padding-right:\s*var\(--qaap-trust-side\)/);
        expect(declarationsFor(css, '.workspace-trust-description').join('\n')).to.match(/margin:\s*0/);
        expect(declarationsFor(css, '.workspace-trust-folder').join('\n')).to.match(/margin:\s*0/);
    });

    it('makes the space above the title equal to the space below the buttons', () => {
        const css = readStylesheet();
        expect(declarationsFor(css, '.dialogTitle').join('\n')).to.match(/height:\s*var\(--qaap-trust-bar\)/);
        expect(declarationsFor(css, '.dialogControl').join('\n')).to.match(/padding-bottom:\s*var\(--qaap-trust-bar\)\s*!important/);
    });

    it('lays the two buttons out as two equal columns stretched to one height', () => {
        const css = readStylesheet();
        const control = declarationsFor(css, '.dialogControl').join('\n');
        expect(control).to.match(/grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
        expect(control).to.match(/align-items:\s*stretch/);
        expect(declarationsFor(css, '.dialogControl .theia-button').join('\n')).to.match(/margin:\s*0/);
    });

    it('stacks the buttons at full width on narrow and touch viewports, primary action first, with 44 px targets', () => {
        const css = readStylesheet();
        const narrowStart = css.indexOf('@media (max-width: 767px), (pointer: coarse)');
        expect(narrowStart).to.be.greaterThan(-1);
        const narrow = css.slice(narrowStart);
        expect(narrow).to.match(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
        expect(narrow).to.match(/\.theia-button\.main\s*\{\s*order:\s*-1;/);
        expect(narrow).to.match(/min-height:\s*44px/);
        expect(narrow).to.match(/--qaap-trust-bar:\s*44px/);
        expect(css).to.match(/@media \(pointer: coarse\)[\s\S]*min-height:\s*48px/);
    });

    it('introduces no colour literals, so both light and dark themes keep the theme tokens', () => {
        const css = readStylesheet().replace(/\/\*[\s\S]*?\*\//g, '');
        expect(css).to.not.match(/#[0-9a-fA-F]{3,8}\b/);
        expect(css).to.not.match(/\b(rgba?|hsla?)\(/);
        expect(css).to.not.match(/--theia-(?!ui-|content-)[a-zA-Z]+-[a-zA-Z]+/);
    });

    it('uses !important only where the upstream rule it replaces uses it', () => {
        const css = readStylesheet().replace(/\/\*[\s\S]*?\*\//g, '');
        const important = css.split('\n').filter(line => line.includes('!important')).map(line => line.trim());
        expect(important).to.deep.equal([
            'font-size: calc(var(--theia-ui-font-size2) * 1.3) !important;',
            'padding-bottom: var(--qaap-trust-bar) !important;'
        ]);
    });
});
