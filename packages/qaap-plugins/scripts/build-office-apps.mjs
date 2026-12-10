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
