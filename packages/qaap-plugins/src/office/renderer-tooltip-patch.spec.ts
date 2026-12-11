// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { escapeTooltipHtml, RENDERER_TOOLTIP_PATTERN, rendererTooltipReplacement } from './renderer-tooltip-patch';

describe('renderer tooltip escaping', () => {
    it('escapes the characters that start markup or end an attribute', () => {
        expect(escapeTooltipHtml('<img src=x onerror="alert(1)">'))
            .to.equal('&#60;img src=x onerror=&#34;alert(1)&#34;&#62;');
        expect(escapeTooltipHtml("a&b'c")).to.equal('a&#38;b&#39;c');
    });

    it('leaves ordinary series names unchanged', () => {
        expect(escapeTooltipHtml('Ventas 2026')).to.equal('Ventas 2026');
    });

    it('produces the same escaping when the replacement is evaluated', () => {
        // The replacement is the body of a template literal, so it is evaluated the way the renderer evaluates it.
        for (const variable of ['k', 'w']) {
            const body = rendererTooltipReplacement(variable).slice(1);
            const render = new Function(variable, `return \`${body}\`;`) as (series: { seriesName: string }) => string;
            const name = '<b>"Q&A" \'x\'</b>';
            expect(render({ seriesName: name })).to.equal(`${escapeTooltipHtml(name)}<br/>x: `);
        }
    });

    it('matches the tooltip template of both renderer builds exactly once each', () => {
        const samples = [
            'return `${k.seriesName}<br/>x: ${k.value[0]}, y: ${k.value[1]}`;',
            'return `${w.seriesName}<br/>x: ${w.value[0]}, y: ${w.value[1]}`;',
        ];
        for (const sample of samples) {
            expect([...sample.matchAll(RENDERER_TOOLTIP_PATTERN)]).to.have.length(1);
        }
    });

    it('rewrites the matched template so the series name is escaped', () => {
        const source = 'return `${w.seriesName}<br/>x: ${w.value[0]}`;';
        const patched = source.replace(RENDERER_TOOLTIP_PATTERN, (_match, variable: string) => rendererTooltipReplacement(variable));
        expect(patched).to.contain('String(w.seriesName).replace(');
        expect(patched).to.contain('<br/>x: ${w.value[0]}');
    });
});
