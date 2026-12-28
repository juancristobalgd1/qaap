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

/** The texts of the sheet editor's menus, sent to the viewer as one JSON attribute. */
function bookLabels(): Record<string, string> {
    return {
        files: nls.localize('qaap/office/book/menu/files', 'Files'),
        openFile: nls.localize('qaap/office/book/menu/openFile', 'Open file…'),
        goTo: nls.localize('qaap/office/book/menu/goTo', 'Go to'),
        firstCell: nls.localize('qaap/office/book/menu/firstCell', 'First cell'),
        lastCell: nls.localize('qaap/office/book/menu/lastCell', 'Last cell with data'),
        typeHere: nls.localize('qaap/office/book/menu/typeHere', 'Type a value, = for a formula, or @ to ask the agent'),
        newDocument: nls.localize('qaap/office/book/menu/newDocument', 'New document'),
        saveAs: nls.localize('qaap/office/book/menu/saveAs', 'Save as…'),
        saveDocument: nls.localize('qaap/office/book/menu/saveDocument', 'Save document'),
        fileName: nls.localize('qaap/office/book/menu/fileName', 'File name'),
        savePlace: nls.localize('qaap/office/book/menu/savePlace', 'Saved in this project.'),
        saved: nls.localize('qaap/office/book/menu/saved', 'Saved.'),
        savedAlready: nls.localize('qaap/office/book/menu/savedAlready', 'Changes are saved as you make them.'),
        refreshed: nls.localize('qaap/office/book/menu/refreshed', 'Updated: the file changed outside this sheet.'),
        nameTaken: nls.localize('qaap/office/book/menu/nameTaken', 'The project already has a file with this name.'),
        saveNeedsConversation: nls.localize('qaap/office/book/menu/saveNeedsConversation', 'Choose a project first. You can also download a copy.'),
        connectedSheet: nls.localize('qaap/office/book/menu/connectedSheet', 'Add connected sheet'),
        connectHint: nls.localize('qaap/office/book/menu/connectHint', 'Use “Refresh data” in the sheet’s menu to take the file’s changes.'),
        connect: nls.localize('qaap/office/book/menu/connect', 'Connect'),
        projectFile: nls.localize('qaap/office/book/menu/projectFile', 'Project file'),
        noTables: nls.localize('qaap/office/book/menu/noTables', 'This project has no CSV files.'),
        connectFailed: nls.localize('qaap/office/book/menu/connectFailed', 'The project file could not be read.'),
        refreshData: nls.localize('qaap/office/book/menu/refreshData', 'Refresh data'),
        settings: nls.localize('qaap/office/book/menu/settings', 'Spreadsheet settings'),
        separators: nls.localize('qaap/office/book/menu/separators', 'Number separators'),
        languageNumbers: nls.localize('qaap/office/book/menu/languageNumbers', 'Automatic, by language'),
        askFormatPrefix: nls.localize('qaap/office/book/menu/askFormatPrefix', 'In the open spreadsheet, change the format of the selected cells:'),
        note: nls.localize('qaap/office/book/menu/note', 'Note'),
        notePlaceholder: nls.localize('qaap/office/book/menu/notePlaceholder', 'Write a note for this cell'),
        save: nls.localize('qaap/office/book/menu/save', 'Save'),
        notes: nls.localize('qaap/office/book/menu/notes', 'Notes in this sheet'),
        noNotes: nls.localize('qaap/office/book/menu/noNotes', 'No notes in this sheet'),
        fileActions: nls.localize('qaap/office/book/menu/fileActions', 'File actions'),
        download: nls.localize('qaap/office/book/menu/download', 'Download a copy'),
        find: nls.localize('qaap/office/book/menu/find', 'Find in file'),
        reload: nls.localize('qaap/office/book/menu/reload', 'Reload from disk'),
        rename: nls.localize('qaap/office/book/menu/rename', 'Rename'),
        duplicate: nls.localize('qaap/office/book/menu/duplicate', 'Duplicate sheet'),
        deleteSheet: nls.localize('qaap/office/book/menu/deleteSheet', 'Delete sheet'),
        sheetActions: nls.localize('qaap/office/book/menu/sheetActions', 'Sheet actions'),
        allSheets: nls.localize('qaap/office/book/menu/allSheets', 'All sheets'),
        addSheet: nls.localize('qaap/office/book/menu/addSheet', 'Add sheet'),
        blankSheet: nls.localize('qaap/office/book/menu/blankSheet', 'Blank sheet'),
        alignment: nls.localize('qaap/office/book/menu/alignment', 'Alignment and text'),
        left: nls.localize('qaap/office/book/menu/left', 'Left'),
        center: nls.localize('qaap/office/book/menu/center', 'Center'),
        right: nls.localize('qaap/office/book/menu/right', 'Right'),
        automatic: nls.localize('qaap/office/book/menu/automatic', 'Automatic'),
        automaticHint: nls.localize('qaap/office/book/menu/automaticHint', 'Based on each cell’s content'),
        top: nls.localize('qaap/office/book/menu/top', 'Top'),
        middle: nls.localize('qaap/office/book/menu/middle', 'Middle'),
        bottom: nls.localize('qaap/office/book/menu/bottom', 'Bottom'),
        fontSize: nls.localize('qaap/office/book/menu/fontSize', 'Font size'),
        wrapping: nls.localize('qaap/office/book/menu/wrapping', 'Text wrapping'),
        overflow: nls.localize('qaap/office/book/menu/overflow', 'Overflow'),
        wrap: nls.localize('qaap/office/book/menu/wrap', 'Wrap'),
        customColor: nls.localize('qaap/office/book/menu/customColor', 'Custom color'),
        number: nls.localize('qaap/office/book/menu/number', 'Number'),
        integer: nls.localize('qaap/office/book/menu/integer', 'Whole number'),
        currency: nls.localize('qaap/office/book/menu/currency', 'Currency'),
        percent: nls.localize('qaap/office/book/menu/percent', 'Percent'),
        date: nls.localize('qaap/office/book/menu/date', 'Date'),
        plainText: nls.localize('qaap/office/book/menu/plainText', 'Plain text'),
        more: nls.localize('qaap/office/book/menu/more', 'More'),
        conditional: nls.localize('qaap/office/book/menu/conditional', 'Conditional formatting'),
        greaterThan: nls.localize('qaap/office/book/menu/greaterThan', 'Greater than'),
        lessThan: nls.localize('qaap/office/book/menu/lessThan', 'Less than'),
        equal: nls.localize('qaap/office/book/menu/equal', 'Equal to'),
        containsText: nls.localize('qaap/office/book/menu/containsText', 'Text contains'),
        value: nls.localize('qaap/office/book/menu/value', 'Value'),
        apply: nls.localize('qaap/office/book/menu/apply', 'Apply color'),
        removeRules: nls.localize('qaap/office/book/menu/removeRules', 'Remove rules here'),
        insertRows: nls.localize('qaap/office/book/menu/insertRows', 'Insert rows'),
        insertColumns: nls.localize('qaap/office/book/menu/insertColumns', 'Insert columns'),
        above: nls.localize('qaap/office/book/menu/above', 'Above'),
        below: nls.localize('qaap/office/book/menu/below', 'Below'),
        leftSide: nls.localize('qaap/office/book/menu/leftSide', 'To the left'),
        rightSide: nls.localize('qaap/office/book/menu/rightSide', 'To the right'),
        underline: nls.localize('qaap/office/book/menu/underline', 'Underline'),
        strikethrough: nls.localize('qaap/office/book/menu/strikethrough', 'Strikethrough'),
        borders: nls.localize('qaap/office/book/menu/borders', 'Borders'),
        allBorders: nls.localize('qaap/office/book/menu/allBorders', 'All borders'),
        outerBorder: nls.localize('qaap/office/book/menu/outerBorder', 'Outer border'),
        noBorder: nls.localize('qaap/office/book/menu/noBorder', 'No border'),
        moreActions: nls.localize('qaap/office/book/menu/moreActions', 'More actions'),
        undo: nls.localize('qaap/office/book/menu/undo', 'Undo'),
        redo: nls.localize('qaap/office/book/menu/redo', 'Redo'),
        clear: nls.localize('qaap/office/book/menu/clear', 'Clear contents'),
        deleteRows: nls.localize('qaap/office/book/menu/deleteRows', 'Delete rows'),
        deleteColumns: nls.localize('qaap/office/book/menu/deleteColumns', 'Delete columns'),
        textColor: nls.localize('qaap/office/book/menu/textColor', 'Text color'),
        defaultColor: nls.localize('qaap/office/book/menu/defaultColor', 'Default color'),
        noFill: nls.localize('qaap/office/book/menu/noFill', 'No fill'),
        export: nls.localize('qaap/office/book/menu/export', 'Export'),
        protectedSheet: nls.localize('qaap/office/book/menu/protectedSheet', 'This sheet is protected'),
        black: nls.localize('qaap/office/book/menu/black', 'Black'),
        gray: nls.localize('qaap/office/book/menu/gray', 'Gray'),
        white: nls.localize('qaap/office/book/menu/white', 'White'),
        red: nls.localize('qaap/office/book/menu/red', 'Red'),
        orange: nls.localize('qaap/office/book/menu/orange', 'Orange'),
        green: nls.localize('qaap/office/book/menu/green', 'Green'),
        blue: nls.localize('qaap/office/book/menu/blue', 'Blue'),
        purple: nls.localize('qaap/office/book/menu/purple', 'Purple'),
        thin: nls.localize('qaap/office/book/menu/thin', 'Thin'),
        medium: nls.localize('qaap/office/book/menu/medium', 'Medium'),
        thick: nls.localize('qaap/office/book/menu/thick', 'Thick'),
        dashed: nls.localize('qaap/office/book/menu/dashed', 'Dashed'),
        gridlines: nls.localize('qaap/office/book/menu/gridlines', 'Show gridlines'),
        color: nls.localize('qaap/office/book/menu/color', 'Color'),
        thickness: nls.localize('qaap/office/book/menu/thickness', 'Thickness'),
        innerBorders: nls.localize('qaap/office/book/menu/innerBorders', 'Inner borders'),
        horizontalBorders: nls.localize('qaap/office/book/menu/horizontalBorders', 'Horizontal borders'),
        verticalBorders: nls.localize('qaap/office/book/menu/verticalBorders', 'Vertical borders'),
        leftBorder: nls.localize('qaap/office/book/menu/leftBorder', 'Left border'),
        topBorder: nls.localize('qaap/office/book/menu/topBorder', 'Top border'),
        rightBorder: nls.localize('qaap/office/book/menu/rightBorder', 'Right border'),
        bottomBorder: nls.localize('qaap/office/book/menu/bottomBorder', 'Bottom border'),
        highlightRule: nls.localize('qaap/office/book/menu/highlightRule', 'Highlight rule'),
        addRule: nls.localize('qaap/office/book/menu/addRule', 'Add rule'),
        colorScale: nls.localize('qaap/office/book/menu/colorScale', 'Color scale'),
        dataBars: nls.localize('qaap/office/book/menu/dataBars', 'Data bars'),
        rules: nls.localize('qaap/office/book/menu/rules', 'Rules in this sheet'),
        noRules: nls.localize('qaap/office/book/menu/noRules', 'This sheet has no rules'),
        deleteRule: nls.localize('qaap/office/book/menu/deleteRule', 'Delete rule'),
        addHighlight: nls.localize('qaap/office/book/menu/addHighlight', 'Add highlight rule'),
        addScale: nls.localize('qaap/office/book/menu/addScale', 'Add color scale rule'),
        addBars: nls.localize('qaap/office/book/menu/addBars', 'Add data bars rule'),
        showRules: nls.localize('qaap/office/book/menu/showRules', 'Show rules'),
        scaleBlue: nls.localize('qaap/office/book/menu/scaleBlue', 'White to blue'),
        scaleTraffic: nls.localize('qaap/office/book/menu/scaleTraffic', 'Red, yellow, green'),
        scaleTrafficReverse: nls.localize('qaap/office/book/menu/scaleTrafficReverse', 'Green, yellow, red'),
        scaleHeat: nls.localize('qaap/office/book/menu/scaleHeat', 'Light to orange'),
        askRule: nls.localize('qaap/office/book/menu/askRule', 'Ask the agent for a rule'),
        askRulePrefix: nls.localize('qaap/office/book/menu/askRulePrefix', 'In the open spreadsheet, add conditional formatting for the selected cells:'),
        askChart: nls.localize('qaap/office/book/menu/askChart', 'Ask the agent for a chart'),
        askChartPrefix: nls.localize('qaap/office/book/menu/askChartPrefix', 'In the open spreadsheet, add a chart from the selected cells:'),
        insertChart: nls.localize('qaap/office/book/menu/insertChart', 'Insert chart'),
        dataRange: nls.localize('qaap/office/book/menu/dataRange', 'Data range, such as B2:F2'),
        sparkline: nls.localize('qaap/office/book/menu/sparkline', 'Sparkline'),
        sparklines: nls.localize('qaap/office/book/menu/sparklines', 'Sparklines'),
        line: nls.localize('qaap/office/book/menu/line', 'Line'),
        columns: nls.localize('qaap/office/book/menu/columns', 'Columns'),
        columnChart: nls.localize('qaap/office/book/menu/columnChart', 'Column chart'),
        lineChart: nls.localize('qaap/office/book/menu/lineChart', 'Line chart'),
        moreTypes: nls.localize('qaap/office/book/menu/moreTypes', 'More types'),
        barChart: nls.localize('qaap/office/book/menu/barChart', 'Bar chart'),
        stackedChart: nls.localize('qaap/office/book/menu/stackedChart', 'Stacked columns'),
        percentChart: nls.localize('qaap/office/book/menu/percentChart', '100% stacked columns'),
        areaChart: nls.localize('qaap/office/book/menu/areaChart', 'Area chart'),
        doughnutChart: nls.localize('qaap/office/book/menu/doughnutChart', 'Pie chart'),
        timeline: nls.localize('qaap/office/book/menu/timeline', 'Timeline'),
        statusBoard: nls.localize('qaap/office/book/menu/statusBoard', 'Status board'),
        kpiCards: nls.localize('qaap/office/book/menu/kpiCards', 'KPI cards'),
        funnel: nls.localize('qaap/office/book/menu/funnel', 'Funnel'),
        progressBars: nls.localize('qaap/office/book/menu/progressBars', 'Progress bars'),
        waterfall: nls.localize('qaap/office/book/menu/waterfall', 'Waterfall'),
        heatmap: nls.localize('qaap/office/book/menu/heatmap', 'Heatmap'),
        quickChart: nls.localize('qaap/office/book/menu/quickChart', 'Quick chart'),
        dropdown: nls.localize('qaap/office/book/menu/dropdown', 'Dropdown menu'),
        options: nls.localize('qaap/office/book/menu/options', 'Options'),
        optionsHint: nls.localize('qaap/office/book/menu/optionsHint', 'One option per line'),
        person: nls.localize('qaap/office/book/menu/person', 'Person'),
        personName: nls.localize('qaap/office/book/menu/personName', 'Name'),
        checkbox: nls.localize('qaap/office/book/menu/checkbox', 'Checkbox'),
        progressBar: nls.localize('qaap/office/book/menu/progressBar', 'Progress bar'),
        removeType: nls.localize('qaap/office/book/menu/removeType', 'Remove cell type'),
        customFormat: nls.localize('qaap/office/book/menu/customFormat', 'Custom format'),
        searchFormat: nls.localize('qaap/office/book/menu/searchFormat', 'Search a type or format, or describe one'),
        dateTime: nls.localize('qaap/office/book/menu/dateTime', 'Date and time'),
        link: nls.localize('qaap/office/book/menu/link', 'Link'),
        linkText: nls.localize('qaap/office/book/menu/linkText', 'Text to show'),
        addLink: nls.localize('qaap/office/book/menu/addLink', 'Add link'),
        editLink: nls.localize('qaap/office/book/menu/editLink', 'Edit link'),
        openLink: nls.localize('qaap/office/book/menu/openLink', 'Open link'),
        nameRange: nls.localize('qaap/office/book/menu/nameRange', 'Name this range'),
        rangeName: nls.localize('qaap/office/book/menu/rangeName', 'Name, such as sales'),
        namedRanges: nls.localize('qaap/office/book/menu/namedRanges', 'Named ranges'),
        deleteName: nls.localize('qaap/office/book/menu/deleteName', 'Delete a name'),
        summarySheet: nls.localize('qaap/office/book/menu/summarySheet', 'Add summary sheet'),
        summaryName: nls.localize('qaap/office/book/menu/summaryName', 'Summary'),
        summaryNeedsTable: nls.localize('qaap/office/book/menu/summaryNeedsTable', 'Select a table with a header row and at least two columns.'),
        groupBy: nls.localize('qaap/office/book/menu/groupBy', 'Group by'),
        summarize: nls.localize('qaap/office/book/menu/summarize', 'Summarize by'),
        sum: nls.localize('qaap/office/book/menu/sum', 'Sum'),
        count: nls.localize('qaap/office/book/menu/count', 'Count'),
        average: nls.localize('qaap/office/book/menu/average', 'Average'),
        total: nls.localize('qaap/office/book/menu/total', 'Total'),
        create: nls.localize('qaap/office/book/menu/create', 'Create'),
        importCsv: nls.localize('qaap/office/book/menu/importCsv', 'Import CSV'),
        csvTooLarge: nls.localize('qaap/office/book/menu/csvTooLarge', 'This file is larger than 10 MB.'),
        history: nls.localize('qaap/office/book/menu/history', 'Version history'),
        restore: nls.localize('qaap/office/book/menu/restore', 'Restore'),
        current: nls.localize('qaap/office/book/menu/current', 'Current'),
        rowAbove: nls.localize('qaap/office/book/menu/rowAbove', 'Row above'),
        rowBelow: nls.localize('qaap/office/book/menu/rowBelow', 'Row below'),
        columnLeft: nls.localize('qaap/office/book/menu/columnLeft', 'Column to the left'),
        columnRight: nls.localize('qaap/office/book/menu/columnRight', 'Column to the right'),
        moreStyles: nls.localize('qaap/office/book/menu/moreStyles', 'More text styles'),
        clearFormat: nls.localize('qaap/office/book/menu/clearFormat', 'Clear formatting'),
        freeze: nls.localize('qaap/office/book/menu/freeze', 'Freeze'),
        freezeRow: nls.localize('qaap/office/book/menu/freezeRow', 'First row'),
        freezeColumn: nls.localize('qaap/office/book/menu/freezeColumn', 'First column'),
        freezeUpTo: nls.localize('qaap/office/book/menu/freezeUpTo', 'Up to'),
        unfreeze: nls.localize('qaap/office/book/menu/unfreeze', 'Unfreeze'),
        comment: nls.localize('qaap/office/book/menu/comment', 'Comment'),
        askAgent: nls.localize('qaap/office/book/menu/askAgent', 'Ask the agent'),
        cut: nls.localize('qaap/office/book/menu/cut', 'Cut'),
        copy: nls.localize('qaap/office/book/menu/copy', 'Copy'),
        paste: nls.localize('qaap/office/book/menu/paste', 'Paste'),
        pasteHint: nls.localize('qaap/office/book/menu/pasteHint', 'Press the paste shortcut to paste here.'),
        insertLines: nls.localize('qaap/office/book/menu/insertLines', 'Insert rows or columns'),
        erase: nls.localize('qaap/office/book/menu/erase', 'Clear'),
        contents: nls.localize('qaap/office/book/menu/contents', 'Contents'),
        formatOnly: nls.localize('qaap/office/book/menu/formatOnly', 'Formatting'),
        notesOnly: nls.localize('qaap/office/book/menu/notesOnly', 'Notes'),
        everything: nls.localize('qaap/office/book/menu/everything', 'Everything'),
        deleteLines: nls.localize('qaap/office/book/menu/deleteLines', 'Delete rows or columns'),
        deleteRow: nls.localize('qaap/office/book/menu/deleteRow', 'Delete row'),
        deleteColumn: nls.localize('qaap/office/book/menu/deleteColumn', 'Delete column'),
        sort: nls.localize('qaap/office/book/menu/sort', 'Sort'),
        ascending: nls.localize('qaap/office/book/menu/ascending', 'A to Z'),
        descending: nls.localize('qaap/office/book/menu/descending', 'Z to A'),
        filter: nls.localize('qaap/office/book/menu/filter', 'Filter'),
        removeFilter: nls.localize('qaap/office/book/menu/removeFilter', 'Remove filter'),
        unprotect: nls.localize('qaap/office/book/menu/unprotect', 'Unprotect sheet'),
        protectCells: nls.localize('qaap/office/book/menu/protectCells', 'Protect cells'),
        protectSheet: nls.localize('qaap/office/book/menu/protectSheet', 'Protect sheet'),
        cellType: nls.localize('qaap/office/book/menu/cellType', 'Cell type'),
        format: nls.localize('qaap/office/book/menu/format', 'Format'),
        blank: nls.localize('qaap/office/book/menu/blank', '(Blank)'),
        selectAll: nls.localize('qaap/office/book/menu/selectAll', 'Select all'),
        copyLink: nls.localize('qaap/office/book/menu/copyLink', 'Copy link to sheet'),
        linkCopied: nls.localize('qaap/office/book/menu/linkCopied', 'Link copied.'),
        copyFailed: nls.localize('qaap/office/book/menu/copyFailed', 'Could not copy the link.'),
        hideSheet: nls.localize('qaap/office/book/menu/hideSheet', 'Hide sheet'),
        hiddenSheets: nls.localize('qaap/office/book/menu/hiddenSheets', 'Show hidden sheet'),
        freezeRows: nls.localize('qaap/office/book/menu/freezeRows', 'Freeze rows'),
        freezeColumns: nls.localize('qaap/office/book/menu/freezeColumns', 'Freeze columns'),
        insertRowAbove: nls.localize('qaap/office/book/menu/insertRowAbove', 'Insert row above'),
        insertRowBelow: nls.localize('qaap/office/book/menu/insertRowBelow', 'Insert row below'),
        insertColumnLeft: nls.localize('qaap/office/book/menu/insertColumnLeft', 'Insert column to the left'),
        insertColumnRight: nls.localize('qaap/office/book/menu/insertColumnRight', 'Insert column to the right'),
        moveUp: nls.localize('qaap/office/book/menu/moveUp', 'Move row up'),
        moveDown: nls.localize('qaap/office/book/menu/moveDown', 'Move row down'),
        moveLeft: nls.localize('qaap/office/book/menu/moveLeft', 'Move column left'),
        moveRight: nls.localize('qaap/office/book/menu/moveRight', 'Move column right'),
        resizeRow: nls.localize('qaap/office/book/menu/resizeRow', 'Resize row'),
        resizeColumn: nls.localize('qaap/office/book/menu/resizeColumn', 'Resize column'),
        pixels: nls.localize('qaap/office/book/menu/pixels', 'Size in pixels'),
        fitContent: nls.localize('qaap/office/book/menu/fitContent', 'Fit to content'),
        hideRow: nls.localize('qaap/office/book/menu/hideRow', 'Hide row'),
        hideColumn: nls.localize('qaap/office/book/menu/hideColumn', 'Hide column'),
        showRows: nls.localize('qaap/office/book/menu/showRows', 'Show hidden rows'),
        showColumns: nls.localize('qaap/office/book/menu/showColumns', 'Show hidden columns'),
        groupRow: nls.localize('qaap/office/book/menu/groupRow', 'Group row'),
        groupColumn: nls.localize('qaap/office/book/menu/groupColumn', 'Group column'),
        ungroup: nls.localize('qaap/office/book/menu/ungroup', 'Ungroup'),
        merge: nls.localize('qaap/office/book/menu/merge', 'Merge cells'),
        unmerge: nls.localize('qaap/office/book/menu/unmerge', 'Unmerge cells'),
    };
}

