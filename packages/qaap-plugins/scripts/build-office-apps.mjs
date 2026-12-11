// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { build } from 'esbuild';
import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const pdfjs = path.dirname(require.resolve('pdfjs-dist/package.json'));
const worker = await readFile(path.join(pdfjs, 'build/pdf.worker.mjs'), 'utf8');
const outdir = path.join(packageRoot, 'lib/office-apps');

async function base64Files(directory, extensions) {
    const names = (await readdir(directory)).filter(name => extensions.includes(path.extname(name)));
    return Object.fromEntries(await Promise.all(names.map(async name => [
        name, (await readFile(path.join(directory, name))).toString('base64'),
    ])));
}

const [cmaps, fonts] = await Promise.all([
    base64Files(path.join(pdfjs, 'cmaps'), ['.bcmap']),
    base64Files(path.join(pdfjs, 'standard_fonts'), ['.pfb', '.ttf']),
]);

// The rewrite is defined once in src/office/renderer-tooltip-patch.ts; the compiled copy in lib/ is what this script loads.
const { RENDERER_TOOLTIP_MARKER, RENDERER_TOOLTIP_PATTERN, rendererTooltipReplacement } = createRequire(import.meta.url)(
    path.join(packageRoot, 'lib/office/renderer-tooltip-patch.js'),
);

/**
 * Escapes the series name in the ECharts bubble tooltip of the renderer source. The match count must be exactly one
 * wherever the tooltip template appears, so a renderer upgrade cannot skip the fix silently.
 */
const rendererTooltipPatch = {
    name: 'pptx-renderer-tooltip-patch',
    setup(buildContext) {
        buildContext.onLoad({ filter: /[\\/]@aiden0z[\\/]pptx-renderer[\\/]dist[\\/].*\.js$/ }, async args => {
            const source = await readFile(args.path, 'utf8');
            const matches = [...source.matchAll(RENDERER_TOOLTIP_PATTERN)].length;
            if (matches !== 1 && source.includes(RENDERER_TOOLTIP_MARKER)) {
                throw new Error(`The renderer tooltip patch matches ${matches} times in ${args.path}; update src/office/renderer-tooltip-patch.ts.`);
            }
            if (matches !== 1) {
                return undefined;
            }
            return {
                contents: source.replace(RENDERER_TOOLTIP_PATTERN, (_match, variable) => rendererTooltipReplacement(variable)),
                loader: 'js',
            };
        });
    },
};

await build({
    absWorkingDir: packageRoot,
    entryPoints: {
        pdf: 'src/office/pdf.ts',
        presentations: 'src/office/presentations.ts',
        spreadsheets: 'src/office/spreadsheets.ts',
        documents: 'src/office/documents.ts',
    },
    define: {
        QAAP_PDF_WORKER: JSON.stringify(worker),
        QAAP_PDF_CMAPS: JSON.stringify(cmaps),
        QAAP_PDF_FONTS: JSON.stringify(fonts),
    },
    outdir,
    outExtension: { '.js': '.bundle' },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    minify: true,
    legalComments: 'inline',
    plugins: [rendererTooltipPatch],
});

const notices = path.join(outdir, 'licenses');
await mkdir(notices, { recursive: true });
await Promise.all([
    ['pdfjs-dist', path.join(pdfjs, 'LICENSE')],
    ['pdf-cmaps', path.join(pdfjs, 'cmaps/LICENSE')],
    ['foxit-fonts', path.join(pdfjs, 'standard_fonts/LICENSE_FOXIT')],
    ['liberation-fonts', path.join(pdfjs, 'standard_fonts/LICENSE_LIBERATION')],
    ['exceljs', require.resolve('exceljs/LICENSE')],
    ['docx-preview', path.join(path.dirname(require.resolve('docx-preview')), '../LICENSE')],
    ['pptx-renderer', path.join(path.dirname(require.resolve('@aiden0z/pptx-renderer')), '../LICENSE')],
].map(([name, file]) => copyFile(file, path.join(notices, `${name}.txt`))));
