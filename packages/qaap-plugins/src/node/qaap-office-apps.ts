// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { nls } from '@theia/core/lib/common/nls';
import { findQaapPackageFile } from '@theia/qaap-shared-core/lib/node/qaap-package-file';
import { isQaapOfficeAppName, QAAP_OFFICE_FORMATS, QAAP_OFFICE_MARKETPLACE, QAAP_OFFICE_VIEWER_ID, QaapOfficeAppName } from '../common/qaap-office-apps';
import { QAAP_PLUGINS_API_PATH, QaapPluginDetailsDTO } from '../common/qaap-plugin-types';
import type { QaapInstalledPluginRecord } from './qaap-plugin-store';

const VERSION = '1.0.0';

interface OfficeApp {
    readonly name: QaapOfficeAppName;
    readonly title: string;
    readonly description: string;
    readonly sha: string;
    readonly bundle: string;
    readonly file: string;
    readonly bundledAt: number;
}

const apps = new Map<QaapOfficeAppName, OfficeApp>();

function labels(name: QaapOfficeAppName): { title: string; description: string } {
    switch (name) {
        case 'pdf': return {
            title: nls.localize('qaap/office/pdf', 'PDF'),
            description: nls.localize('qaap/office/pdfDesc', 'Read PDF files page by page.'),
        };
        case 'presentations': return {
            title: nls.localize('qaap/office/presentations', 'Presentations'),
            description: nls.localize('qaap/office/presentationsDesc', 'Browse the slides in a PowerPoint presentation.'),
        };
        case 'spreadsheets': return {
            title: nls.localize('qaap/office/spreadsheets', 'Spreadsheets'),
            description: nls.localize('qaap/office/spreadsheetsDesc', 'Read Excel workbooks and switch between sheets.'),
        };
        case 'documents': return {
            title: nls.localize('qaap/office/documents', 'Documents'),
            description: nls.localize('qaap/office/documentsDesc', 'Read Word documents with their formatting.'),
        };
    }
}

function packageFile(relative: string): string | undefined {
    return findQaapPackageFile('@theia/qaap-plugins', relative, {
        directCandidate: path.join(__dirname, '../..', relative),
        startDirectory: __dirname,
    });
}

function style(): string {
    const file = packageFile('src/office/viewer.css');
    return file ? fs.readFileSync(file, 'utf8') : '';
}

function appFor(name: QaapOfficeAppName): OfficeApp | undefined {
    const cached = apps.get(name);
    if (cached) {
        return cached;
    }
    const file = packageFile(`lib/office-apps/${name}.bundle`);
    if (!file) {
        return undefined;
    }
    const bundle = fs.readFileSync(file, 'utf8');
    const sha = createHash('sha256').update(bundle).update(style()).digest('hex').slice(0, 40);
    const app = { name, ...labels(name), sha, bundle, file, bundledAt: fs.statSync(file).mtimeMs };
    apps.set(name, app);
    return app;
}

export function officeAppInstalledRecord(owner: string, id: string, override?: QaapInstalledPluginRecord): QaapInstalledPluginRecord | undefined {
    const [name, marketplace, extra] = id.split('@');
    if (marketplace !== QAAP_OFFICE_MARKETPLACE || extra !== undefined || !isQaapOfficeAppName(name)) {
        return undefined;
    }
    const app = appFor(name);
    if (!app) {
        return undefined;
    }
    const details: QaapPluginDetailsDTO = {
        manifest: {
            name, description: app.description, version: VERSION, author: 'Qaaq',
            homepage: 'https://github.com/zai-org/ZCode/tree/82a618d43999f50b22115cfba5d602ec2c6b9e8b/apps/zcode-cli/packages/office-runtime',
        },
        skills: [], commands: [], mcpServers: [], agents: 0, hooks: false, unsupportedComponents: [],
        sha: app.sha,
    };
    return {
        owner, id, name, marketplace, version: VERSION, sha: app.sha,
        path: path.dirname(app.file),
        installedAt: override?.installedAt ?? app.bundledAt,
        enabled: override?.enabled ?? true,
        manifest: { description: app.description, details, apps: [{ id: QAAP_OFFICE_VIEWER_ID, title: app.title, entry: app.file }] },
        components: { skills: [], commands: [] },
        unsupported: [],
    };
}

export function officeAppIconUrl(name: string): string | undefined {
    return isQaapOfficeAppName(name) ? `${QAAP_PLUGINS_API_PATH}/icons/${QAAP_OFFICE_MARKETPLACE}/${name}.png` : undefined;
}

export function officeAppIconFile(name: string): string | undefined {
    return isQaapOfficeAppName(name) ? packageFile(`src/icons/${QAAP_OFFICE_MARKETPLACE}/${name}.png`) : undefined;
}

export function renderOfficeApp(name: QaapOfficeAppName): string | undefined {
    const app = appFor(name);
    if (!app) {
        return undefined;
    }
    const extension = QAAP_OFFICE_FORMATS[name];
    const replace = nls.localize('qaap/office/replace', 'Open another file');
    const badFormat = nls.localize('qaap/office/badFormat', 'Choose a {0} file.', extension);
    const tooLarge = nls.localize('qaap/office/tooLarge', 'This viewer supports files up to 48 MB.');
    const failed = nls.localize('qaap/office/openFailed', 'This file could not be opened. Check that it is readable and unprotected.');
    return `
<style>${style()}</style>
<header id="office-toolbar">
    <div id="office-file" hidden><p id="office-filename"></p></div>
    <div id="office-controls" class="office-view-controls"
        data-previous="${html(nls.localize('qaap/office/previous', 'Previous'))}"
        data-next="${html(nls.localize('qaap/office/next', 'Next'))}"
        data-sheets="${html(nls.localize('qaap/office/chooseSheet', 'Worksheet'))}"></div>
    <button id="office-pick" type="button" data-replace="${html(replace)}">${html(nls.localize('qaap/office/openFile', 'Open file'))}</button>
    <input id="office-input" type="file" accept="${extension}" hidden>
</header>
<section id="office-drop">
    <h1>${html(app.title)}</h1>
    <p>${html(nls.localize('qaap/office/dropFile', 'Choose or drop a {0} file to open it here.', extension))}</p>
</section>
<div id="office-status" role="status" hidden>${html(nls.localize('qaap/office/loading', 'Opening file…'))}</div>
<div id="office-error" role="alert" data-format="${html(badFormat)}" data-size="${html(tooLarge)}" data-open="${html(failed)}"></div>
<main id="office-content"></main>
<script>${app.bundle.replace(/<\/script/gi, '<\\/script')}</script>`;
}

function html(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