/** Why an edit was refused, by the English text of its error. Errors missing here show a general message. */
export function editProblems(): Record<string, string> {
    return {
        'A link starts with https:// or mailto:.': nls.localize('qaap/office/book/problem/link-address', 'A link starts with https:// or mailto:.'),
        'A list takes options without commas, up to 255 characters in total.': nls.localize('qaap/office/book/problem/list-options', 'A list takes options without commas, up to 255 characters in total.'),
        'A name starts with a letter, has no spaces and does not look like a cell.': nls.localize('qaap/office/book/problem/range-name', 'A name starts with a letter, has no spaces and does not look like a cell.'),
        'A workbook needs one visible sheet.': nls.localize('qaap/office/book/problem/last-sheet', 'A workbook needs one visible sheet.'),
        'A sheet with this name already exists.': nls.localize('qaap/office/book/problem/sheet-exists', 'A sheet with this name already exists.'),
        'Cannot paste over part of a merged block.': nls.localize('qaap/office/book/problem/paste-merged', 'Cannot paste over part of a merged block.'),
        'Select fewer cells to copy.': nls.localize('qaap/office/book/problem/copy-cells', 'Select fewer cells to copy.'),
        'The copied cells do not fit here.': nls.localize('qaap/office/book/problem/paste-fit', 'The copied cells do not fit here.'),
        'The new data would cover other cells of this sheet.': nls.localize('qaap/office/book/problem/refresh-cover', 'The new data would cover other cells of this sheet.'),
        'Another sheet uses this one in a formula.': nls.localize('qaap/office/book/problem/sheet-in-use', 'Another sheet uses this one in a formula.'),
        'Cannot fill merged cells.': nls.localize('qaap/office/book/problem/fill-merged', 'Cannot fill merged cells.'),
        'Cannot move lines that cross merged cells.': nls.localize('qaap/office/book/problem/move-merged', 'Cannot move lines that cross merged cells.'),
        'Cannot safely move cells in a sheet with tables.': nls.localize('qaap/office/book/problem/move-tables', 'Cannot safely move cells in a sheet with tables.'),
        'Cannot safely move cells used by whole-row or whole-column formulas.': nls.localize('qaap/office/book/problem/move-whole-lines', 'Cannot safely move cells used by whole-row or whole-column formulas.'),
        'Cannot sort merged cells.': nls.localize('qaap/office/book/problem/sort-merged', 'Cannot sort merged cells.'),
        'Edit the top-left cell of the merged range.': nls.localize('qaap/office/book/problem/edit-merged', 'Edit the top-left cell of the merged range.'),
        'Formula calculation limit exceeded.': nls.localize('qaap/office/book/problem/formula-limit', 'Formula calculation limit exceeded.'),
        'Formula range too large.': nls.localize('qaap/office/book/problem/formula-range', 'Formula range too large.'),
        'Select fewer rows or columns.': nls.localize('qaap/office/book/problem/select-fewer', 'Select fewer rows or columns.'),
        'The table needs a header and between 1 and 2000 groups.': nls.localize('qaap/office/book/problem/summary-groups', 'The table needs a header and between 1 and 2000 groups.'),
        'These cells are protected. Unprotect the sheet first.': nls.localize('qaap/office/book/problem/protected', 'These cells are protected. Unprotect the sheet first.'),
        'These cells share a rule with a larger range.': nls.localize('qaap/office/book/problem/shared-rule', 'These cells share a rule with a larger range.'),
        'These lines cannot move further.': nls.localize('qaap/office/book/problem/move-end', 'These lines cannot move further.'),
        'This file has too many cells.': nls.localize('qaap/office/book/problem/file-cells', 'This file has too many cells.'),
        'This sheet is protected with a password.': nls.localize('qaap/office/book/problem/password', 'This sheet is protected with a password.'),
        'This workbook is read-only.': nls.localize('qaap/office/book/problem/read-only', 'This workbook is read-only.'),
        'Too many cells to fill.': nls.localize('qaap/office/book/problem/fill-cells', 'Too many cells to fill.'),
        'Unsupported spreadsheet formula.': nls.localize('qaap/office/book/problem/formula', 'Unsupported spreadsheet formula.'),
        'A timeline needs a name, a start and a duration column.': nls.localize('qaap/office/book/problem/timeline', 'A timeline needs a name, a start and a duration column.'),
        'Select a table with at least one column of numbers.': nls.localize('qaap/office/book/problem/chart-numbers', 'Select a table with at least one column of numbers.'),
    };
}

