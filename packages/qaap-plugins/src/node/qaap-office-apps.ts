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

/*
 * Header icons are Lucide icons (https://lucide.dev), inlined as SVG so the viewer needs no fonts or network.
 * Lucide is licensed under the ISC License; portions derived from Feather are MIT (Copyright (c) 2013-2023 Cole Bemis).
 */
const ICON_PANEL_LEFT = '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>';
const ICON_CHEVRON_DOWN = '<path d="m6 9 6 6 6-6"/>';
const ICON_SEARCH = '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>';
const ICON_ELLIPSIS = '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>';

function icon(paths: string, size: number, className?: string): string {
    const classes = className ? `office-icon ${className}` : 'office-icon';
    const sizing = `width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor"`;
    return `<svg class="${classes}" ${sizing} stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
}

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
            description: nls.localize('qaap/office/spreadsheetsDesc', 'Create and edit Excel workbooks in your project.'),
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
    const titles: Record<QaapOfficeAppName, string> = {
        documents: nls.localize('qaap/office/openWord', 'Open your Word file'),
        spreadsheets: nls.localize('qaap/office/openExcel', 'Excel workbooks'),
        presentations: nls.localize('qaap/office/openPowerPoint', 'Open your PowerPoint file'),
        pdf: nls.localize('qaap/office/openPdf', 'Open your PDF file'),
    };
    const label = {
        openFile: nls.localize('qaap/office/openFile', 'Open file'),
        find: nls.localize('qaap/office/find', 'Find in file'),
        previous: nls.localize('qaap/office/previous', 'Previous'),
        next: nls.localize('qaap/office/next', 'Next'),
    };
    const folder = '<span class="office-folder" aria-hidden="true"></span>';
    return `
<style>${style()}</style>
<header id="office-toolbar" hidden>
    <div id="office-toolbar-main">
        <button id="office-navigation-toggle" class="office-icon-button" type="button" aria-controls="office-navigation" aria-expanded="false"
            aria-label="${html(nls.localize('qaap/office/navigation', 'File navigation'))}" hidden>${icon(ICON_PANEL_LEFT, 18)}</button>
        <details id="office-files">
            <summary class="office-filename-summary"><span id="office-filename"></span>${icon(ICON_CHEVRON_DOWN, 14, 'office-chevron')}</summary>
            <div class="office-popup">
                <p>${html(nls.localize('qaap/office/recent', 'Recent files'))}</p>
                <div id="office-recent"></div>
                <button id="office-replace" type="button">${folder}${html(label.openFile)}</button>
            </div>
        </details>
        <div id="office-controls" class="office-view-controls"
            data-previous="${html(label.previous)}"
            data-next="${html(label.next)}"
            data-cell="${html(nls.localize('qaap/office/book/cell', 'Cell address'))}"
            data-formula="${html(nls.localize('qaap/office/book/formula', 'Formula or value'))}"
            data-save-failed="${html(nls.localize('qaap/office/book/save-failed', 'Save failed. Check the edit or reopen the file.'))}"
            data-book-failed="${html(nls.localize('qaap/office/book/book-failed', 'Could not open or create this workbook. Choose a unique name in an existing project folder.'))}"
            data-saved="${html(nls.localize('qaap/office/book/saved', 'Saved'))}"
            data-saving="${html(nls.localize('qaap/office/book/saving', 'Saving…'))}"
            data-drawings="${html(nls.localize('qaap/office/book/drawings', 'Charts and drawings hidden'))}"
            data-view-only="${html(nls.localize('qaap/office/book/view-only', 'Read only'))}"
            data-add-sheet="${html(nls.localize('qaap/office/book/add-sheet', 'Add worksheet'))}"
            data-bold="${html(nls.localize('qaap/office/book/bold', 'Bold'))}"
            data-italic="${html(nls.localize('qaap/office/book/italic', 'Italic'))}"
            data-left="${html(nls.localize('qaap/office/book/left', 'Align left'))}"
            data-center="${html(nls.localize('qaap/office/book/center', 'Center'))}"
            data-right="${html(nls.localize('qaap/office/book/right', 'Align right'))}"
            data-fill="${html(nls.localize('qaap/office/book/fill', 'Fill color'))}"
            data-number="${html(nls.localize('qaap/office/book/number', 'Number format'))}"
            data-sheets="${html(nls.localize('qaap/office/chooseSheet', 'Worksheet'))}"
            data-page="${html(nls.localize('qaap/office/page', 'Page'))}"
            data-page-number="${html(nls.localize('qaap/office/pageNumber', 'Page number'))}"
            data-page-total="${html(nls.localize('qaap/office/pageTotal', 'of {0}', '{0}'))}"
            data-previous-page="${html(nls.localize('qaap/office/previousPage', 'Previous page'))}"
            data-next-page="${html(nls.localize('qaap/office/nextPage', 'Next page'))}"
            data-pdf-controls="${html(nls.localize('qaap/office/pdfControls', 'PDF page and zoom controls'))}"
            data-zoom-out="${html(nls.localize('qaap/office/zoomOut', 'Zoom out'))}"
            data-zoom-in="${html(nls.localize('qaap/office/zoomIn', 'Zoom in'))}"
            data-fit="${html(nls.localize('qaap/office/fit', 'Fit'))}"
            data-fit-width="${html(nls.localize('qaap/office/fitWidth', 'Fit width'))}"
            data-slide="${html(nls.localize('qaap/office/slide', 'Slide'))}"
            data-pages="${html(nls.localize('qaap/office/pages', 'Pages'))}"
            data-outline="${html(nls.localize('qaap/office/outline', 'Outline'))}"
            data-slides="${html(nls.localize('qaap/office/slides', 'Slides'))}"
            data-no-outline="${html(nls.localize('qaap/office/noOutline', 'This file has no outline.'))}"
            data-add-to-chat="${html(nls.localize('qaap/office/addToChat', 'Add to chat'))}"
            data-add="${html(nls.localize('qaap/office/add', 'Add'))}"
            data-ask="${html(nls.localize('qaap/office/ask', 'Ask'))}"
            data-question="${html(nls.localize('qaap/office/askSelection', 'Ask about this selection'))}"
            data-send="${html(nls.localize('qaap/office/send', 'Send'))}"
            data-cancel="${html(nls.localize('qaap/office/cancel', 'Cancel'))}"
            data-sent="${html(nls.localize('qaap/office/sent', 'Question sent.'))}"
            data-added="${html(nls.localize('qaap/office/added', 'Added to the conversation draft.'))}"
            data-no-composer="${html(nls.localize('qaap/office/noComposer', 'Open a conversation or select a project to use this selection.'))}"
            data-copy="${html(nls.localize('qaap/office/copy', 'Copy'))}"
            data-copied="${html(nls.localize('qaap/office/copied', 'Copied'))}"></div>
        <button id="office-find" class="office-icon-button" type="button" aria-label="${html(label.find)}" title="${html(label.find)}" hidden>${icon(ICON_SEARCH, 18)}</button>
        <details id="office-menu">
            <summary class="office-icon-button" aria-label="${html(nls.localize('qaap/office/viewOptions', 'File options'))}">${icon(ICON_ELLIPSIS, 18)}</summary>
            <div class="office-popup">
                <div id="office-fit" hidden>
                    <button type="button" data-fit="width" aria-pressed="true">${html(nls.localize('qaap/office/fitWidth', 'Fit width'))}</button>
                    <button type="button" data-fit="page" aria-pressed="false">${html(nls.localize('qaap/office/fitPage', 'Fit page'))}</button>
                    <button type="button" data-fit="actual" aria-pressed="false">${html(nls.localize('qaap/office/actualSize', 'Actual size'))}<small>100%</small></button>
                </div>
                <button id="office-menu-find" type="button" hidden>${html(label.find)} <kbd id="office-find-shortcut"></kbd></button>
                <button id="office-reload" type="button">${html(nls.localize('qaap/office/reload', 'Reload from disk'))}</button>
            </div>
        </details>
    </div>
    <div id="office-search" role="search" hidden>
        <input id="office-query" type="search" aria-label="${html(label.find)}" placeholder="${html(label.find)}" maxlength="160" autocomplete="off">
        <span id="office-search-count" aria-live="polite"></span>
        <button id="office-search-prev" type="button" aria-label="${html(nls.localize('qaap/office/previousMatch', 'Previous match'))}">↑</button>
        <button id="office-search-next" type="button" aria-label="${html(nls.localize('qaap/office/nextMatch', 'Next match'))}">↓</button>
        <button id="office-search-close" type="button" aria-label="${html(nls.localize('qaap/office/closeSearch', 'Close search'))}">×</button>
    </div>
</header>
<input id="office-input" type="file" accept="${extension}" hidden>
<div id="office-status" role="status" hidden>${html(nls.localize('qaap/office/loading', 'Opening file…'))}</div>
<div id="office-error" role="alert"
    data-format="${html(nls.localize('qaap/office/badFormat', 'Choose a {0} file.', extension))}"
    data-picker="${html(nls.localize('qaap/office/pickerUnavailable', 'The file picker could not open. Select Open file to try again, or drop the file here.'))}"
    data-size="${html(nls.localize('qaap/office/tooLarge', 'This viewer supports files up to 48 MB.'))}"
    data-open="${html(nls.localize('qaap/office/openFailed', 'This file could not be opened. Check that it is readable and unprotected.'))}"></div>
<section id="office-drop">
    <h1>${html(titles[name])}</h1>
    ${name === 'spreadsheets' ? `<div id="office-new-book">
        <input id="office-book-name" required maxlength="200" value="${html(nls.localize('qaap/office/bookName', 'Workbook.xlsx'))}"
            aria-label="${html(nls.localize('qaap/office/bookPath', 'Workbook path in project'))}">
        <button type="button" id="office-create-book">${html(nls.localize('qaap/office/createBook', 'Create workbook'))}</button>
    </div>
    <select id="office-books" hidden aria-label="${html(nls.localize('qaap/office/projectBooks', 'Project workbooks'))}">
        <option value="">${html(nls.localize('qaap/office/openBook', 'Open from project…'))}</option>
    </select>` : `<p>${html(nls.localize('qaap/office/openAlongside', 'Read a local file alongside your conversation.'))}</p>`}
    <button id="office-pick" type="button">${folder}${html(label.openFile)}</button>
    <small>${html(nls.localize('qaap/office/chooseOrDrop', 'Choose or drop a {0} file', extension))}</small>
</section>
<div id="office-layout" hidden>
    <aside id="office-navigation" hidden></aside>
    <div id="office-content-host">
        <main id="office-content"></main>
        <div id="office-floating-controls"></div>
    </div>
</div>
<script>${app.bundle.replace(/<\/script/gi, '<\\/script')}</script>`;
}

function html(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
