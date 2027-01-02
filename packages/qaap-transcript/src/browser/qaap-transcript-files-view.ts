// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { createLucideFoldersIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';
import { QAAP_COMPOSER_ATTACHMENTS_DIR } from '@theia/qaap-shared-core/lib/common/qaap-composer-attachment-store';
import { Disposable, DisposableCollection } from '@theia/core/lib/common/disposable';
import URI from '@theia/core/lib/common/uri';
import {
    createTranscriptCodeView,
    resolveTranscriptCodeLanguage,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-code-view';
import {
    type TranscriptPreviewMonacoEditor,
    type TranscriptPreviewMonacoEditorOptions,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-monaco-editor';
import { installMobilePanelResizeDrag } from '@theia/qaap-mobile-shell/lib/browser/mobile-panel-resize-drag';
import { getFileIconClass } from '@theia/qaap-shared-core/lib/common/qaap-file-icon-utils';
import { QAAP_SCM_CHANGES_SVG_MARKUP } from '@theia/qaap-shared-core/lib/common/qaap-scm-changes-icon';

export interface TranscriptFileTreeEntry {
    readonly name: string;
    readonly resourcePath: string;
    readonly relativePath: string;
    readonly isDirectory: boolean;
    readonly isSymbolicLink?: boolean;
}

/** Git / SCM decoration for a tree row — same source as the IDE Explorer. */
export interface TranscriptFileDecoration {
    readonly color?: string;
    readonly letter?: string;
    readonly tooltip?: string;
}

export interface TranscriptFilesViewServices {
    resolveRootUri(cwd: string): string | undefined;
    listDirectory(resourcePath: string): Promise<readonly TranscriptFileTreeEntry[]>;
    relativePathForResource(resourcePath: string, rootUri: string): string;
    readFile(resourcePath: string): Promise<string>;
    /** Raw bytes of a file (image previews). Without it images keep the "not available" note. */
    readFileBytes?(resourcePath: string): Promise<Uint8Array>;
    resolveFileIcon?(resourcePath: string, isDirectory: boolean): string;
    /** SCM / git decoration for `resourcePath` (Explorer parity). */
    getFileDecoration?(resourcePath: string, isDirectory: boolean): TranscriptFileDecoration | undefined;
    renderMarkdownPreview?(resourcePath: string, markdown: string): HTMLElement;
    createNewFile?(parentResourcePath?: string): void | Promise<void>;
    createNewFolder?(parentResourcePath?: string): void | Promise<void>;
    openInEditor?(relativePath: string): void | Promise<void>;
    writeFile?(resourcePath: string, content: string): Promise<void>;
    createMonacoPreviewEditor?(
        host: HTMLElement,
        resourcePath: string,
        options?: TranscriptPreviewMonacoEditorOptions,
    ): Promise<TranscriptPreviewMonacoEditor | undefined>;
    /** Reports changed resources; no argument means events may have been lost and anything may have changed. */
    watchFileTreeChanges?(onChange: (changes?: readonly TranscriptFileChange[]) => void): Disposable;
    /** Re-render tree when Explorer-style decorations change. */
    watchFileDecorations?(onChange: () => void): Disposable;
    localize(key: string, defaultValue: string, ...args: string[]): string;
    /** Whether the SCM changes (diff) view is available for this workspace. */
    canShowChanges?: boolean;
    /** Mounts the diff/changes review widget into the provided host element. */
    mountChangesView?(host: HTMLElement): Promise<void>;
    /** Detaches the diff/changes review widget (called when switching back to files). */
    unmountChangesView?(): void;
}

const FILES_TREE_MIN_PX = 120;
const FILES_TREE_MAX_RATIO = 0.78;
const TRANSCRIPT_FILES_TREE_POSITION_STORAGE_KEY = 'qaap.transcriptFiles.treePosition';
const TRANSCRIPT_FILES_TREE_POSITION_NARROW_STORAGE_KEY = `${TRANSCRIPT_FILES_TREE_POSITION_STORAGE_KEY}.narrow`;
const TRANSCRIPT_FILES_TREE_POSITION_WIDE_STORAGE_KEY = `${TRANSCRIPT_FILES_TREE_POSITION_STORAGE_KEY}.wide`;
const TRANSCRIPT_FILES_TREE_VISIBLE_STORAGE_KEY = 'qaap.transcriptFiles.treeVisible';
const TRANSCRIPT_FILES_VIEW_MODE_STORAGE_KEY = 'qaap.transcriptFiles.viewMode';
const TRANSCRIPT_FILES_PENDING_VIEW_MODE_KEY = 'qaap.transcriptFiles.pendingViewMode';

export type TranscriptFilesTreePosition = 'side' | 'bottom';

export function defaultTranscriptFilesTreePosition(viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024): TranscriptFilesTreePosition {
    return viewportWidth <= 767 ? 'bottom' : 'side';
}

function transcriptFilesTreePositionStorageKey(viewportWidth: number): string {
    return viewportWidth <= 767
        ? TRANSCRIPT_FILES_TREE_POSITION_NARROW_STORAGE_KEY
        : TRANSCRIPT_FILES_TREE_POSITION_WIDE_STORAGE_KEY;
}

export function readStoredTranscriptFilesTreePosition(
    viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024,
): TranscriptFilesTreePosition | undefined {
    try {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const scopedKey = transcriptFilesTreePositionStorageKey(viewportWidth);
        // The unscoped key predates responsive layouts. Reuse it only for wide
        // viewports; otherwise an old desktop `side` preference breaks the
        // mobile default and brings back the compressed preview regression.
        const value = window.localStorage.getItem(scopedKey)
            ?? (viewportWidth > 767
                ? window.localStorage.getItem(TRANSCRIPT_FILES_TREE_POSITION_STORAGE_KEY)
                : undefined);
        if (value === 'side' || value === 'bottom') {
            return value;
        }
    } catch {
        /* session-only */
    }
    return undefined;
}

export function writeStoredTranscriptFilesTreePosition(
    position: TranscriptFilesTreePosition,
    viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024,
): void {
    try {
        if (typeof window !== 'undefined') {
            window.localStorage.setItem(transcriptFilesTreePositionStorageKey(viewportWidth), position);
        }
    } catch {
        /* session-only */
    }
}

export function resolveTranscriptFilesTreePosition(viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024): TranscriptFilesTreePosition {
    return readStoredTranscriptFilesTreePosition(viewportWidth) ?? defaultTranscriptFilesTreePosition(viewportWidth);
}

/**
 * Clamps the dragged tree-pane size to the same bounds used by the resize
 * handle: never smaller than `minPx`, never larger than `maxRatio` of the
 * layout's own size (height when stacked, width when side-by-side).
 */
export function clampTranscriptFilesTreeSize(
    startSize: number,
    delta: number,
    layoutSize: number,
    minPx = FILES_TREE_MIN_PX,
    maxRatio = FILES_TREE_MAX_RATIO,
): number {
    const maxSize = Math.max(minPx, layoutSize * maxRatio);
    return Math.min(maxSize, Math.max(minPx, startSize - delta));
}

/** Platform path of a `file:` resource (what "Copy path" puts on the clipboard). */
export function transcriptFileAbsolutePath(resourcePath: string): string {
    try {
        return new URI(resourcePath).path.fsPath();
    } catch {
        return resourcePath;
    }
}

/** Last path segment of the files root (the project folder), for the header breadcrumb. */
export function transcriptFilesRootName(rootUri: string): string {
    try {
        return new URI(rootUri).path.base;
    } catch {
        return '';
    }
}

export function isTranscriptFilesTreeStacked(position: TranscriptFilesTreePosition): boolean {
    return position === 'bottom';
}

export function readStoredTranscriptFilesTreeVisible(): boolean | undefined {
    try {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const value = window.localStorage.getItem(TRANSCRIPT_FILES_TREE_VISIBLE_STORAGE_KEY);
        if (value === '1') {
            return true;
        }
        if (value === '0') {
            return false;
        }
    } catch {
        /* session-only */
    }
    return undefined;
}

export function writeStoredTranscriptFilesTreeVisible(visible: boolean): void {
    try {
        if (typeof window !== 'undefined') {
            window.localStorage.setItem(TRANSCRIPT_FILES_TREE_VISIBLE_STORAGE_KEY, visible ? '1' : '0');
        }
    } catch {
        /* session-only */
    }
}

export function resolveTranscriptFilesTreeVisible(): boolean {
    return readStoredTranscriptFilesTreeVisible() ?? true;
}

/** Reads the persisted view mode (files vs changes) from sessionStorage. */
export function readStoredTranscriptFilesViewMode(): TranscriptFilesViewMode | undefined {
    try {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const value = window.sessionStorage.getItem(TRANSCRIPT_FILES_VIEW_MODE_STORAGE_KEY);
        if (value === 'files' || value === 'changes') {
            return value;
        }
    } catch {
        /* session-only */
    }
    return undefined;
}

/** Persists the view mode to sessionStorage (same-tab only, per work-hub-reload rule). */
export function writeStoredTranscriptFilesViewMode(mode: TranscriptFilesViewMode): void {
    try {
        if (typeof window !== 'undefined') {
            window.sessionStorage.setItem(TRANSCRIPT_FILES_VIEW_MODE_STORAGE_KEY, mode);
        }
    } catch {
        /* session-only */
    }
}

/**
 * One-shot flag set when the 'review' (Changes) tab is redirected to the
 * unified 'files' tab. Consumed by the file view on mount/re-attach to
 * activate changes mode without persisting it.
 */
export function readPendingTranscriptFilesViewMode(): TranscriptFilesViewMode | undefined {
    try {
        if (typeof window === 'undefined') {
            return undefined;
        }
        const value = window.sessionStorage.getItem(TRANSCRIPT_FILES_PENDING_VIEW_MODE_KEY);
        if (value === 'files' || value === 'changes') {
            return value;
        }
    } catch {
        /* session-only */
    }
    return undefined;
}

export function writePendingTranscriptFilesViewMode(mode: TranscriptFilesViewMode): void {
    try {
        if (typeof window !== 'undefined') {
            window.sessionStorage.setItem(TRANSCRIPT_FILES_PENDING_VIEW_MODE_KEY, mode);
        }
    } catch {
        /* session-only */
    }
}

export function clearPendingTranscriptFilesViewMode(): void {
    try {
        if (typeof window !== 'undefined') {
            window.sessionStorage.removeItem(TRANSCRIPT_FILES_PENDING_VIEW_MODE_KEY);
        }
    } catch {
        /* session-only */
    }
}

export function resolveTranscriptFilesViewMode(): TranscriptFilesViewMode {
    return readPendingTranscriptFilesViewMode() ?? readStoredTranscriptFilesViewMode() ?? 'files';
}

export const TRANSCRIPT_FILES_SKIP_DIRS = new Set([
    '.git',
    // Composer attachments (git-ignored, not part of the project).
    QAAP_COMPOSER_ATTACHMENTS_DIR,
    '.hg',
    '.svn',
    'node_modules',
    '.theia',
    'dist',
    'out',
    'lib',
    '.next',
    '.turbo',
    'coverage',
]);

/** Rows a filter renders: one typed character can match the whole project. */
export const TRANSCRIPT_FILES_FILTER_MAX_ROWS = 200;

/** Binary formats the Files view never tries to read as text. */
const TRANSCRIPT_BINARY_EXTENSIONS = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'icns', 'tif', 'tiff', 'heic', 'psd',
    'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'mp4', 'mov', 'webm', 'mkv', 'avi',
    'woff', 'woff2', 'ttf', 'otf', 'eot',
    'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'jar', 'war',
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'key', 'numbers', 'pages',
    'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a', 'class', 'wasm', 'node', 'pyc',
    'sqlite', 'sqlite3', 'db', 'dmg', 'iso', 'apk', 'ipa',
]);

/** A preview read that never answers (dropped connection) turns into an error with Retry instead of endless Loading. */
const FILES_PREVIEW_READ_TIMEOUT_MS = 20_000;
/** Above this size the first paint is plain text (Monaco adds colours a moment later). */
const FILES_PREVIEW_HIGHLIGHT_MAX_CHARS = 40_000;
/** Recently opened files re-open instantly (then refresh in the background). */
const FILES_PREVIEW_TEXT_CACHE_SIZE = 40;

export function shouldSkipTranscriptFilesDirectory(name: string): boolean {
    return TRANSCRIPT_FILES_SKIP_DIRS.has(name);
}

export function filterTranscriptFileTreeEntries(
    entries: readonly TranscriptFileTreeEntry[],
    query: string,
): readonly TranscriptFileTreeEntry[] {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return entries;
    }
    return entries.filter(entry => entry.name.toLowerCase().includes(needle)
        || entry.relativePath.toLowerCase().includes(needle));
}

/**
 * @deprecated Use {@link getFileIconClass} from `qaap-file-icon-utils` instead.
 * Re-exported for backward compatibility with existing import sites.
 */