/** What each saved version changed, by edit. */
function changeLabels(): Record<string, string> {
    return {
        'open': nls.localize('qaap/office/book/change/open', 'Opened'),
        'write_cells': nls.localize('qaap/office/book/change/write_cells', 'Edited cells'),
        'format_cells': nls.localize('qaap/office/book/change/format_cells', 'Changed format'),
        'border': nls.localize('qaap/office/book/change/border', 'Changed borders'),
        'shift': nls.localize('qaap/office/book/change/shift', 'Inserted or deleted cells'),
        'erase': nls.localize('qaap/office/book/change/erase', 'Cleared cells'),
        'paste': nls.localize('qaap/office/book/change/paste', 'Pasted cells'),
        'import': nls.localize('qaap/office/book/change/import', 'Loaded data'),
        'outside': nls.localize('qaap/office/book/change/outside', 'Changed outside this sheet'),
        'fill': nls.localize('qaap/office/book/change/fill', 'Filled cells'),
        'chart': nls.localize('qaap/office/book/change/chart', 'Added a chart'),
        'drawing': nls.localize('qaap/office/book/change/drawing', 'Changed a chart'),
        'sort': nls.localize('qaap/office/book/change/sort', 'Sorted'),
        'filter-rows': nls.localize('qaap/office/book/change/filter-rows', 'Filtered'),
        'restore': nls.localize('qaap/office/book/change/restore', 'Restored a version'),
        'move': nls.localize('qaap/office/book/change/move', 'Moved rows or columns'),
        'other': nls.localize('qaap/office/book/change/other', 'Changed the sheet'),
    };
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
            ${name === 'spreadsheets' ? `data-book="${html(JSON.stringify(bookLabels()))}" data-changes="${html(JSON.stringify(changeLabels()))}"
            data-problems="${html(JSON.stringify(editProblems()))}"
            data-no-chart="${html(nls.localize('qaap/office/book/no-chart', 'This drawing is kept in the file but not shown here.'))}"
            data-delete-chart="${html(nls.localize('qaap/office/book/delete-chart', 'Delete chart'))}"
            data-filter-by="${html(nls.localize('qaap/office/book/filter-by', 'Filter this column'))}"` : ''}
            data-cell="${html(nls.localize('qaap/office/book/cell', 'Cell address'))}"
            data-formula="${html(nls.localize('qaap/office/book/formula', 'Formula or value'))}"
            data-save-failed="${html(nls.localize('qaap/office/book/save-failed', 'Save failed. Check the edit or reopen the file.'))}"
            data-book-failed="${html(nls.localize('qaap/office/book/book-failed', 'Could not open or save this workbook. Use a name in an existing project folder.'))}"
            data-drawings="${html(nls.localize('qaap/office/book/drawings', 'Charts and drawings hidden'))}"
            data-view-only="${html(nls.localize('qaap/office/book/view-only', 'Read only'))}"
            data-bold="${html(nls.localize('qaap/office/book/bold', 'Bold'))}"
            data-italic="${html(nls.localize('qaap/office/book/italic', 'Italic'))}"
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
    ${name === 'spreadsheets' ? '' : `<p>${html(nls.localize('qaap/office/openAlongside', 'Read a local file alongside your conversation.'))}</p>`}
    <div id="office-start">
        ${name === 'spreadsheets' ? `<button type="button" id="office-create-book" data-name="${html(nls.localize('qaap/office/untitled', 'Untitled'))}">${html(nls.localize('qaap/office/newDocument', 'New document'))}</button>` : ''}
        <button id="office-pick" type="button">${folder}${html(label.openFile)}</button>
    </div>
    ${name === 'spreadsheets' ? `<select id="office-books" hidden aria-label="${html(nls.localize('qaap/office/projectBooks', 'Project workbooks'))}">
        <option value="">${html(nls.localize('qaap/office/openBook', 'Open from project…'))}</option>
    </select>` : ''}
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