export function transcriptFileIconClass(path: string): string {
    return getFileIconClass(path);
}

/**
 * Whether the Files view tries a text preview. Every file is text unless its extension is a known binary format:
 * extensionless files (`Dockerfile`, `LICENSE`), dotfiles (`.gitignore`) and any text type (`.webmanifest`, `.vue`,
 * `.sql`…) preview. A file that still turns out binary is caught by {@link looksLikeTranscriptBinaryText} once read.
 */
export function isTranscriptPreviewableTextFile(path: string): boolean {
    const base = path.slice(path.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    if (dot <= 0) {
        return true;
    }
    return !TRANSCRIPT_BINARY_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

const TRANSCRIPT_IMAGE_MIME_TYPES: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
};
/** Largest image the Files view decodes inline. */
const FILES_PREVIEW_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

/** MIME type of an image the Files view can show inline, or `undefined`. (SVG previews as text.) */
export function transcriptImageMimeType(path: string): string | undefined {
    const base = path.slice(path.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? TRANSCRIPT_IMAGE_MIME_TYPES[base.slice(dot + 1).toLowerCase()] : undefined;
}

/** `512 B`, `14.2 KB`, `3.1 MB`. */
export function formatTranscriptFileSize(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** NUL bytes near the start: binary content that slipped past the extension check. */
export function looksLikeTranscriptBinaryText(text: string): boolean {
    return text.slice(0, 8000).includes('\u0000');
}

export const TRANSCRIPT_README_CANDIDATE_NAMES = [
    'README.md',
    'readme.md',
    'Readme.md',
    'README.MD',
    'README',
    'readme.markdown',
    'README.markdown',
] as const;

/** Picks a README from workspace-root entries (same precedence as MobileProjectsReadmeContribution). */
export function findTranscriptReadmeEntry(
    entries: readonly TranscriptFileTreeEntry[],
): TranscriptFileTreeEntry | undefined {
    for (const name of TRANSCRIPT_README_CANDIDATE_NAMES) {
        const match = entries.find(entry => !entry.isDirectory && entry.name === name);
        if (match) {
            return match;
        }
    }
    const files = entries.filter(entry => !entry.isDirectory);
    return files.find(entry => entry.name.toLowerCase() === 'readme.md')
        ?? files.find(entry => entry.name.toLowerCase().startsWith('readme'));
}

import type { TranscriptFilesMount, TranscriptFilesViewMode } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-surface-types';
import { TranscriptFilesTreeRefresh, type TranscriptFileChange } from './qaap-transcript-files-tree-refresh';

export type { TranscriptFileChange } from './qaap-transcript-files-tree-refresh';

export type { TranscriptFilesMount, TranscriptFilesViewMode } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-surface-types';

export function mountTranscriptFilesView(
    host: HTMLElement,
    cwd: string,
    services: TranscriptFilesViewServices,
): TranscriptFilesMount {
    const disposables = new DisposableCollection();
    host.replaceChildren();

    const rootUri = services.resolveRootUri(cwd);
    const root = document.createElement('div');
    root.className = 'theia-mobile-transcript-files';
    host.append(root);
    if (!rootUri) {
        const note = document.createElement('div');
        note.className = 'theia-mobile-transcript-files-note';
        note.textContent = services.localize(
            'qaap/mobileProjects/filesUnavailable',
            'Open or clone this project to browse its files.',
        );
        root.append(note);
        return { root, dispose: disposables };
    }

    const state = {
        rootUri,
        expanded: new Set<string>([rootUri]),
        selected: undefined as TranscriptFileTreeEntry | undefined,
        filter: '',
        /** Tree shows only files git reports as changed (and the folders that hold them). */
        changedOnly: false,
        childrenByPath: new Map<string, readonly TranscriptFileTreeEntry[]>(),
        loadingPaths: new Set<string>(),
        failedPaths: new Set<string>(),
        previewRequestId: 0,
        treePosition: resolveTranscriptFilesTreePosition(),
        treeVisible: resolveTranscriptFilesTreeVisible(),
        treePaneWidthPx: undefined as number | undefined,
        treePaneHeightPx: undefined as number | undefined,
        previewEditable: false,
        previewText: undefined as string | undefined,
        previewDirty: false,
        previewSaveTimer: undefined as number | undefined,
        previewMonacoEditor: undefined as TranscriptPreviewMonacoEditor | undefined,
        previewEditorRequestId: 0,
        viewMode: resolveTranscriptFilesViewMode(),
        changesMounted: false,
    };

    const layout = document.createElement('div');
    layout.className = 'theia-mobile-transcript-files-layout';

    const previewPane = document.createElement('div');
    previewPane.className = 'theia-mobile-transcript-files-preview';
    const previewHeader = document.createElement('div');
    previewHeader.className = 'theia-mobile-transcript-files-preview-header';

    // View-mode switch (Files ↔ Changes) — only rendered when the changes
    // view is available for this workspace.
    const canShowChanges = services.canShowChanges !== false && Boolean(services.mountChangesView);
    const viewModeSwitch = document.createElement('div');
    viewModeSwitch.className = 'theia-mobile-transcript-files-view-mode-switch';
    viewModeSwitch.setAttribute('role', 'tablist');
    viewModeSwitch.hidden = !canShowChanges;
    const filesModeBtn = document.createElement('button');
    filesModeBtn.type = 'button';
    filesModeBtn.className = 'theia-mobile-transcript-files-view-mode-btn';
    filesModeBtn.dataset.viewMode = 'files';
    filesModeBtn.setAttribute('role', 'tab');
    const filesModeIcon = document.createElement('span');
    filesModeIcon.className = 'theia-mobile-transcript-files-view-mode-btn-icon codicon codicon-folder-opened';
    filesModeIcon.setAttribute('aria-hidden', 'true');
    const filesModeLabel = document.createElement('span');
    filesModeLabel.className = 'theia-mobile-transcript-files-view-mode-btn-label';
    filesModeLabel.textContent = services.localize('qaap/mobileProjects/tabFiles', 'Files');
    filesModeBtn.append(filesModeIcon, filesModeLabel);
    filesModeBtn.title = filesModeLabel.textContent;
    filesModeBtn.setAttribute('aria-label', filesModeLabel.textContent ?? '');
    filesModeBtn.setAttribute('aria-selected', state.viewMode === 'files' ? 'true' : 'false');
    const changesModeBtn = document.createElement('button');
    changesModeBtn.type = 'button';
    changesModeBtn.className = 'theia-mobile-transcript-files-view-mode-btn';
    changesModeBtn.dataset.viewMode = 'changes';
    changesModeBtn.setAttribute('role', 'tab');
    const changesModeIcon = document.createElement('span');
    changesModeIcon.className = 'theia-mobile-transcript-files-view-mode-btn-icon qaap-icon-scm-changes';
    changesModeIcon.setAttribute('aria-hidden', 'true');
    changesModeIcon.innerHTML = QAAP_SCM_CHANGES_SVG_MARKUP;
    const changesModeLabel = document.createElement('span');
    changesModeLabel.className = 'theia-mobile-transcript-files-view-mode-btn-label';
    changesModeLabel.textContent = services.localize('qaap/mobileProjects/tabChanges', 'Changes');
    changesModeBtn.append(changesModeIcon, changesModeLabel);
    changesModeBtn.title = changesModeLabel.textContent;
    changesModeBtn.setAttribute('aria-label', changesModeLabel.textContent ?? '');
    changesModeBtn.setAttribute('aria-selected', state.viewMode === 'changes' ? 'true' : 'false');
    viewModeSwitch.append(filesModeBtn, changesModeBtn);

    const changesHeader = document.createElement('div');
    changesHeader.className = 'theia-mobile-transcript-files-changes-header';
    changesHeader.setAttribute('aria-label', changesModeLabel.textContent ?? '');
    const changesHeaderIcon = document.createElement('span');
    changesHeaderIcon.className = 'theia-mobile-transcript-files-changes-header-icon qaap-icon-scm-changes';
    changesHeaderIcon.setAttribute('aria-hidden', 'true');
    changesHeaderIcon.innerHTML = QAAP_SCM_CHANGES_SVG_MARKUP;
    const changesHeaderLabel = document.createElement('span');
    changesHeaderLabel.className = 'theia-mobile-transcript-files-changes-header-label';
    changesHeaderLabel.textContent = changesModeLabel.textContent;
    changesHeader.append(changesHeaderIcon, changesHeaderLabel);

    const previewActions = document.createElement('div');
    previewActions.className = 'theia-mobile-transcript-files-preview-actions';

    // File breadcrumb — icon + name of the currently open file, shown to the
    // left of the preview actions in the preview header.
    const fileBreadcrumb = document.createElement('div');
    fileBreadcrumb.className = 'theia-mobile-transcript-files-file-breadcrumb';
    fileBreadcrumb.setAttribute('aria-live', 'polite');
    const fileBreadcrumbIcon = document.createElement('span');
    fileBreadcrumbIcon.className = 'theia-mobile-transcript-files-file-breadcrumb-icon codicon codicon-file';
    fileBreadcrumbIcon.setAttribute('aria-hidden', 'true');
    const fileBreadcrumbLabel = document.createElement('span');
    fileBreadcrumbLabel.className = 'theia-mobile-transcript-files-file-breadcrumb-label';
    fileBreadcrumbLabel.textContent = '';
    // `project › folder › ` before the file: the open file's full location, like an editor breadcrumb.
    const fileBreadcrumbPath = document.createElement('span');
    fileBreadcrumbPath.className = 'theia-mobile-transcript-files-file-breadcrumb-path';
    fileBreadcrumb.append(fileBreadcrumbPath, fileBreadcrumbIcon, fileBreadcrumbLabel);

    const editToggleBtn = document.createElement('button');
    editToggleBtn.type = 'button';
    editToggleBtn.className = 'theia-mobile-transcript-files-action theia-mobile-transcript-files-edit-toggle codicon codicon-lock';
    editToggleBtn.title = services.localize('qaap/mobileProjects/transcriptEditFile', 'Edit file');
    editToggleBtn.setAttribute('aria-label', editToggleBtn.title);
    editToggleBtn.setAttribute('aria-pressed', 'false');
    editToggleBtn.disabled = true;
    const treeToggleBtn = document.createElement('button');
    treeToggleBtn.type = 'button';
    treeToggleBtn.className = 'theia-mobile-transcript-files-action theia-mobile-transcript-files-tree-toggle';
    treeToggleBtn.append(createLucideFoldersIcon());
    treeToggleBtn.title = services.localize('qaap/mobileProjects/filesTreeShow', 'Show file tree');
    treeToggleBtn.setAttribute('aria-label', treeToggleBtn.title);
    treeToggleBtn.setAttribute('aria-pressed', 'true');
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'theia-mobile-transcript-files-action theia-mobile-transcript-files-more codicon codicon-kebab-vertical';
    moreBtn.title = services.localize('qaap/mobileProjects/transcriptFilesMore', 'More actions');
    moreBtn.setAttribute('aria-label', moreBtn.title);
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.setAttribute('aria-expanded', 'false');
    // The tree toggle leads the header, left of the file name; lock + ⋮ stay on the right
    // (⋮ starts here and may relocate to the Work Hub header).
    const findBtn = document.createElement('button');
    findBtn.type = 'button';
    findBtn.className = 'theia-mobile-transcript-files-action theia-mobile-transcript-files-find codicon codicon-search';
    findBtn.title = services.localize('qaap/mobileProjects/filesFindInFile', 'Find in file');
    findBtn.setAttribute('aria-label', findBtn.title);
    findBtn.disabled = true;
    previewActions.append(findBtn, editToggleBtn, moreBtn);
    if (canShowChanges) {
        previewHeader.append(viewModeSwitch, treeToggleBtn, fileBreadcrumb, previewActions);
    } else {
        previewHeader.append(treeToggleBtn, fileBreadcrumb, previewActions);
    }
    const previewBody = document.createElement('div');
    previewBody.className = 'theia-mobile-transcript-files-preview-body';
    // In-file search bar (opened by the header's Find button or Cmd/Ctrl+F in the preview).
    const findBar = document.createElement('div');
    findBar.className = 'theia-mobile-transcript-files-findbar';
    findBar.hidden = true;
    findBar.setAttribute('role', 'search');
    const findInput = document.createElement('input');
    findInput.type = 'search';
    findInput.className = 'theia-mobile-transcript-files-findbar-input';
    findInput.placeholder = services.localize('qaap/mobileProjects/filesFindPlaceholder', 'Find in file');
    findInput.setAttribute('aria-label', findInput.placeholder);
    findInput.spellcheck = false;
    const findCount = document.createElement('span');
    findCount.className = 'theia-mobile-transcript-files-findbar-count';
    findCount.setAttribute('aria-live', 'polite');
    const createFindBarButton = (iconClass: string, label: string): HTMLButtonElement => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `theia-mobile-transcript-files-findbar-button codicon ${iconClass}`;
        button.title = label;
        button.setAttribute('aria-label', label);
        return button;
    };
    const findPrevBtn = createFindBarButton('codicon-arrow-up', services.localize('qaap/mobileProjects/filesFindPrevious', 'Previous match'));
    const findNextBtn = createFindBarButton('codicon-arrow-down', services.localize('qaap/mobileProjects/filesFindNext', 'Next match'));
    const findCloseBtn = createFindBarButton('codicon-close', services.localize('qaap/mobileProjects/filesFindClose', 'Close'));
    findBar.append(findInput, findCount, findPrevBtn, findNextBtn, findCloseBtn);
    previewPane.append(previewHeader, findBar, previewBody);

    let previewHeaderHost: HTMLElement | undefined;
    let changesHeaderActionHost: HTMLElement | undefined;
    const syncChangesHeaderActionHost = (): void => {
        if (!changesHeaderActionHost) {
            return;
        }
        changesHeaderActionHost.hidden = state.viewMode !== 'changes';
        changesHeaderActionHost.setAttribute('aria-hidden', String(state.viewMode !== 'changes'));
    };
    const syncAttachedPreviewHeader = (): void => {
        const host = previewHeaderHost;
        if (!host) {
            return;
        }
        const activeHeader = state.viewMode === 'changes' ? changesHeader : previewHeader;
        const inactiveHeader = state.viewMode === 'changes' ? previewHeader : changesHeader;
        if (inactiveHeader.parentElement === host) {
            inactiveHeader.remove();
        }
        if (activeHeader.parentElement !== host) {
            const switchHost = host.querySelector<HTMLElement>('.theia-mobile-projects-header-view-mode-switch');
            const close = host.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-close');
            host.insertBefore(activeHeader, switchHost ?? close ?? null);
        }
    };

    const treePane = document.createElement('div');
    treePane.className = 'theia-mobile-transcript-files-tree';
    const treeToolbar = document.createElement('div');
    treeToolbar.className = 'theia-mobile-transcript-files-tree-toolbar';
    // Search input with a leading magnifying-glass icon.
    const filterHost = document.createElement('div');
    filterHost.className = 'theia-mobile-transcript-files-filter-host';
    const filterIcon = document.createElement('span');
    filterIcon.className = 'theia-mobile-transcript-files-filter-icon codicon codicon-search';
    filterIcon.setAttribute('aria-hidden', 'true');
    const filterInput = document.createElement('input');
    filterInput.type = 'search';
    filterInput.className = 'theia-mobile-transcript-files-filter';
    filterInput.placeholder = services.localize('qaap/mobileProjects/filesFilter', 'Filter files…');
    filterInput.setAttribute('aria-label', filterInput.placeholder);
    filterHost.append(filterIcon, filterInput);
    const newFileBtn = document.createElement('button');
    newFileBtn.type = 'button';
    newFileBtn.className = 'theia-mobile-transcript-files-action theia-mobile-transcript-files-new-btn codicon codicon-add';
    newFileBtn.title = services.localize('qaap/mobileProjects/transcriptNew', 'New…');
    newFileBtn.setAttribute('aria-label', newFileBtn.title);
    newFileBtn.setAttribute('aria-haspopup', 'menu');
    newFileBtn.setAttribute('aria-expanded', 'false');
    // Without create handlers (mobile mode hides them) the "New…" control would be a dead button.
    if (services.createNewFile || services.createNewFolder) {
        treeToolbar.append(filterHost, newFileBtn);
    } else {
        treeToolbar.append(filterHost);
    }
    const treeScroll = document.createElement('div');
    treeScroll.className = 'theia-mobile-transcript-files-tree-scroll';

    // `project            [changed only] [refresh]` under the filter.
    const treeHeader = document.createElement('div');
    treeHeader.className = 'theia-mobile-transcript-files-tree-header';
    const treeHeaderName = document.createElement('span');
    treeHeaderName.className = 'theia-mobile-transcript-files-tree-header-name';
    treeHeaderName.textContent = transcriptFilesRootName(rootUri);
    treeHeaderName.title = treeHeaderName.textContent;
    const changedOnlyBtn = document.createElement('button');
    changedOnlyBtn.type = 'button';
    changedOnlyBtn.className = 'theia-mobile-transcript-files-tree-header-action theia-mobile-transcript-files-changed-only codicon codicon-git-commit';
    changedOnlyBtn.setAttribute('aria-pressed', 'false');
    // Without SCM decorations there is nothing to tell changed files apart: no toggle.
    changedOnlyBtn.hidden = !services.getFileDecoration;
    const refreshTreeBtn = document.createElement('button');
    refreshTreeBtn.type = 'button';
    refreshTreeBtn.className = 'theia-mobile-transcript-files-tree-header-action theia-mobile-transcript-files-tree-refresh codicon codicon-refresh';
    refreshTreeBtn.title = services.localize('qaap/mobileProjects/filesRefresh', 'Refresh');
    refreshTreeBtn.setAttribute('aria-label', refreshTreeBtn.title);
    treeHeader.append(treeHeaderName, changedOnlyBtn, refreshTreeBtn);
    treePane.append(treeToolbar, treeHeader, treeScroll);

    const splitHandle = document.createElement('div');
    splitHandle.className = 'theia-mobile-transcript-files-split-handle';
    splitHandle.setAttribute('role', 'separator');
    splitHandle.setAttribute('tabindex', '0');

    layout.append(previewPane, splitHandle, treePane);

    // Changes host — holds the diff review widget when view mode is 'changes'.
    const changesHost = document.createElement('div');
    changesHost.className = 'theia-mobile-transcript-files-changes-host';
    changesHost.hidden = state.viewMode !== 'changes';

    root.append(layout, changesHost);
    root.classList.toggle('theia-mod-files-view-changes', state.viewMode === 'changes');
    // The view-mode switch lives in the Work Hub header (relocated via
    // attachViewModeSwitchHost), so the entire file layout — including the
    // preview header with lock/tree-toggle buttons — can be hidden in
    // changes mode. The changes host fills the full space.
    layout.hidden = state.viewMode === 'changes';

    const moreMenu = document.createElement('div');
    moreMenu.className = 'theia-mobile-transcript-files-menu';
    moreMenu.setAttribute('role', 'menu');
    moreMenu.hidden = true;
    const editFileBtn = document.createElement('button');
    editFileBtn.type = 'button';
    editFileBtn.className = 'theia-mobile-transcript-files-menu-item';
    editFileBtn.setAttribute('role', 'menuitemcheckbox');
    editFileBtn.setAttribute('aria-checked', 'false');
    editFileBtn.disabled = true;
    editFileBtn.innerHTML = '<span class="codicon codicon-lock" aria-hidden="true"></span>'
        + `<span>${services.localize('qaap/mobileProjects/transcriptEditFile', 'Edit file')}</span>`;
    const previewActionsSep = document.createElement('div');
    previewActionsSep.className = 'theia-mobile-transcript-files-menu-separator';
    previewActionsSep.setAttribute('role', 'separator');
    const moreMenuLabel = document.createElement('div');
    moreMenuLabel.className = 'theia-mobile-transcript-files-menu-label';
    moreMenuLabel.textContent = services.localize(
        'qaap/mobileProjects/filesTreePositionLabel',
        'File tree position',
    );
    const treeSideBtn = document.createElement('button');
    treeSideBtn.type = 'button';
    treeSideBtn.className = 'theia-mobile-transcript-files-menu-item';
    treeSideBtn.setAttribute('role', 'menuitemradio');
    treeSideBtn.innerHTML = '<span class="codicon codicon-split-horizontal" aria-hidden="true"></span>'
        + `<span>${services.localize('qaap/mobileProjects/filesTreeBeside', 'Beside preview')}</span>`;
    const treeBottomBtn = document.createElement('button');
    treeBottomBtn.type = 'button';
    treeBottomBtn.className = 'theia-mobile-transcript-files-menu-item';
    treeBottomBtn.setAttribute('role', 'menuitemradio');
    treeBottomBtn.innerHTML = '<span class="codicon codicon-split-vertical" aria-hidden="true"></span>'
        + `<span>${services.localize('qaap/mobileProjects/filesTreeBelow', 'Below preview')}</span>`;
    moreMenu.append(editFileBtn, previewActionsSep, moreMenuLabel, treeSideBtn, treeBottomBtn);

    const newMenu = document.createElement('div');
    newMenu.className = 'theia-mobile-transcript-files-menu theia-mod-create';
    newMenu.setAttribute('role', 'menu');
    newMenu.hidden = true;
    const newFileItem = document.createElement('button');
    newFileItem.type = 'button';
    newFileItem.className = 'theia-mobile-transcript-files-menu-item';
    newFileItem.setAttribute('role', 'menuitem');
    newFileItem.innerHTML = '<span class="codicon codicon-new-file" aria-hidden="true"></span>'
        + `<span>${services.localize('qaap/mobileProjects/transcriptNewFile', 'New file…')}</span>`;
    const newFolderItem = document.createElement('button');
    newFolderItem.type = 'button';
    newFolderItem.className = 'theia-mobile-transcript-files-menu-item';
    newFolderItem.setAttribute('role', 'menuitem');
    newFolderItem.innerHTML = '<span class="codicon codicon-new-folder" aria-hidden="true"></span>'
        + `<span>${services.localize('qaap/mobileProjects/transcriptNewFolder', 'New folder…')}</span>`;
    newMenu.append(newFileItem, newFolderItem);

    const isTreeStacked = (): boolean => isTranscriptFilesTreeStacked(state.treePosition);

    const updateSplitHandleAria = (): void => {
        const stacked = isTreeStacked();
        splitHandle.setAttribute('aria-orientation', stacked ? 'horizontal' : 'vertical');
        splitHandle.setAttribute(
            'aria-label',
            services.localize(
                stacked
                    ? 'qaap/mobileProjects/filesResizePanelsVertical'
                    : 'qaap/mobileProjects/filesResizePanelsHorizontal',
                stacked ? 'Resize file list height' : 'Resize file list width',
            ),
        );
    };

    const applyTreePaneSize = (): void => {
        if (isTreeStacked()) {
            if (state.treePaneHeightPx !== undefined) {
                layout.style.setProperty('--qaap-files-tree-height', `${state.treePaneHeightPx}px`);
            } else {
                layout.style.removeProperty('--qaap-files-tree-height');
            }
            layout.style.removeProperty('--qaap-files-tree-width');
            return;
        }
        if (state.treePaneWidthPx !== undefined) {
            layout.style.setProperty('--qaap-files-tree-width', `${state.treePaneWidthPx}px`);
        } else {
            layout.style.removeProperty('--qaap-files-tree-width');
        }
        layout.style.removeProperty('--qaap-files-tree-height');
    };

    const syncPreviewEditUi = (): void => {
        const canEdit = Boolean(
            state.selected
            && !state.selected.isDirectory
            && isTranscriptPreviewableTextFile(state.selected.relativePath)
            && services.writeFile
            && services.createMonacoPreviewEditor,
        );
        const active = state.previewEditable;
        editFileBtn.disabled = !canEdit;
        editToggleBtn.disabled = !canEdit;
        editFileBtn.classList.toggle('theia-mod-checked', active);
        editFileBtn.setAttribute('aria-checked', String(active));
        editFileBtn.innerHTML = '<span class="codicon codicon-lock" aria-hidden="true"></span>'
            + `<span>${services.localize('qaap/mobileProjects/transcriptEditFile', 'Edit file')}</span>`;
        editToggleBtn.classList.toggle('theia-mod-active', active);
        editToggleBtn.classList.toggle('codicon-lock', !active);
        editToggleBtn.classList.toggle('codicon-unlock', active);
        editToggleBtn.setAttribute('aria-pressed', String(active));
        editToggleBtn.title = active
            ? services.localize('qaap/mobileProjects/transcriptEditingFile', 'Editing file')
            : services.localize('qaap/mobileProjects/transcriptEditFile', 'Edit file');
        editToggleBtn.setAttribute('aria-label', editToggleBtn.title);
        syncFileBreadcrumb();
    };

    const syncFileBreadcrumb = (): void => {
        const entry = state.selected;
        if (!entry) {
            fileBreadcrumbIcon.className = 'theia-mobile-transcript-files-file-breadcrumb-icon codicon codicon-file';
            fileBreadcrumbLabel.textContent = '';
            fileBreadcrumb.hidden = true;
            return;
        }
        fileBreadcrumb.hidden = false;
        const iconClass = entry.isDirectory
            ? 'codicon codicon-folder'
            : `codicon ${transcriptFileIconClass(entry.name)}`;
        fileBreadcrumbIcon.className = `theia-mobile-transcript-files-file-breadcrumb-icon ${iconClass}`;
        fileBreadcrumbLabel.textContent = entry.name;
        fileBreadcrumb.title = entry.relativePath;
        const segments = [
            transcriptFilesRootName(state.rootUri),
            ...entry.relativePath.split('/').filter(Boolean).slice(0, -1),
        ].filter(Boolean);
        fileBreadcrumbPath.replaceChildren(...segments.flatMap(segment => {
            const name = document.createElement('span');
            name.className = 'theia-mobile-transcript-files-file-breadcrumb-segment';
            name.textContent = segment;
            const separator = document.createElement('span');
            separator.className = 'theia-mobile-transcript-files-file-breadcrumb-separator codicon codicon-chevron-right';
            separator.setAttribute('aria-hidden', 'true');
            return [name, separator];
        }));
    };

    const syncTreeLayout = (): void => {
        layout.classList.toggle('theia-mod-tree-side', state.treePosition === 'side');
        layout.classList.toggle('theia-mod-tree-bottom', state.treePosition === 'bottom');
        layout.classList.toggle('theia-mod-tree-hidden', !state.treeVisible);
        treeSideBtn.classList.toggle('theia-mod-checked', state.treePosition === 'side');
        treeBottomBtn.classList.toggle('theia-mod-checked', state.treePosition === 'bottom');
        treeSideBtn.setAttribute('aria-checked', String(state.treePosition === 'side'));
        treeBottomBtn.setAttribute('aria-checked', String(state.treePosition === 'bottom'));
        treeToggleBtn.classList.toggle('theia-mod-active', state.treeVisible);
        treeToggleBtn.setAttribute('aria-pressed', String(state.treeVisible));
        treeToggleBtn.title = state.treeVisible
            ? services.localize('qaap/mobileProjects/filesTreeHide', 'Hide file tree')
            : services.localize('qaap/mobileProjects/filesTreeShow', 'Show file tree');
        treeToggleBtn.setAttribute('aria-label', treeToggleBtn.title);
        splitHandle.hidden = !state.treeVisible;
        syncPreviewEditUi();
        updateSplitHandleAria();
        applyTreePaneSize();
    };

    const relayoutVisibleFilesTree = (): void => {
        // Measuring the tree while it was `display: none` (hidden toggle or Changes)
        // can leave a 0px pane token. Drop invalid sizes so the CSS fallback
        // (`minmax(180px, 36vh)`) can take over.
        if (state.treePaneHeightPx !== undefined && state.treePaneHeightPx < FILES_TREE_MIN_PX) {
            state.treePaneHeightPx = undefined;
        }
        if (state.treePaneWidthPx !== undefined && state.treePaneWidthPx < FILES_TREE_MIN_PX) {
            state.treePaneWidthPx = undefined;
        }
        syncTreeLayout();
        // Force a reflow now that the grid is visible again — otherwise the
        // stacked tree track stays collapsed and the preview empty-state fills
        // the whole Files surface.
        void layout.offsetHeight;
        const relayoutFiles = (): void => {
            applyTreePaneSize();
            state.previewMonacoEditor?.layout();
            try {
                window.dispatchEvent(new Event('resize'));
            } catch {
                /* JSDOM rejects some Event instances on window. */
            }
        };
        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(relayoutFiles);
        } else {
            applyTreePaneSize();
            state.previewMonacoEditor?.layout();
        }
    };

    const setTreePosition = (position: TranscriptFilesTreePosition): void => {
        if (state.treePosition === position) {
            return;
        }
        state.treePosition = position;
        writeStoredTranscriptFilesTreePosition(position);
        syncTreeLayout();
    };

    const setTreeVisible = (visible: boolean): void => {
        if (state.treeVisible === visible) {
            return;
        }
        state.treeVisible = visible;
        writeStoredTranscriptFilesTreeVisible(visible);
        if (visible) {
            relayoutVisibleFilesTree();
            return;
        }
        syncTreeLayout();
    };

    syncTreeLayout();

    let moreMenuOpen = false;
    let newMenuOpen = false;
    let moreMenuOutsideListener: ((event: Event) => void) | undefined;
    let moreMenuKeyListener: ((event: KeyboardEvent) => void) | undefined;
    let newMenuOutsideListener: ((event: Event) => void) | undefined;
    let newMenuKeyListener: ((event: KeyboardEvent) => void) | undefined;

    // Portal from `root` (live DOM under the transcript sheet), not `host`: cached mounts
    // are created on a detached stash, so `host.closest(...)` would miss the transcript root.
    const resolveMenuPortal = (): HTMLElement =>
        root.closest('.theia-mobile-agent-transcript-root') as HTMLElement ?? document.body;

    const scheduleMenuPosition = (position: () => void): void => {
        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(position);
            return;
        }
        position();
    };

    const positionAnchorMenu = (anchor: HTMLElement, menu: HTMLElement, minWidth = 220): void => {
        const margin = 8;
        const anchorRect = anchor.getBoundingClientRect();
        const menuWidth = Math.max(menu.offsetWidth, minWidth);
        let top = anchorRect.bottom + 4;
        let left = anchorRect.right - menuWidth;
        left = Math.max(margin, Math.min(left, window.innerWidth - menuWidth - margin));
        const maxTop = window.innerHeight - menu.offsetHeight - margin;
        if (top > maxTop) {
            top = Math.max(margin, anchorRect.top - menu.offsetHeight - 4);
        }
        menu.style.top = `${top}px`;
        menu.style.left = `${left}px`;
    };

    const detachMoreMenuListeners = (): void => {
        if (moreMenuOutsideListener) {
            document.removeEventListener('pointerdown', moreMenuOutsideListener, true);
            moreMenuOutsideListener = undefined;
        }
        if (moreMenuKeyListener) {
            document.removeEventListener('keydown', moreMenuKeyListener);
            moreMenuKeyListener = undefined;
        }
    };

    const closeMoreMenu = (): void => {
        if (!moreMenuOpen) {
            return;
        }
        moreMenuOpen = false;
        moreMenu.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
        moreMenu.remove();
        detachMoreMenuListeners();
    };

    const detachNewMenuListeners = (): void => {
        if (newMenuOutsideListener) {
            document.removeEventListener('pointerdown', newMenuOutsideListener, true);
            newMenuOutsideListener = undefined;
        }
        if (newMenuKeyListener) {
            document.removeEventListener('keydown', newMenuKeyListener);
            newMenuKeyListener = undefined;
        }
    };

    const closeNewMenu = (): void => {
        if (!newMenuOpen) {
            return;
        }
        newMenuOpen = false;
        newMenu.hidden = true;
        newFileBtn.setAttribute('aria-expanded', 'false');
        newMenu.remove();
        detachNewMenuListeners();
    };

    // Right-click (or long-press on touch) the header breadcrumb: copy the open file's path.
    const pathMenu = document.createElement('div');
    pathMenu.className = 'theia-mobile-transcript-files-menu theia-mobile-transcript-files-path-menu';
    pathMenu.setAttribute('role', 'menu');
    pathMenu.hidden = true;
    const createPathMenuItem = (iconClass: string, label: string, resolveText: () => string | undefined): HTMLButtonElement => {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'theia-mobile-transcript-files-menu-item';
        item.setAttribute('role', 'menuitem');
        const icon = document.createElement('span');
        icon.className = `codicon ${iconClass}`;
        icon.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.textContent = label;
        item.append(icon, text);
        item.addEventListener('click', () => {
            const value = resolveText();
            closePathMenu();
            if (value) {
                void copyTranscriptFilePath(value);
            }
        });
        return item;
    };
    pathMenu.append(
        createPathMenuItem(
            'codicon-copy',
            services.localize('qaap/mobileProjects/filesCopyPath', 'Copy path'),
            () => state.selected && transcriptFileAbsolutePath(state.selected.resourcePath),
        ),
        createPathMenuItem(
            'codicon-file-symlink-file',
            services.localize('qaap/mobileProjects/filesCopyRelativePath', 'Copy relative path'),
            () => state.selected?.relativePath,
        ),
    );
    const copyTranscriptFilePath = async (value: string): Promise<void> => {
        try {
            await navigator.clipboard.writeText(value);
            MobileSnackbar.show(services.localize('qaap/mobileProjects/filesPathCopied', 'Path copied'), { kind: 'success', duration: 1400 });
        } catch {
            MobileSnackbar.show(services.localize('qaap/mobileProjects/filesPathCopyFailed', 'Could not copy the path'), { kind: 'warning', duration: 2000 });
        }
    };
    let pathMenuOpen = false;
    const onPathMenuOutside = (event: Event): void => {
        if (event.target instanceof Node && pathMenu.contains(event.target)) {
            return;
        }
        closePathMenu();
    };
    const onPathMenuKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            closePathMenu();
        }
    };
    const closePathMenu = (): void => {
        if (!pathMenuOpen) {
            return;
        }
        pathMenuOpen = false;
        pathMenu.hidden = true;
        pathMenu.remove();
        document.removeEventListener('pointerdown', onPathMenuOutside, true);
        document.removeEventListener('keydown', onPathMenuKeyDown);
    };
    const openPathMenu = (clientX: number, clientY: number): void => {
        if (!state.selected) {
            return;
        }
        closeMoreMenu();
        closeNewMenu();
        resolveMenuPortal().appendChild(pathMenu);
        pathMenu.hidden = false;
        scheduleMenuPosition(() => {
            const margin = 8;
            const width = Math.max(pathMenu.offsetWidth, 200);
            const left = Math.max(margin, Math.min(clientX, window.innerWidth - width - margin));
            let top = clientY + 4;
            if (top > window.innerHeight - pathMenu.offsetHeight - margin) {
                top = Math.max(margin, clientY - pathMenu.offsetHeight - 4);
            }
            pathMenu.style.left = `${left}px`;
            pathMenu.style.top = `${top}px`;
        });
        if (!pathMenuOpen) {
            pathMenuOpen = true;
            document.addEventListener('pointerdown', onPathMenuOutside, true);
            document.addEventListener('keydown', onPathMenuKeyDown);
        }
    };
    const onBreadcrumbContextMenu = (event: MouseEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        openPathMenu(event.clientX, event.clientY);
    };
    fileBreadcrumb.addEventListener('contextmenu', onBreadcrumbContextMenu);
    disposables.push(Disposable.create(() => fileBreadcrumb.removeEventListener('contextmenu', onBreadcrumbContextMenu)));
    // Touch long-press (iOS Safari fires no contextmenu): open after 500 ms unless the finger moved or lifted.
    let breadcrumbPressTimer: number | undefined;
    let breadcrumbPressStart: { x: number; y: number } | undefined;
    const cancelBreadcrumbPress = (): void => {
        if (breadcrumbPressTimer !== undefined) {
            window.clearTimeout(breadcrumbPressTimer);
            breadcrumbPressTimer = undefined;
        }
        breadcrumbPressStart = undefined;
    };
    const onBreadcrumbPointerDown = (event: PointerEvent): void => {
        if (event.pointerType === 'mouse') {
            return;
        }
        cancelBreadcrumbPress();
        const start = { x: event.clientX, y: event.clientY };
        breadcrumbPressStart = start;
        breadcrumbPressTimer = window.setTimeout(() => {
            breadcrumbPressTimer = undefined;
            openPathMenu(start.x, start.y);
        }, 500);
    };
    const onBreadcrumbPointerMove = (event: PointerEvent): void => {
        if (breadcrumbPressStart && Math.hypot(event.clientX - breadcrumbPressStart.x, event.clientY - breadcrumbPressStart.y) > 10) {
            cancelBreadcrumbPress();
        }
    };
    fileBreadcrumb.addEventListener('pointerdown', onBreadcrumbPointerDown);
    fileBreadcrumb.addEventListener('pointermove', onBreadcrumbPointerMove);
    fileBreadcrumb.addEventListener('pointerup', cancelBreadcrumbPress);
    fileBreadcrumb.addEventListener('pointercancel', cancelBreadcrumbPress);
    disposables.push(Disposable.create(() => {
        cancelBreadcrumbPress();
        closePathMenu();
        fileBreadcrumb.removeEventListener('pointerdown', onBreadcrumbPointerDown);
        fileBreadcrumb.removeEventListener('pointermove', onBreadcrumbPointerMove);
        fileBreadcrumb.removeEventListener('pointerup', cancelBreadcrumbPress);
        fileBreadcrumb.removeEventListener('pointercancel', cancelBreadcrumbPress);
    }));

    const closeAllMenus = (): void => {
        closeMoreMenu();
        closeNewMenu();
        closePathMenu();
    };

    const onMoreMenuOutside = (event: Event): void => {
        if (!moreMenuOpen) {
            return;
        }
        const target = event.target;
        if (!(target instanceof Node)) {
            return;
        }
        if (moreBtn.contains(target) || moreMenu.contains(target)) {
            return;
        }
        closeMoreMenu();
    };

    const onMoreMenuKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            closeMoreMenu();
        }
    };

    const openMoreMenu = (): void => {
        if (moreMenuOpen) {
            closeMoreMenu();
            return;
        }
        closeNewMenu();
        moreMenuOpen = true;
        syncTreeLayout();
        resolveMenuPortal().appendChild(moreMenu);
        moreMenu.hidden = false;
        moreBtn.setAttribute('aria-expanded', 'true');
        scheduleMenuPosition(() => positionAnchorMenu(moreBtn, moreMenu));
        moreMenuOutsideListener = onMoreMenuOutside;
        moreMenuKeyListener = onMoreMenuKeyDown;
        document.addEventListener('pointerdown', moreMenuOutsideListener, true);
        document.addEventListener('keydown', moreMenuKeyListener);
    };

    const onNewMenuOutside = (event: Event): void => {
        if (!newMenuOpen) {
            return;
        }
        const target = event.target;
        if (!(target instanceof Node)) {
            return;
        }
        if (newFileBtn.contains(target) || newMenu.contains(target)) {
            return;
        }
        closeNewMenu();
    };

    const onNewMenuKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            closeNewMenu();
        }
    };

    const openNewMenu = (): void => {
        if (newMenuOpen) {
            closeNewMenu();
            return;
        }
        closeMoreMenu();
        newMenuOpen = true;
        resolveMenuPortal().appendChild(newMenu);
        newMenu.hidden = false;
        newFileBtn.setAttribute('aria-expanded', 'true');
        scheduleMenuPosition(() => positionAnchorMenu(newFileBtn, newMenu, 196));
        newMenuOutsideListener = onNewMenuOutside;
        newMenuKeyListener = onNewMenuKeyDown;
        document.addEventListener('pointerdown', newMenuOutsideListener, true);
        document.addEventListener('keydown', newMenuKeyListener);
    };

    const renderEmptyPreview = (): void => {
        previewBody.replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'theia-mobile-transcript-files-empty';
        empty.textContent = services.localize(
            'qaap/mobileProjects/filesPickFile',
            'Select a file to preview its contents.',
        );
        previewBody.append(empty);
    };

    const renderPreviewLoading = (): void => {
        previewBody.replaceChildren();
        const loading = document.createElement('div');
        loading.className = 'theia-mobile-transcript-files-loading';
        loading.textContent = services.localize('qaap/mobileProjects/filesLoading', 'Loading…');
        previewBody.append(loading);
    };

    const renderPreviewError = (message: string, onRetry?: () => void): void => {
        previewBody.replaceChildren();
        const error = document.createElement('div');
        error.className = 'theia-mobile-transcript-files-error';
        error.textContent = message;
        if (onRetry) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'theia-mobile-transcript-files-retry';
            retry.textContent = services.localize('qaap/mobileProjects/filesRetry', 'Retry');
            retry.addEventListener('click', onRetry);
            error.append(retry);
        }
        previewBody.append(error);
    };

    // Recently read file texts (LRU): a file opened again shows at once and refreshes in the background.
    const previewTextCache = new Map<string, string>();
    const rememberPreviewText = (resourcePath: string, text: string): void => {
        previewTextCache.delete(resourcePath);
        previewTextCache.set(resourcePath, text);
        while (previewTextCache.size > FILES_PREVIEW_TEXT_CACHE_SIZE) {
            const oldest = previewTextCache.keys().next().value;
            if (oldest === undefined) {
                break;
            }
            previewTextCache.delete(oldest);
        }
    };
    const readPreviewText = (resourcePath: string): Promise<string> => new Promise<string>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error('timeout')), FILES_PREVIEW_READ_TIMEOUT_MS);
        services.readFile(resourcePath).then(
            text => { window.clearTimeout(timer); resolve(text); },
            error => { window.clearTimeout(timer); reject(error); },
        );
    });

    const clearPreviewSaveTimer = (): void => {
        if (state.previewSaveTimer !== undefined) {
            window.clearTimeout(state.previewSaveTimer);
            state.previewSaveTimer = undefined;
        }
    };

    const savePreviewText = async (): Promise<void> => {
        clearPreviewSaveTimer();
        syncPreviewTextFromEditor();
        if (!state.previewDirty || !state.selected) {
            return;
        }
        if (state.previewMonacoEditor && !state.previewMonacoEditor.readOnly) {
            try {
                await state.previewMonacoEditor.save();
                state.previewDirty = false;
                previewTextCache.delete(state.selected.resourcePath);
            } catch {
                renderPreviewError(services.localize(
                    'qaap/mobileProjects/filesWriteFailed',
                    'Could not save {0}',
                    state.selected.relativePath,
                ));
            }
            return;
        }
        if (!services.writeFile || state.previewText === undefined) {
            return;
        }
        try {
            await services.writeFile(state.selected.resourcePath, state.previewText);
            state.previewDirty = false;
            previewTextCache.delete(state.selected.resourcePath);
        } catch {
            renderPreviewError(services.localize(
                'qaap/mobileProjects/filesWriteFailed',
                'Could not save {0}',
                state.selected.relativePath,
            ));
        }
    };

    const schedulePreviewSave = (): void => {
        clearPreviewSaveTimer();
        state.previewSaveTimer = window.setTimeout(() => {
            state.previewSaveTimer = undefined;
            void savePreviewText();
        }, 500);
    };

    const syncPreviewTextFromEditor = (): void => {
        const text = state.previewMonacoEditor?.getText();
        if (text !== undefined) {
            state.previewText = text;
        }
    };

    /** Search works where the Monaco viewer/editor is mounted (it holds the text model searched). */
    let findMatchCount = 0;
    let findMatchIndex = -1;
    const runFind = (): void => {
        const editor = state.previewMonacoEditor;
        const query = findInput.value;
        findMatchCount = editor?.search?.(query) ?? 0;
        findMatchIndex = findMatchCount > 0 ? 0 : -1;
        if (findMatchIndex >= 0) {
            editor?.revealMatch?.(findMatchIndex);
        }
        syncFindCount();
    };
    const stepFind = (delta: number): void => {
        if (findMatchCount === 0) {
            return;
        }
        findMatchIndex = (findMatchIndex + delta + findMatchCount) % findMatchCount;
        state.previewMonacoEditor?.revealMatch?.(findMatchIndex);
        syncFindCount();
    };
    const syncFindCount = (): void => {
        findCount.textContent = findInput.value
            ? (findMatchCount > 0 ? `${findMatchIndex + 1}/${findMatchCount}` : services.localize('qaap/mobileProjects/filesFindNone', 'No results'))
            : '';
        findPrevBtn.disabled = findMatchCount < 2;
        findNextBtn.disabled = findMatchCount < 2;
    };
    const openFindBar = (): void => {
        if (!state.previewMonacoEditor?.search) {
            return;
        }
        findBar.hidden = false;
        findInput.focus();
        findInput.select();
        if (findInput.value) {
            runFind();
        }
    };
    const closeFindBar = (): void => {
        findBar.hidden = true;
        state.previewMonacoEditor?.search?.('');
        findMatchCount = 0;
        findMatchIndex = -1;
        syncFindCount();
    };
    const syncFindButton = (): void => {
        findBtn.disabled = !state.previewMonacoEditor?.search;
        if (findBtn.disabled && !findBar.hidden) {
            findBar.hidden = true;
        } else if (!findBar.hidden && findInput.value) {
            // A new file under an open bar: search it too.
            runFind();
        }
    };

    let previewImageUrl: string | undefined;
    const revokePreviewImage = (): void => {
        if (previewImageUrl) {
            URL.revokeObjectURL(previewImageUrl);
            previewImageUrl = undefined;
        }
    };
    disposables.push(Disposable.create(revokePreviewImage));

    const disposePreviewMonacoEditor = (): string | undefined => {
        syncPreviewTextFromEditor();
        const text = state.previewText;
        if (state.previewMonacoEditor) {
            state.previewMonacoEditor.dispose();
            state.previewMonacoEditor = undefined;
        }
        syncFindButton();
        return text;
    };

    const isMarkdownPreviewFile = (path: string): boolean => {
        const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
        return ['md', 'mdx', 'markdown'].includes(ext);
    };

    const renderPreviewReadOnlyFallback = (entry: TranscriptFileTreeEntry, text: string): void => {
        const language = resolveTranscriptCodeLanguage(entry.relativePath, text);
        previewBody.append(createTranscriptCodeView(text, language));
    };

    const attachPreviewMonacoEditor = (
        entry: TranscriptFileTreeEntry,
        editor: TranscriptPreviewMonacoEditor,
        requestId: number,
    ): void => {
        state.previewMonacoEditor = editor;
        syncFindButton();
        if (editor.onDidChangeSearchMatches) {
            disposables.push(editor.onDidChangeSearchMatches(count => {
                if (state.previewMonacoEditor !== editor) {
                    return;
                }
                findMatchCount = count;
                findMatchIndex = count > 0 ? Math.max(0, Math.min(findMatchIndex, count - 1)) : -1;
                syncFindCount();
            }));
        }
        state.previewText = editor.getText();
        disposables.push(Disposable.create(() => {
            if (state.previewMonacoEditor === editor) {
                disposePreviewMonacoEditor();
            } else {
                editor.dispose();
            }
        }));
        if (!editor.readOnly) {
            disposables.push(editor.onDidChangeContent(() => {
                if (requestId !== state.previewEditorRequestId) {
                    return;
                }
                syncPreviewTextFromEditor();
                state.previewDirty = true;
                schedulePreviewSave();
            }));
        }
        window.requestAnimationFrame(() => editor.layout());
    };

    const renderPreviewMonaco = async (
        entry: TranscriptFileTreeEntry,
        text: string,
        options: TranscriptPreviewMonacoEditorOptions,
    ): Promise<void> => {
        if (!services.createMonacoPreviewEditor) {
            previewBody.replaceChildren();
            renderPreviewReadOnlyFallback(entry, text);
            return;
        }
        const requestId = ++state.previewEditorRequestId;
        disposePreviewMonacoEditor();
        previewBody.classList.toggle('theia-mod-editing', !options.readOnly);
        previewBody.replaceChildren();
        const host = document.createElement('div');
        host.className = 'theia-mobile-transcript-files-monaco-host';
        previewBody.append(host);
        try {
            const editor = await services.createMonacoPreviewEditor(host, entry.resourcePath, {
                ...options,
                initialText: text,
            });
            if (!editor || requestId !== state.previewEditorRequestId) {
                editor?.dispose();
                return;
            }
            if (options.readOnly !== editor.readOnly) {
                // The editor came back read-only (e.g. the file system refuses writes): show the text, not a blank pane.
                editor.dispose();
                state.previewEditable = false;
                syncPreviewEditUi();
                previewBody.classList.remove('theia-mod-editing');
                previewBody.replaceChildren();
                renderPreviewReadOnlyFallback(entry, text);
                return;
            }
            if (!options.readOnly && !state.previewEditable) {
                editor.dispose();
                return;
            }
            if (options.readOnly && state.previewEditable) {
                editor.dispose();
                return;
            }
            attachPreviewMonacoEditor(entry, editor, requestId);
        } catch {
            if (requestId !== state.previewEditorRequestId) {
                return;
            }
            if (!options.readOnly) {
                state.previewEditable = false;
                renderPreviewError(services.localize(
                    'qaap/mobileProjects/filesEditorFailed',
                    'Could not open editor for {0}',
                    entry.relativePath,
                ));
                syncTreeLayout();
                return;
            }
            previewBody.classList.remove('theia-mod-editing');
            previewBody.replaceChildren();
            renderPreviewReadOnlyFallback(entry, text);
        }
    };

    /**
     * Read-only code: the lightweight code view paints at once; the Monaco viewer is built hidden beside it and
     * swaps in when ready. If Monaco is slow or fails, the text is already on screen (never a blank pane).
     */
    const upgradePreviewToMonaco = async (entry: TranscriptFileTreeEntry, text: string, fallback: HTMLElement): Promise<void> => {
        if (!services.createMonacoPreviewEditor) {
            return;
        }
        const requestId = ++state.previewEditorRequestId;
        const host = document.createElement('div');
        host.className = 'theia-mobile-transcript-files-monaco-host';
        host.hidden = true;
        previewBody.append(host);
        try {
            const editor = await services.createMonacoPreviewEditor(host, entry.resourcePath, { readOnly: true, initialText: text });
            if (!editor || requestId !== state.previewEditorRequestId || state.previewEditable || !host.isConnected) {
                editor?.dispose();
                host.remove();
                return;
            }
            fallback.remove();
            host.hidden = false;
            attachPreviewMonacoEditor(entry, editor, requestId);
        } catch {
            host.remove();
        }
    };

    /**
     * First paint of a code file. Small files get the highlighted code view right away; a large one (where
     * highlighting every line takes hundreds of ms) paints as plain text at once when Monaco will add colours.
     */
    const createInstantPreviewView = (entry: TranscriptFileTreeEntry, text: string): HTMLElement => {
        const large = text.length > FILES_PREVIEW_HIGHLIGHT_MAX_CHARS;
        if (large && services.createMonacoPreviewEditor) {
            const plain = document.createElement('pre');
            plain.className = 'theia-mobile-transcript-files-plain-preview';
            plain.setAttribute('translate', 'no');
            plain.textContent = text;
            return plain;
        }
        return createTranscriptCodeView(text, resolveTranscriptCodeLanguage(entry.relativePath, text));
    };

    const renderPreviewReadOnly = (entry: TranscriptFileTreeEntry, text: string): void => {
        disposePreviewMonacoEditor();
        state.previewEditorRequestId++;
        previewBody.classList.remove('theia-mod-editing');
        previewBody.replaceChildren();
        if (looksLikeTranscriptBinaryText(text)) {
            const note = document.createElement('div');
            note.className = 'theia-mobile-transcript-files-empty';
            note.textContent = services.localize(
                'qaap/mobileProjects/filesBinaryPreview',
                'Preview is not available for this file type.',
            );
            previewBody.append(note);
            return;
        }
        if (isMarkdownPreviewFile(entry.relativePath) && services.renderMarkdownPreview) {
            const markdownHost = services.renderMarkdownPreview(entry.resourcePath, text);
            markdownHost.classList.add('theia-mobile-agent-transcript-content', 'theia-mod-markdown');
            previewBody.append(markdownHost);
            return;
        }
        const codeView = createInstantPreviewView(entry, text);
        previewBody.append(codeView);
        void upgradePreviewToMonaco(entry, text, codeView);
    };

    const renderPreviewMonacoEditor = async (
        entry: TranscriptFileTreeEntry,
        text: string,
        shouldFocus = false,
    ): Promise<void> => {
        await renderPreviewMonaco(entry, text, { readOnly: false, focus: shouldFocus });
    };

    const renderPreviewContent = (entry: TranscriptFileTreeEntry, text: string, shouldFocusEditor = false): void => {
        state.previewText = text;
        if (state.previewEditable) {
            void renderPreviewMonacoEditor(entry, text, shouldFocusEditor);
        } else {
            renderPreviewReadOnly(entry, text);
        }
    };

    const loadPreview = async (entry: TranscriptFileTreeEntry): Promise<void> => {
        if (state.previewEditable || state.previewDirty) {
            await savePreviewText();
        }
        disposePreviewMonacoEditor();
        state.previewEditable = false;
        state.previewText = undefined;
        state.previewDirty = false;
        const requestId = ++state.previewRequestId;
        state.selected = entry;
        syncPreviewEditUi();
        revokePreviewImage();
        const imageMimeType = transcriptImageMimeType(entry.relativePath);
        if (imageMimeType && services.readFileBytes) {
            renderPreviewLoading();
            try {
                const bytes = await services.readFileBytes(entry.resourcePath);
                if (requestId !== state.previewRequestId) {
                    return;
                }
                if (bytes.byteLength > FILES_PREVIEW_IMAGE_MAX_BYTES) {
                    throw new Error('too large');
                }
                previewImageUrl = URL.createObjectURL(new Blob([bytes as BlobPart], { type: imageMimeType }));
                previewBody.replaceChildren();
                const frame = document.createElement('div');
                frame.className = 'theia-mobile-transcript-files-image-preview';
                const image = document.createElement('img');
                image.src = previewImageUrl;
                image.alt = entry.name;
                image.decoding = 'async';
                const meta = document.createElement('div');
                meta.className = 'theia-mobile-transcript-files-image-meta';
                image.addEventListener('load', () => {
                    meta.textContent = `${image.naturalWidth} × ${image.naturalHeight} · ${formatTranscriptFileSize(bytes.byteLength)}`;
                }, { once: true });
                frame.append(image, meta);
                previewBody.append(frame);
            } catch {
                if (requestId === state.previewRequestId) {
                    renderPreviewError(services.localize(
                        'qaap/mobileProjects/filesReadFailed',
                        'Could not read {0}',
                        entry.relativePath,
                    ), () => { void loadPreview(entry); });
                }
            } finally {
                if (requestId === state.previewRequestId) {
                    renderTree();
                    syncTreeLayout();
                }
            }
            return;
        }
        if (!isTranscriptPreviewableTextFile(entry.relativePath)) {
            previewBody.replaceChildren();
            const note = document.createElement('div');
            note.className = 'theia-mobile-transcript-files-empty';
            note.textContent = services.localize(
                'qaap/mobileProjects/filesBinaryPreview',
                'Preview is not available for this file type.',
            );
            previewBody.append(note);
            renderTree();
            syncTreeLayout();
            return;
        }
        const cached = previewTextCache.get(entry.resourcePath);
        if (cached !== undefined) {
            renderPreviewContent(entry, cached);
        } else {
            renderPreviewLoading();
        }
        try {
            const text = await readPreviewText(entry.resourcePath);
            if (requestId !== state.previewRequestId) {
                return;
            }
            rememberPreviewText(entry.resourcePath, text);
            // Refresh only when the file changed and the user has not started editing the cached copy.
            if (text !== cached && !state.previewEditable && !state.previewDirty) {
                renderPreviewContent(entry, text);
            }
        } catch {
            if (requestId !== state.previewRequestId || cached !== undefined) {
                return;
            }
            renderPreviewError(services.localize(
                'qaap/mobileProjects/filesReadFailed',
                'Could not read {0}',
                entry.relativePath,
            ), () => { void loadPreview(entry); });
        } finally {
            if (requestId === state.previewRequestId) {
                renderTree();
                syncTreeLayout();
            }
        }
    };

    // The project folder may not be ready yet on the first listing (clone or
    // workspace still starting); retry the root a few times with backoff.
    let rootRetryCount = 0;
    let rootRetryTimer: number | undefined;
    const scheduleRootRetry = (): void => {
        if (rootRetryTimer !== undefined || rootRetryCount >= 3) {
            return;
        }
        rootRetryCount++;
        rootRetryTimer = window.setTimeout(() => {
            rootRetryTimer = undefined;
            if (!state.failedPaths.has(state.rootUri)) {
                return;
            }
            state.childrenByPath.delete(state.rootUri);
            state.failedPaths.delete(state.rootUri);
            void renderTree();
        }, 1000 * rootRetryCount);
    };
    disposables.push(Disposable.create(() => {
        if (rootRetryTimer !== undefined) {
            window.clearTimeout(rootRetryTimer);
            rootRetryTimer = undefined;
        }
    }));

    const listSorted = async (resourcePath: string): Promise<readonly TranscriptFileTreeEntry[]> => {
        const children = await services.listDirectory(resourcePath);
        return [...children]
            .sort((left, right) => {
                if (left.isDirectory !== right.isDirectory) {
                    return left.isDirectory ? -1 : 1;
                }
                return left.name.localeCompare(right.name);
            })
            .map(child => ({
                ...child,
                relativePath: services.relativePathForResource(child.resourcePath, state.rootUri),
            }));
    };

    /** `quiet`: called by the render itself, which needs no other render for it. */
    const ensureChildren = async (resourcePath: string, quiet = false): Promise<readonly TranscriptFileTreeEntry[]> => {
        const cached = state.childrenByPath.get(resourcePath);
        if (cached) {
            return cached;
        }
        if (state.loadingPaths.has(resourcePath)) {
            return [];
        }
        state.loadingPaths.add(resourcePath);
        if (!quiet) {
            renderTree();
        }
        try {
            const sorted = await listSorted(resourcePath);
            state.childrenByPath.set(resourcePath, sorted);
            state.failedPaths.delete(resourcePath);
            return sorted;
        } catch {
            state.childrenByPath.set(resourcePath, []);
            state.failedPaths.add(resourcePath);
            if (resourcePath === state.rootUri) {
                scheduleRootRetry();
            }
            return [];
        } finally {
            state.loadingPaths.delete(resourcePath);
            if (!quiet) {
                renderTree();
            }
        }
    };

    interface TreeRow {
        readonly entry: TranscriptFileTreeEntry;
        readonly depth: number;
    }

    /** Git marks it (files: a status letter; folders: the bubbled colour of a changed child). */
    const isChangedEntry = (entry: TranscriptFileTreeEntry): boolean => {
        const decoration = services.getFileDecoration?.(entry.resourcePath, entry.isDirectory);
        return !!decoration && !!(decoration.letter || decoration.color);
    };

    const collectVisibleRows = async (): Promise<TreeRow[]> => {
        if (state.filter.trim()) {
            const all: TranscriptFileTreeEntry[] = [];
            const walk = async (resourcePath: string): Promise<void> => {
                const children = await ensureChildren(resourcePath, true);
                for (const child of children) {
                    if (state.changedOnly && !isChangedEntry(child)) {
                        continue;
                    }
                    if (child.isDirectory) {
                        if (shouldSkipTranscriptFilesDirectory(child.name)) {
                            continue;
                        }
                        await walk(child.resourcePath);
                        continue;
                    }
                    all.push(child);
                }
            };
            await walk(state.rootUri);
            return filterTranscriptFileTreeEntries(all, state.filter).map(entry => ({
                entry,
                depth: Math.max(0, entry.relativePath.split('/').filter(Boolean).length - 1),
            }));
        }

        const rows: TreeRow[] = [];
        const walk = async (resourcePath: string, depth: number): Promise<void> => {
            const children = await ensureChildren(resourcePath, true);
            for (const child of children) {
                if (child.isDirectory && shouldSkipTranscriptFilesDirectory(child.name)) {
                    continue;
                }
                if (state.changedOnly && !isChangedEntry(child)) {
                    continue;
                }
                rows.push({ entry: child, depth });
                // Changed-only opens every changed folder, so each changed file is visible at once.
                if (child.isDirectory && (state.changedOnly || state.expanded.has(child.resourcePath))) {
                    await walk(child.resourcePath, depth + 1);
                }
            }
        };
        await walk(state.rootUri, 0);
        return rows;
    };

    const createTreeRow = (entry: TranscriptFileTreeEntry, depth: number): HTMLElement => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'theia-mobile-transcript-files-row';
        row.style.setProperty('--qaap-files-depth', String(depth));
        row.dataset.resourcePath = entry.resourcePath;
        if (state.selected?.resourcePath === entry.resourcePath) {
            row.classList.add('theia-mod-active');
        }
        if (entry.isDirectory) {
            row.classList.add('theia-mod-folder');
            if (state.expanded.has(entry.resourcePath)) {
                row.classList.add('theia-mod-expanded');
            }
        }
        const chevron = document.createElement('span');
        chevron.className = entry.isDirectory
            ? `theia-mobile-transcript-files-chevron codicon ${state.expanded.has(entry.resourcePath) ? 'codicon-chevron-down' : 'codicon-chevron-right'}`
            : 'theia-mobile-transcript-files-chevron';
        chevron.setAttribute('aria-hidden', 'true');
        const icon = document.createElement('span');
        icon.className = 'theia-mobile-transcript-files-icon';
        icon.setAttribute('aria-hidden', 'true');
        if (services.resolveFileIcon) {
            for (const iconClass of services.resolveFileIcon(entry.resourcePath, entry.isDirectory).split(/\s+/)) {
                if (iconClass) {
                    icon.classList.add(iconClass);
                }
            }
        } else {
            icon.classList.add('codicon', entry.isDirectory ? 'codicon-folder' : transcriptFileIconClass(entry.relativePath));
        }
        const label = document.createElement('span');
        label.className = 'theia-mobile-transcript-files-label';
        label.textContent = entry.name;
        row.append(chevron, icon, label);
        const decoration = services.getFileDecoration?.(entry.resourcePath, entry.isDirectory);
        if (decoration?.color) {
            label.style.color = decoration.color;
        }
        if (decoration?.letter) {
            const badge = document.createElement('span');
            badge.className = 'theia-mobile-transcript-files-scm-badge';
            badge.textContent = decoration.letter;
            badge.setAttribute('aria-hidden', 'true');
            if (decoration.color) {
                badge.style.color = decoration.color;
            }
            if (decoration.tooltip) {
                badge.title = decoration.tooltip;
            }
            row.append(badge);
        }
        if (decoration?.tooltip) {
            row.title = decoration.tooltip;
        }
        row.addEventListener('click', () => {
            if (entry.isDirectory) {
                if (state.expanded.has(entry.resourcePath)) {
                    state.expanded.delete(entry.resourcePath);
                } else {
                    state.expanded.add(entry.resourcePath);
                    void ensureChildren(entry.resourcePath);
                }
                void renderTree();
                return;
            }
            void loadPreview(entry);
        });
        return row;
    };

    let renderTreeInFlight = false;
    let renderTreeQueued = false;
    const renderTree = async (): Promise<void> => {
        if (renderTreeInFlight) {
            renderTreeQueued = true;
            return;
        }
        renderTreeInFlight = true;
        try {
            const rows = await collectVisibleRows();
            treeScroll.replaceChildren();
            if (rows.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'theia-mobile-transcript-files-tree-empty';
                empty.textContent = state.filter.trim()
                    ? services.localize('qaap/mobileProjects/filesNoMatches', 'No matching files.')
                    : state.changedOnly && state.childrenByPath.has(state.rootUri)
                        ? services.localize('qaap/mobileProjects/filesNoChanges', 'No changed files.')
                    : !state.childrenByPath.has(state.rootUri)
                        ? services.localize('qaap/mobileProjects/filesLoadingTree', 'Loading files…')
                    : state.failedPaths.has(state.rootUri)
                        ? services.localize(
                            'qaap/mobileProjects/filesLoadFailed',
                            'Could not load files for this workspace. Open the project folder or check that it exists on this machine.',
                        )
                        : services.localize('qaap/mobileProjects/filesEmptyTree', 'This workspace folder is empty.');
                treeScroll.append(empty);
                return;
            }
            const limit = state.filter.trim() ? TRANSCRIPT_FILES_FILTER_MAX_ROWS : rows.length;
            for (const row of rows.slice(0, limit)) {
                treeScroll.append(createTreeRow(row.entry, row.depth));
            }
            if (rows.length > limit) {
                const more = document.createElement('div');
                more.className = 'theia-mobile-transcript-files-tree-empty';
                more.textContent = services.localize(
                    'qaap/mobileProjects/filesMoreMatches',
                    '{0} more results. Refine the filter to see them.',
                    String(rows.length - limit),
                );
                treeScroll.append(more);
            }
        } finally {
            renderTreeInFlight = false;
            if (renderTreeQueued) {
                renderTreeQueued = false;
                void renderTree();
            }
        }
    };

    let intersecting = true;
    const treeRefresh = new TranscriptFilesTreeRefresh({
        rootUri,
        childrenByPath: state.childrenByPath,
        loadingPaths: state.loadingPaths,
        failedPaths: state.failedPaths,
        expanded: state.expanded,
        showsFolder: folder => !shouldSkipTranscriptFilesDirectory(folder.name)
            && (!!state.filter.trim() || state.changedOnly || state.expanded.has(folder.resourcePath)),
        isShown: () => root.isConnected && intersecting && document.visibilityState !== 'hidden'
            && (typeof layout.checkVisibility !== 'function' || layout.checkVisibility({ visibilityProperty: true })),
        list: listSorted,
        forgetPreview: resourcePath => {
            if (resourcePath === undefined) {
                previewTextCache.clear();
                return;
            }
            for (const cached of Array.from(previewTextCache.keys())) {
                if (cached === resourcePath || cached.startsWith(`${resourcePath}/`)) {
                    previewTextCache.delete(cached);
                }
            }
        },
        render: () => { void renderTree(); },
    });
    const onViewShown = (): void => treeRefresh.resume();

    const onFilterInput = (): void => {
        state.filter = filterInput.value;
        void renderTree();
    };
    filterInput.addEventListener('input', onFilterInput);
    disposables.push(Disposable.create(() => filterInput.removeEventListener('input', onFilterInput)));

    const onFindClick = (): void => {
        if (findBar.hidden) {
            openFindBar();
        } else {
            closeFindBar();
        }
    };
    findBtn.addEventListener('click', onFindClick);
    findInput.addEventListener('input', runFind);
    findPrevBtn.addEventListener('click', () => stepFind(-1));
    findNextBtn.addEventListener('click', () => stepFind(1));
    findCloseBtn.addEventListener('click', closeFindBar);
    const onFindKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Enter') {
            event.preventDefault();
            stepFind(event.shiftKey ? -1 : 1);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            closeFindBar();
            state.previewMonacoEditor?.focus();
        }
    };
    findInput.addEventListener('keydown', onFindKeyDown);
    // Cmd/Ctrl+F while the preview has focus opens the bar instead of the browser's page search.
    const onPreviewKeyDown = (event: KeyboardEvent): void => {
        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f' && state.previewMonacoEditor?.search) {
            event.preventDefault();
            event.stopPropagation();
            openFindBar();
        }
    };
    previewPane.addEventListener('keydown', onPreviewKeyDown, true);
    disposables.push(Disposable.create(() => {
        findBtn.removeEventListener('click', onFindClick);
        findInput.removeEventListener('input', runFind);
        findInput.removeEventListener('keydown', onFindKeyDown);
        previewPane.removeEventListener('keydown', onPreviewKeyDown, true);
    }));

    const syncChangedOnlyButton = (): void => {
        changedOnlyBtn.classList.toggle('theia-mod-active', state.changedOnly);
        changedOnlyBtn.setAttribute('aria-pressed', String(state.changedOnly));
        changedOnlyBtn.title = state.changedOnly
            ? services.localize('qaap/mobileProjects/filesShowAll', 'Show all files')
            : services.localize('qaap/mobileProjects/filesShowChangedOnly', 'Show changed files only');
        changedOnlyBtn.setAttribute('aria-label', changedOnlyBtn.title);
    };
    syncChangedOnlyButton();
    const onChangedOnlyClick = (): void => {
        state.changedOnly = !state.changedOnly;
        syncChangedOnlyButton();
        void renderTree();
    };
    changedOnlyBtn.addEventListener('click', onChangedOnlyClick);
    disposables.push(Disposable.create(() => changedOnlyBtn.removeEventListener('click', onChangedOnlyClick)));
    const onRefreshTreeClick = (): void => {
        // As after lost events, without a watcher event: every shown folder is read again, and a listing still in
        // flight is read again once it lands, instead of being kept from before the click.
        treeRefresh.accept(undefined);
        void renderTree();
    };
    refreshTreeBtn.addEventListener('click', onRefreshTreeClick);
    disposables.push(Disposable.create(() => refreshTreeBtn.removeEventListener('click', onRefreshTreeClick)));

    const resolveNewItemParentPath = (): string | undefined => {
        if (state.selected) {
            if (state.selected.isDirectory) {
                return state.selected.resourcePath;
            }
            const slash = state.selected.resourcePath.lastIndexOf('/');
            if (slash > 'file://'.length) {
                return state.selected.resourcePath.slice(0, slash);
            }
        }
        return state.rootUri;
    };

    const prepareCreateInParent = (parentPath: string | undefined): void => {
        if (!parentPath) {
            return;
        }
        state.expanded.add(parentPath);
        state.childrenByPath.delete(parentPath);
    };

    const runCreateNewFile = (): void => {
        if (!services.createNewFile) {
            return;
        }
        const parent = resolveNewItemParentPath();
        prepareCreateInParent(parent);
        closeNewMenu();
        services.createNewFile(parent);
    };

    const runCreateNewFolder = (): void => {
        if (!services.createNewFolder) {
            return;
        }
        const parent = resolveNewItemParentPath();
        prepareCreateInParent(parent);
        closeNewMenu();
        services.createNewFolder(parent);
    };

    const onNewMenuItemActivate = (event: Event, run: () => void): void => {
        event.preventDefault();
        event.stopPropagation();
        run();
    };

    const onNewPointerDown = (event: PointerEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        openNewMenu();
    };
    const onNewFileItemPointerDown = (event: PointerEvent): void => {
        onNewMenuItemActivate(event, runCreateNewFile);
    };
    const onNewFolderItemPointerDown = (event: PointerEvent): void => {
        onNewMenuItemActivate(event, runCreateNewFolder);
    };
    newFileBtn.addEventListener('pointerdown', onNewPointerDown);
    disposables.push(Disposable.create(() => newFileBtn.removeEventListener('pointerdown', onNewPointerDown)));

    newFileItem.addEventListener('pointerdown', onNewFileItemPointerDown);
    disposables.push(Disposable.create(() => newFileItem.removeEventListener('pointerdown', onNewFileItemPointerDown)));

    newFolderItem.addEventListener('pointerdown', onNewFolderItemPointerDown);
    disposables.push(Disposable.create(() => newFolderItem.removeEventListener('pointerdown', onNewFolderItemPointerDown)));

    let splitDragSession: {
        readonly stacked: boolean;
        readonly startSize: number;
    } | undefined;

    disposables.push(installMobilePanelResizeDrag({
        handle: splitHandle,
        enabled: () => state.treeVisible,
        onStart: () => {
            const stacked = isTreeStacked();
            const measured = stacked ? treePane.getBoundingClientRect().height : treePane.getBoundingClientRect().width;
            splitDragSession = {
                stacked,
                startSize: stacked
                    ? (state.treePaneHeightPx ?? measured)
                    : (state.treePaneWidthPx ?? measured),
            };
            layout.classList.add('theia-mod-resizing');
        },
        onMove: ({ clientX, clientY, startClientX, startClientY }) => {
            if (!splitDragSession) {
                return;
            }
            const { stacked, startSize } = splitDragSession;
            const startCoord = stacked ? startClientY : startClientX;
            const layoutRect = layout.getBoundingClientRect();
            // Bottom tree: dragging down shrinks it. Side tree (on the left): dragging right grows it.
            const delta = stacked
                ? clientY - startCoord
                : startCoord - clientX;
            const nextSize = clampTranscriptFilesTreeSize(
                startSize,
                delta,
                stacked ? layoutRect.height : layoutRect.width,
            );
            if (stacked) {
                state.treePaneHeightPx = nextSize;
            } else {
                state.treePaneWidthPx = nextSize;
            }
            applyTreePaneSize();
        },
        onEnd: () => {
            splitDragSession = undefined;
            layout.classList.remove('theia-mod-resizing');
        },
    }));

    const onSplitHandleKeyDown = (event: KeyboardEvent): void => {
        if (!state.treeVisible) {
            return;
        }
        const stacked = isTreeStacked();
        const grows = stacked
            ? event.key === 'ArrowUp'
            : event.key === 'ArrowRight';
        const shrinks = stacked
            ? event.key === 'ArrowDown'
            : event.key === 'ArrowLeft';
        if (!grows && !shrinks) {
            return;
        }
        const layoutRect = layout.getBoundingClientRect();
        const treeRect = treePane.getBoundingClientRect();
        const layoutSize = stacked ? layoutRect.height : layoutRect.width;
        const measuredSize = stacked ? treeRect.height : treeRect.width;
        const currentSize = stacked
            ? (state.treePaneHeightPx ?? measuredSize)
            : (state.treePaneWidthPx ?? measuredSize);
        const step = event.shiftKey ? 32 : 16;
        const delta = grows ? -step : step;
        const nextSize = clampTranscriptFilesTreeSize(currentSize, delta, layoutSize);
        if (stacked) {
            state.treePaneHeightPx = nextSize;
        } else {
            state.treePaneWidthPx = nextSize;
        }
        event.preventDefault();
        applyTreePaneSize();
    };
    splitHandle.addEventListener('keydown', onSplitHandleKeyDown);
    disposables.push(Disposable.create(() => splitHandle.removeEventListener('keydown', onSplitHandleKeyDown)));

    const onMorePointerDown = (event: PointerEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        openMoreMenu();
    };
    moreBtn.addEventListener('pointerdown', onMorePointerDown);
    disposables.push(Disposable.create(() => moreBtn.removeEventListener('pointerdown', onMorePointerDown)));

    const setPreviewEditable = (editable: boolean): void => {
        if (!state.selected || state.selected.isDirectory || !services.writeFile || !services.createMonacoPreviewEditor) {
            return;
        }
        if (state.previewEditable === editable) {
            return;
        }
        const entry = state.selected;
        if (!editable) {
            const text = disposePreviewMonacoEditor() ?? state.previewText;
            state.previewEditable = false;
            syncTreeLayout();
            if (text !== undefined) {
                state.previewText = text;
                renderPreviewReadOnly(entry, text);
            }
            void savePreviewText();
            return;
        }
        state.previewEditable = true;
        syncTreeLayout();
        const cachedText = state.previewText;
        if (cachedText !== undefined) {
            renderPreviewContent(entry, cachedText, true);
            return;
        }
        renderPreviewLoading();
        void services.readFile(entry.resourcePath).then(text => {
            if (!state.previewEditable || state.selected?.resourcePath !== entry.resourcePath) {
                return;
            }
            renderPreviewContent(entry, text, true);
        }).catch(() => {
            if (!state.previewEditable || state.selected?.resourcePath !== entry.resourcePath) {
                return;
            }
            state.previewEditable = false;
            renderPreviewError(services.localize(
                'qaap/mobileProjects/filesReadFailed',
                'Could not read {0}',
                entry.relativePath,
            ));
            syncTreeLayout();
        });
    };

    const onMenuItemActivate = (event: Event, run: () => void): void => {
        event.preventDefault();
        event.stopPropagation();
        run();
    };

    const onPreviewEditActivate = (event: Event): void => {
        if (editFileBtn.disabled) {
            return;
        }
        onMenuItemActivate(event, () => setPreviewEditable(!state.previewEditable));
    };

    editToggleBtn.addEventListener('pointerdown', onPreviewEditActivate);
    editFileBtn.addEventListener('pointerdown', onPreviewEditActivate);
    disposables.push(Disposable.create(() => {
        editToggleBtn.removeEventListener('pointerdown', onPreviewEditActivate);
        editFileBtn.removeEventListener('pointerdown', onPreviewEditActivate);
    }));

    const onTreeSidePointerDown = (event: PointerEvent): void => {
        onMenuItemActivate(event, () => {
            setTreePosition('side');
            closeMoreMenu();
        });
    };
    treeSideBtn.addEventListener('pointerdown', onTreeSidePointerDown);
    disposables.push(Disposable.create(() => treeSideBtn.removeEventListener('pointerdown', onTreeSidePointerDown)));

    const onTreeBottomPointerDown = (event: PointerEvent): void => {
        onMenuItemActivate(event, () => {
            setTreePosition('bottom');
            closeMoreMenu();
        });
    };
    treeBottomBtn.addEventListener('pointerdown', onTreeBottomPointerDown);
    disposables.push(Disposable.create(() => treeBottomBtn.removeEventListener('pointerdown', onTreeBottomPointerDown)));

    const onTreeTogglePointerDown = (event: PointerEvent): void => {
        event.preventDefault();
        event.stopPropagation();
        setTreeVisible(!state.treeVisible);
    };
    treeToggleBtn.addEventListener('pointerdown', onTreeTogglePointerDown);
    disposables.push(Disposable.create(() => treeToggleBtn.removeEventListener('pointerdown', onTreeTogglePointerDown)));

    disposables.push(Disposable.create(() => {
        closeAllMenus();
    }));

    if (services.watchFileTreeChanges) {
        disposables.push(treeRefresh);
        disposables.push(services.watchFileTreeChanges(changes => treeRefresh.accept(changes)));
        document.addEventListener('visibilitychange', onViewShown);
        disposables.push(Disposable.create(() => document.removeEventListener('visibilitychange', onViewShown)));
        // Fires when the view is attached again or its panel reopens.
        if (typeof window.IntersectionObserver === 'function') {
            const observer = new window.IntersectionObserver(entries => {
                intersecting = entries[entries.length - 1]?.isIntersecting ?? true;
                onViewShown();
            });
            observer.observe(layout);
            disposables.push(Disposable.create(() => observer.disconnect()));
        }
    }
    if (services.watchFileDecorations) {
        disposables.push(services.watchFileDecorations(() => {
            void renderTree();
        }));
    }

    let resizeRaf = 0;
    const applyWindowResizeLayout = (): void => {
        resizeRaf = 0;
        if (moreMenuOpen) {
            positionAnchorMenu(moreBtn, moreMenu);
        }
        if (newMenuOpen) {
            positionAnchorMenu(newFileBtn, newMenu, 196);
        }
        // Crossing the narrow/wide breakpoint (e.g. rotating a tablet, or
        // resizing a desktop window) should re-resolve the tree position
        // from the scoped storage/default for the new viewport — without
        // persisting anything, so an explicit choice at one breakpoint
        // never leaks into the other.
        const nextPosition = resolveTranscriptFilesTreePosition(window.innerWidth);
        if (nextPosition !== state.treePosition) {
            state.treePosition = nextPosition;
            syncTreeLayout();
        }
        updateSplitHandleAria();
        applyTreePaneSize();
        state.previewMonacoEditor?.layout();
    };
    const onWindowResize = (): void => {
        // Throttle via rAF: resize fires continuously on mobile; Monaco editor layout()
        // and menu repositioning are expensive synchronous reflows — coalesce to one pass per frame.
        // JSDOM (and some test polyfills) may omit requestAnimationFrame — fall through sync.
        if (typeof window.requestAnimationFrame !== 'function') {
            applyWindowResizeLayout();
            return;
        }
        if (resizeRaf) {
            return;
        }
        resizeRaf = window.requestAnimationFrame(() => {
            applyWindowResizeLayout();
        });
    };
    window.addEventListener('resize', onWindowResize);
    disposables.push(Disposable.create(() => {
        window.removeEventListener('resize', onWindowResize);
        if (resizeRaf) {
            window.cancelAnimationFrame(resizeRaf);
        }
    }));

    renderEmptyPreview();
    void ensureChildren(state.rootUri).then(async children => {
        await renderTree();
        if (!state.selected) {
            const readme = findTranscriptReadmeEntry(children);
            if (readme) {
                await loadPreview(readme);
            }
        }
    });

    const attachMoreActionsHost = (host: HTMLElement | undefined): void => {
        closeMoreMenu();
        moreBtn.classList.toggle('theia-mobile-transcript-files-more--header', Boolean(host));
        if (host) {
            if (moreBtn.parentElement !== host) {
                host.replaceChildren(moreBtn);
            }
            return;
        }
        if (moreBtn.parentElement !== previewActions) {
            previewActions.append(moreBtn);
        }
    };

    const attachViewModeSwitchHost = (host: HTMLElement | undefined): void => {
        viewModeSwitch.classList.toggle('theia-mobile-transcript-files-view-mode-switch--header', Boolean(host));
        if (host) {
            if (viewModeSwitch.parentElement !== host) {
                host.replaceChildren(viewModeSwitch);
            }
            return;
        }
        // Restore into the preview header (before the actions).
        if (viewModeSwitch.parentElement !== previewHeader) {
            if (canShowChanges) {
                previewHeader.insertBefore(viewModeSwitch, previewActions);
            }
        }
    };

    const attachPreviewHeaderHost = (host: HTMLElement | undefined): void => {
        previewHeaderHost = host;
        previewHeader.classList.toggle('theia-mobile-execution-surface-sidebar-preview-header', Boolean(host));
        if (host) {
            syncAttachedPreviewHeader();
            return;
        }
        changesHeader.remove();
        if (previewHeader.parentElement !== previewPane) {
            previewPane.insertBefore(previewHeader, previewBody);
        }
    };

    const attachChangesHeaderActionHost = (host: HTMLElement | undefined): void => {
        if (changesHeaderActionHost) {
            changesHeaderActionHost.classList.remove('theia-mobile-transcript-history-toggle-host--header');
            changesHeaderActionHost.remove();
        }
        changesHeaderActionHost = host;
        if (!host) {
            return;
        }
        host.classList.add('theia-mobile-transcript-history-toggle-host--header');
        syncChangesHeaderActionHost();
        const externalHeader = previewHeaderHost ?? document.querySelector<HTMLElement>(
            '.theia-mobile-execution-surface-sidebar[data-surface="files"] .theia-mobile-execution-surface-sidebar-header',
        );
        const close = externalHeader?.querySelector<HTMLElement>('.theia-mobile-execution-surface-sidebar-close');
        if (externalHeader) {
            externalHeader.insertBefore(host, close ?? null);
        } else {
            changesHeader.append(host);
        }
    };

    disposables.push(Disposable.create(() => {
        clearPreviewSaveTimer();
        void savePreviewText();
        disposePreviewMonacoEditor();
        state.previewRequestId++;
        if (moreBtn.parentElement && moreBtn.parentElement !== previewActions) {
            moreBtn.remove();
        }
        services.unmountChangesView?.();
        if (viewModeSwitch.parentElement && viewModeSwitch.parentElement !== previewHeader) {
            viewModeSwitch.remove();
        }
        root.remove();
    }));

    const revealFilePath = async (filePath: string): Promise<void> => {
        const trimmed = filePath.trim();
        if (!trimmed) {
            return;
        }
        let resourcePath: string;
        let relativePath: string;
        if (/^file:/i.test(trimmed)) {
            resourcePath = trimmed;
            relativePath = services.relativePathForResource(resourcePath, state.rootUri);
        } else if (trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
            resourcePath = trimmed.startsWith('/')
                ? new URI(`file://${trimmed}`).toString()
                : new URI(trimmed.replace(/\\/g, '/')).toString();
            relativePath = services.relativePathForResource(resourcePath, state.rootUri);
            if (relativePath.startsWith('..')) {
                relativePath = trimmed.replace(/\\/g, '/').split('/').filter(Boolean).join('/');
            }
        } else {
            relativePath = trimmed.replace(/^\.?\//, '');
            resourcePath = new URI(state.rootUri).resolve(relativePath).toString();
        }
        const parts = relativePath.split('/').filter(Boolean);
        await treeRefresh.flushNow();
        state.expanded.add(state.rootUri);
        await ensureChildren(state.rootUri);
        for (let index = 1; index < parts.length; index++) {
            const parentRelative = parts.slice(0, index).join('/');
            const parentUri = new URI(state.rootUri).resolve(parentRelative).toString();
            state.expanded.add(parentUri);
            await ensureChildren(parentUri);
        }
        const name = parts[parts.length - 1] ?? relativePath;
        state.filter = '';
        filterInput.value = '';
        await loadPreview({
            name,
            resourcePath,
            relativePath,
            isDirectory: false,
        });
    };

    const restoreFilesLayout = (): void => {
        root.classList.remove('theia-mod-files-view-changes');
        layout.hidden = false;
        changesHost.hidden = true;
        relayoutVisibleFilesTree();
        treeRefresh.resume();
    };

    const applyViewMode = (mode: TranscriptFilesViewMode): void => {
        if (state.viewMode === mode) {
            if (mode === 'files' && (layout.hidden || root.classList.contains('theia-mod-files-view-changes'))) {
                restoreFilesLayout();
            }
            return;
        }
        state.viewMode = mode;
        writeStoredTranscriptFilesViewMode(mode);
        clearPendingTranscriptFilesViewMode();
        filesModeBtn.setAttribute('aria-selected', mode === 'files' ? 'true' : 'false');
        changesModeBtn.setAttribute('aria-selected', mode === 'changes' ? 'true' : 'false');
        root.classList.toggle('theia-mod-files-view-changes', mode === 'changes');
        // The switch is in the Work Hub header — hide the entire file layout
        // in changes mode and let the changes host fill the space.
        layout.hidden = mode === 'changes';
        changesHost.hidden = mode !== 'changes';
        syncChangesHeaderActionHost();
        syncAttachedPreviewHeader();
        if (mode === 'changes') {
            if (!state.changesMounted) {
                state.changesMounted = true;
                void services.mountChangesView?.(changesHost);
            }
            closeAllMenus();
        } else {
            services.unmountChangesView?.();
            state.changesMounted = false;
            restoreFilesLayout();
        }
    };

    filesModeBtn.addEventListener('click', () => applyViewMode('files'));
    changesModeBtn.addEventListener('click', () => applyViewMode('changes'));

    // Consume a pending view-mode flag (set when 'review' tab is redirected to 'files').
    const pendingMode = readPendingTranscriptFilesViewMode();
    if (pendingMode) {
        clearPendingTranscriptFilesViewMode();
        if (pendingMode === 'changes' && canShowChanges) {
            state.viewMode = 'changes';
            writeStoredTranscriptFilesViewMode('changes');
            filesModeBtn.setAttribute('aria-selected', 'false');
            changesModeBtn.setAttribute('aria-selected', 'true');
            root.classList.add('theia-mod-files-view-changes');
            layout.hidden = true;
            changesHost.hidden = false;
            state.changesMounted = true;
            void services.mountChangesView?.(changesHost);
        }
    } else if (state.viewMode === 'changes' && canShowChanges) {
        // Restored from sessionStorage — mount changes view on initial render.
        state.changesMounted = true;
        void services.mountChangesView?.(changesHost);
    } else if (state.viewMode === 'changes' && !canShowChanges) {
        // Changes not available for this workspace — fall back to files.
        state.viewMode = 'files';
        writeStoredTranscriptFilesViewMode('files');
        filesModeBtn.setAttribute('aria-selected', 'true');
        changesModeBtn.setAttribute('aria-selected', 'false');
        root.classList.remove('theia-mod-files-view-changes');
        layout.hidden = false;
        changesHost.hidden = true;
    }

    const setViewMode = (mode: TranscriptFilesViewMode): void => {
        if (!canShowChanges && mode === 'changes') {
            return;
        }
        applyViewMode(mode);
    };

    const viewMode = (): TranscriptFilesViewMode => state.viewMode;

    const refreshIfEmpty = (): void => {
        treeRefresh.resume();
        if (state.loadingPaths.has(state.rootUri)) {
            return;
        }
        const rootChildren = state.childrenByPath.get(state.rootUri);
        if (rootChildren && rootChildren.length > 0 && state.failedPaths.size === 0) {
            return;
        }
        rootRetryCount = 0;
        state.childrenByPath.clear();
        state.failedPaths.clear();
        void renderTree();
    };

    return {
        root,
        dispose: disposables,
        revealFilePath,
        attachMoreActionsHost,
        attachViewModeSwitchHost,
        attachPreviewHeaderHost,
        attachChangesHeaderActionHost,
        setViewMode,
        viewMode,
        refreshIfEmpty,
    };
}
