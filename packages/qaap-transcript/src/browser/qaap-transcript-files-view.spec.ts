// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import {
    clampTranscriptFilesTreeSize,
    defaultTranscriptFilesTreePosition,
    filterTranscriptFileTreeEntries,
    findTranscriptReadmeEntry,
    isTranscriptFilesTreeStacked,
    isTranscriptPreviewableTextFile,
    looksLikeTranscriptBinaryText,
    mountTranscriptFilesView,
    resolveTranscriptFilesTreePosition,
    resolveTranscriptFilesTreeVisible,
    shouldSkipTranscriptFilesDirectory,
    transcriptFileIconClass,
    writeStoredTranscriptFilesTreePosition,
    type TranscriptFileTreeEntry,
    type TranscriptFilesViewServices,
} from './qaap-transcript-files-view';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('qaap-transcript-files-view', () => {

    useSuiteJSDOM();

    it('hides Files/Changes labels on narrow or coarse pointers', () => {
        const cssPath = path.join(__dirname, '..', '..', '..', 'qaap-work-hub', 'src', 'browser', 'style', 'mobile-workbench-conversation.css');
        const css = fs.readFileSync(cssPath, 'utf8');
        expect(css).to.match(/@media \(max-width: 767px\),\s*\(pointer: coarse\)[\s\S]*?\.theia-mobile-transcript-files-view-mode-btn-label\s*\{\s*display:\s*none;/);
    });

    const entry = (name: string, relativePath: string, isDirectory = false): TranscriptFileTreeEntry => ({
        name,
        resourcePath: `file:///repo/${relativePath}`,
        relativePath,
        isDirectory,
    });

    it('skips heavy workspace directories', () => {
        expect(shouldSkipTranscriptFilesDirectory('node_modules')).to.be.true;
        expect(shouldSkipTranscriptFilesDirectory('src')).to.be.false;
    });

    it('filters files by name or relative path', () => {
        const entries = [
            entry('README.md', 'README.md'),
            entry('index.ts', 'src/index.ts'),
            entry('styles.css', 'src/styles.css'),
        ];
        expect(filterTranscriptFileTreeEntries(entries, 'readme')).to.deep.equal([entries[0]]);
        expect(filterTranscriptFileTreeEntries(entries, 'src/')).to.deep.equal([entries[1], entries[2]]);
    });

    it('maps common extensions to codicons', () => {
        // package.json gets the dedicated JSON codicon (special filename)
        expect(transcriptFileIconClass('package.json')).to.equal('codicon-json');
        expect(transcriptFileIconClass('README.md')).to.equal('codicon-markdown');
        expect(transcriptFileIconClass('src/index.ts')).to.equal('codicon-file-code');
    });

    it('detects previewable text files', () => {
        expect(isTranscriptPreviewableTextFile('README.md')).to.be.true;
        expect(isTranscriptPreviewableTextFile('image.png')).to.be.false;
    });

    it('previews every text file, not a fixed extension list: extensionless, dotfiles and uncommon types', () => {
        for (const file of ['Dockerfile', 'Makefile', 'LICENSE', '.gitignore', '.env.example', 'manifest.webmanifest',
            'src/App.vue', 'db/schema.sql', 'package-lock.lock', 'data/rows.csv', 'prisma/schema.prisma']) {
            expect(isTranscriptPreviewableTextFile(file), file).to.be.true;
        }
        for (const file of ['logo.PNG', 'font.woff2', 'bundle.zip', 'doc.pdf', 'app.wasm']) {
            expect(isTranscriptPreviewableTextFile(file), file).to.be.false;
        }
    });

    it('spots binary content that slipped past the extension check', () => {
        expect(looksLikeTranscriptBinaryText('plain text\nsecond line')).to.be.false;
        expect(looksLikeTranscriptBinaryText('PK\u0003\u0004\u0000\u0000binary')).to.be.true;
    });

    it('defaults tree position by viewport width', () => {
        expect(defaultTranscriptFilesTreePosition(1024)).to.equal('side');
        expect(defaultTranscriptFilesTreePosition(480)).to.equal('bottom');
    });

    it('does not reuse an old desktop split preference on a narrow viewport', () => {
        window.localStorage.removeItem('qaap.transcriptFiles.treePosition.narrow');
        window.localStorage.removeItem('qaap.transcriptFiles.treePosition.wide');
        window.localStorage.setItem('qaap.transcriptFiles.treePosition', 'side');

        expect(resolveTranscriptFilesTreePosition(480)).to.equal('bottom');
        expect(resolveTranscriptFilesTreePosition(1024)).to.equal('side');

        window.localStorage.removeItem('qaap.transcriptFiles.treePosition');
    });

    it('resolves stacked layout from tree position', () => {
        expect(isTranscriptFilesTreeStacked('bottom')).to.be.true;
        expect(isTranscriptFilesTreeStacked('side')).to.be.false;
    });

    describe('clampTranscriptFilesTreeSize', () => {
        it('never returns less than the minimum pane size', () => {
            expect(clampTranscriptFilesTreeSize(150, 200, 1000)).to.equal(120);
            expect(clampTranscriptFilesTreeSize(150, 5000, 1000)).to.equal(120);
        });

        it('never returns more than maxRatio of the layout size', () => {
            // layout = 1000 → max = 0.78 * 1000 = 780
            expect(clampTranscriptFilesTreeSize(150, -1000, 1000)).to.equal(780);
        });

        it('tracks startSize - delta within bounds', () => {
            expect(clampTranscriptFilesTreeSize(300, 50, 1000)).to.equal(250);
            expect(clampTranscriptFilesTreeSize(300, -50, 1000)).to.equal(350);
        });
    });

    it('writes the narrow-scoped key when persisting a position at a narrow viewport', () => {
        window.localStorage.removeItem('qaap.transcriptFiles.treePosition.narrow');
        writeStoredTranscriptFilesTreePosition('bottom', 480);
        expect(window.localStorage.getItem('qaap.transcriptFiles.treePosition.narrow')).to.equal('bottom');
        window.localStorage.removeItem('qaap.transcriptFiles.treePosition.narrow');
    });

    it('keeps the Files layout contract in CSS: side tree on the left, side/bottom tree borders', () => {
        const cssPath = path.join(__dirname, '..', '..', '..', 'qaap-work-hub', 'src', 'browser', 'style', 'mobile-workbench-conversation.css');
        const css = fs.readFileSync(cssPath, 'utf8');
        // tree | handle | preview: the side tree opens on the left of the preview.
        expect(css).to.include('minmax(120px, var(--qaap-files-tree-width, 38%)) 5px minmax(0, 1fr)');
        expect(css).to.match(/\.theia-mobile-transcript-files-layout\.theia-mod-tree-side\s*>\s*\.theia-mobile-transcript-files-tree\s*\{\s*order:\s*-2;\s*border-right:/);
        expect(css).to.match(/\.theia-mobile-transcript-files-layout\.theia-mod-tree-bottom\s*>\s*\.theia-mobile-transcript-files-tree\s*\{\s*border-top:/);
    });

    it('defaults file tree to visible', () => {
        expect(resolveTranscriptFilesTreeVisible()).to.be.true;
    });

    it('finds README at workspace root by known names', () => {
        const entries = [
            entry('package.json', 'package.json'),
            entry('README.md', 'README.md'),
            entry('src', 'src', true),
        ];
        expect(findTranscriptReadmeEntry(entries)?.name).to.equal('README.md');
    });

    it('falls back to readme* files when no exact candidate matches', () => {
        const entries = [
            entry('readme.txt', 'readme.txt'),
            entry('index.ts', 'index.ts'),
        ];
        expect(findTranscriptReadmeEntry(entries)?.name).to.equal('readme.txt');
    });

    it('ignores directories when searching for README', () => {
        const entries = [entry('readme', 'readme', true)];
        expect(findTranscriptReadmeEntry(entries)).to.be.undefined;
    });

    describe('mountTranscriptFilesView tree toggle', () => {
        let disableJSDOM: (() => void) | undefined;

        before(() => {
            disableJSDOM = enableJSDOM();
        });

        after(() => {
            disableJSDOM?.();
            disableJSDOM = undefined;
        });

        beforeEach(() => {
            disableJSDOM?.();
            disableJSDOM = enableJSDOM();
            if (typeof PointerEvent === 'undefined') {
                class PointerEventPolyfill extends MouseEvent {
                    constructor(type: string, params: MouseEventInit = {}) {
                        super(type, params);
                    }
                }
                (globalThis as typeof globalThis & { PointerEvent: typeof PointerEvent }).PointerEvent =
                    PointerEventPolyfill as unknown as typeof PointerEvent;
            }
            document.body.innerHTML = '';
            try {
                window.localStorage.removeItem('qaap.transcriptFiles.treeVisible');
                window.sessionStorage.removeItem('qaap.transcriptFiles.viewMode');
                window.sessionStorage.removeItem('qaap.transcriptFiles.pendingViewMode');
            } catch {
                /* session-only */
            }
        });

        const createServices = (): TranscriptFilesViewServices => ({
            resolveRootUri: () => 'file:///repo',
            listDirectory: async () => [],
            relativePathForResource: (_resourcePath, rootUri) => _resourcePath.slice(`${rootUri}/`.length),
            readFile: async () => '',
            localize: (_key, defaultValue) => defaultValue,
        });

        it('mounts the file tree below the preview on mobile despite a legacy desktop preference', () => {
            const originalInnerWidth = window.innerWidth;
            const host = document.createElement('div');
            document.body.append(host);
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 480 });
            window.localStorage.removeItem('qaap.transcriptFiles.treePosition.narrow');
            window.localStorage.removeItem('qaap.transcriptFiles.treePosition.wide');
            window.localStorage.setItem('qaap.transcriptFiles.treePosition', 'side');

            const mount = mountTranscriptFilesView(host, '/repo', createServices());
            try {
                const layout = host.querySelector('.theia-mobile-transcript-files-layout');
                expect(layout?.classList.contains('theia-mod-tree-bottom')).to.be.true;
                expect(layout?.classList.contains('theia-mod-tree-side')).to.be.false;
            } finally {
                mount.dispose.dispose();
                window.localStorage.removeItem('qaap.transcriptFiles.treePosition');
                Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
            }
        });

        it('mounts the file tree beside the preview on a wide viewport', () => {
            const originalInnerWidth = window.innerWidth;
            const host = document.createElement('div');
            document.body.append(host);
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
            window.localStorage.removeItem('qaap.transcriptFiles.treePosition.narrow');
            window.localStorage.removeItem('qaap.transcriptFiles.treePosition.wide');

            const mount = mountTranscriptFilesView(host, '/repo', createServices());
            try {
                const layout = host.querySelector('.theia-mobile-transcript-files-layout');
                expect(layout?.classList.contains('theia-mod-tree-side')).to.be.true;
                expect(layout?.classList.contains('theia-mod-tree-bottom')).to.be.false;
            } finally {
                mount.dispose.dispose();
                Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
            }
        });

        it('re-resolves tree position on resize across the narrow/wide breakpoint without persisting', () => {
            const originalInnerWidth = window.innerWidth;
            const host = document.createElement('div');
            document.body.append(host);
            window.localStorage.removeItem('qaap.transcriptFiles.treePosition.narrow');
            window.localStorage.removeItem('qaap.transcriptFiles.treePosition.wide');
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });

            const mount = mountTranscriptFilesView(host, '/repo', createServices());
            try {
                const layout = host.querySelector('.theia-mobile-transcript-files-layout');
                expect(layout?.classList.contains('theia-mod-tree-side')).to.be.true;

                Object.defineProperty(window, 'innerWidth', { configurable: true, value: 480 });
                // Prefer `window.Event` — jsdom rejects cross-realm `Event` on `dispatchEvent`.
                // `onWindowResize` falls back to sync layout when rAF is missing (common in jsdom).
                window.dispatchEvent(new window.Event('resize'));

                expect(layout?.classList.contains('theia-mod-tree-bottom')).to.be.true;
                // Resize only re-resolves visually — it must not write the scoped storage.
                expect(window.localStorage.getItem('qaap.transcriptFiles.treePosition.narrow')).to.be.null;
            } finally {
                mount.dispose.dispose();
                window.localStorage.removeItem('qaap.transcriptFiles.treePosition.narrow');
                window.localStorage.removeItem('qaap.transcriptFiles.treePosition.wide');
                Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
            }
        });

        it('keeps the preview | split-handle | tree DOM order (no reordering)', () => {
            const host = document.createElement('div');
            document.body.append(host);
            const mount = mountTranscriptFilesView(host, '/repo', createServices());

            try {
                const layout = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-layout');
                const children = layout ? Array.from(layout.children) : [];
                expect(children.map(child => child.className)).to.deep.equal([
                    'theia-mobile-transcript-files-preview',
                    'theia-mobile-transcript-files-split-handle',
                    'theia-mobile-transcript-files-tree',
                ]);
            } finally {
                mount.dispose.dispose();
            }
        });

        it('omits preview breadcrumb; keeps lock and toolbar actions left-aligned', () => {
            const host = document.createElement('div');
            document.body.append(host);
            mountTranscriptFilesView(host, '/repo', createServices());

            expect(host.querySelector('.theia-mobile-transcript-files-breadcrumb')).to.be.null;
            const header = host.querySelector('.theia-mobile-transcript-files-preview-header');
            const actions = host.querySelector('.theia-mobile-transcript-files-preview-actions');
            const fileBreadcrumb = host.querySelector('.theia-mobile-transcript-files-file-breadcrumb');
            expect(header).to.exist;
            expect(actions).to.exist;
            // The tree toggle leads the header, then the file breadcrumb (icon + name), then the actions.
            const treeToggle = host.querySelector('.theia-mobile-transcript-files-tree-toggle');
            expect(fileBreadcrumb).to.exist;
            expect(treeToggle).to.exist;
            expect(header?.firstElementChild).to.equal(treeToggle);
            expect(treeToggle?.nextElementSibling).to.equal(fileBreadcrumb);
            expect(actions?.contains(treeToggle ?? null)).to.be.false;
            expect(host.querySelector('.theia-mobile-transcript-files-preview-actions .theia-mobile-transcript-files-edit-toggle.codicon-lock')).to.exist;
            // ⋯ defaults to preview actions until Work Hub relocates it via attachMoreActionsHost.
            expect(host.querySelector('.theia-mobile-transcript-files-preview-actions .theia-mobile-transcript-files-more')).to.exist;
        });

        it('shows the open file\'s full location in the header breadcrumb: project › folders › file', async () => {
            const host = document.createElement('div');
            document.body.append(host);
            const mount = mountTranscriptFilesView(host, '/repo', createServices());
            try {
                await mount.revealFilePath?.('legacy-mvp/app.html');
                const segments = [...host.querySelectorAll('.theia-mobile-transcript-files-file-breadcrumb-segment')]
                    .map(segment => segment.textContent);
                expect(segments).to.deep.equal(['repo', 'legacy-mvp']);
                expect(host.querySelectorAll('.theia-mobile-transcript-files-file-breadcrumb-separator')).to.have.lengthOf(2);
                expect(host.querySelector('.theia-mobile-transcript-files-file-breadcrumb-label')?.textContent).to.equal('app.html');
            } finally {
                mount.dispose.dispose();
            }
        });

        it('right-clicking the header breadcrumb offers Copy path / Copy relative path for the open file', async () => {
            const host = document.createElement('div');
            document.body.append(host);
            const copied: string[] = [];
            const clipboard = { writeText: async (value: string) => { copied.push(value); } };
            for (const nav of new Set([window.navigator, (globalThis as { navigator?: Navigator }).navigator])) {
                if (nav) {
                    Object.defineProperty(nav, 'clipboard', { configurable: true, value: clipboard });
                }
            }
            const mount = mountTranscriptFilesView(host, '/repo', createServices());
            try {
                await mount.revealFilePath?.('legacy-mvp/app.html');
                const crumb = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-file-breadcrumb')!;
                crumb.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 20 }));
                const menu = document.querySelector<HTMLElement>('.theia-mobile-transcript-files-path-menu');
                expect(menu?.hidden).to.equal(false);
                const items = [...menu!.querySelectorAll<HTMLButtonElement>('.theia-mobile-transcript-files-menu-item')];
                expect(items.map(item => item.textContent)).to.deep.equal(['Copy path', 'Copy relative path']);

                items[1].click();
                await new Promise(resolve => setTimeout(resolve, 0));
                expect(copied).to.deep.equal(['legacy-mvp/app.html']);
                expect(menu!.isConnected).to.equal(false);

                crumb.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
                document.querySelectorAll<HTMLButtonElement>('.theia-mobile-transcript-files-path-menu .theia-mobile-transcript-files-menu-item')[0].click();
                await new Promise(resolve => setTimeout(resolve, 0));
                // Native separators: the absolute path is what the OS shell expects (backslashes on Windows).
                expect(copied[1]).to.equal(path.normalize('/repo/legacy-mvp/app.html'));
            } finally {
                mount.dispose.dispose();
            }
        });

        it('shows the text at once and never a blank pane while (or if) the Monaco viewer is slow', async () => {
            const host = document.createElement('div');
            document.body.append(host);
            let resolveEditor: (() => void) | undefined;
            const mount = mountTranscriptFilesView(host, '/repo', {
                ...createServices(),
                readFile: async () => 'const answer = 42;',
                // Never resolves on its own: the code view must already show the text.
                createMonacoPreviewEditor: () => new Promise(resolve => { resolveEditor = () => resolve(undefined); }),
            });
            try {
                await mount.revealFilePath?.('src/answer.ts');
                const body = host.querySelector('.theia-mobile-transcript-files-preview-body')!;
                expect(body.querySelector('.theia-mobile-transcript-files-loading')).to.equal(null);
                expect(body.textContent).to.contain('const answer = 42;');
                expect(body.querySelector<HTMLElement>('.theia-mobile-transcript-files-monaco-host')?.hidden).to.equal(true);
                resolveEditor?.();
                await new Promise(resolve => setTimeout(resolve, 0));
                // Monaco gave nothing back: the text stays, the pending host goes.
                expect(body.textContent).to.contain('const answer = 42;');
                expect(body.querySelector('.theia-mobile-transcript-files-monaco-host')).to.equal(null);
            } finally {
                mount.dispose.dispose();
            }
        });

        it('re-opens a recently read file instantly from the cache, and turns a failed read into Retry', async () => {
            const host = document.createElement('div');
            document.body.append(host);
            let mode: 'fail' | 'ok' | 'hang' = 'fail';
            const mount = mountTranscriptFilesView(host, '/repo', {
                ...createServices(),
                readFile: resourcePath => {
                    if (mode === 'fail') {
                        return Promise.reject(new Error('connection dropped'));
                    }
                    if (mode === 'hang') {
                        return new Promise<string>(() => undefined);
                    }
                    return Promise.resolve(`text of ${resourcePath.split('/').pop()}`);
                },
            });
            const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 10));
            try {
                await mount.revealFilePath?.('a.txt');
                const body = host.querySelector('.theia-mobile-transcript-files-preview-body')!;
                const retry = body.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-retry');
                expect(body.querySelector('.theia-mobile-transcript-files-error')).to.exist;
                expect(retry, 'a failed read offers Retry').to.exist;

                mode = 'ok';
                retry!.click();
                await tick();
                expect(body.textContent).to.contain('text of a.txt');

                await mount.revealFilePath?.('b.txt');
                expect(body.textContent).to.contain('text of b.txt');

                // The backend stops answering: a.txt still opens at once from the cache, no Loading.
                mode = 'hang';
                void mount.revealFilePath?.('a.txt');
                await tick();
                expect(body.querySelector('.theia-mobile-transcript-files-loading')).to.equal(null);
                expect(body.textContent).to.contain('text of a.txt');
            } finally {
                mount.dispose.dispose();
            }
        });

        it('previews an image inline from its bytes, and offers Find in file only where Monaco is mounted', async () => {
            const originalCreate = URL.createObjectURL;
            const originalRevoke = URL.revokeObjectURL;
            const revoked: string[] = [];
            URL.createObjectURL = () => 'blob:qaap-test-image';
            URL.revokeObjectURL = (url: string) => { revoked.push(url); };
            const host = document.createElement('div');
            document.body.append(host);
            const searched: string[] = [];
            const revealed: number[] = [];
            let emitMatches: ((count: number) => void) | undefined;
            const mount = mountTranscriptFilesView(host, '/repo', {
                ...createServices(),
                readFile: async () => 'const a = 1;',
                readFileBytes: async () => new Uint8Array([137, 80, 78, 71]),
                createMonacoPreviewEditor: async () => ({
                    readOnly: true,
                    getText: () => 'const a = 1;',
                    focus: () => undefined,
                    layout: () => undefined,
                    save: async () => undefined,
                    dispose: () => undefined,
                    onDidChangeContent: () => ({ dispose: () => undefined }),
                    search: (query: string) => { searched.push(query); return query ? 3 : 0; },
                    revealMatch: (index: number) => { revealed.push(index); },
                    onDidChangeSearchMatches: (listener: (count: number) => void) => {
                        emitMatches = listener;
                        return { dispose: () => { emitMatches = undefined; } };
                    },
                }),
            });
            try {
                const findBtn = host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-find')!;
                await mount.revealFilePath?.('assets/logo.png');
                const image = host.querySelector<HTMLImageElement>('.theia-mobile-transcript-files-image-preview img');
                expect(image?.getAttribute('src')).to.equal('blob:qaap-test-image');
                expect(findBtn.disabled, 'no find widget on an image').to.equal(true);

                await mount.revealFilePath?.('src/a.ts');
                await new Promise(resolve => setTimeout(resolve, 0));
                expect(revoked, 'the image URL is released when another file opens').to.include('blob:qaap-test-image');
                expect(findBtn.disabled).to.equal(false);
                findBtn.click();
                const bar = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-findbar')!;
                const input = bar.querySelector<HTMLInputElement>('input')!;
                expect(bar.hidden).to.equal(false);
                input.value = 'const';
                input.dispatchEvent(new window.Event('input'));
                expect(searched).to.deep.equal(['const']);
                expect(bar.querySelector('.theia-mobile-transcript-files-findbar-count')?.textContent).to.equal('1/3');
                input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
                input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
                expect(revealed).to.deep.equal([0, 1, 0]);
                // An edit under the open search: the count follows, the selection does not jump.
                emitMatches?.(5);
                expect(bar.querySelector('.theia-mobile-transcript-files-findbar-count')?.textContent).to.equal('1/5');
                expect(revealed).to.deep.equal([0, 1, 0]);
                input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
                expect(bar.hidden).to.equal(true);
                expect(searched[searched.length - 1]).to.equal('');
            } finally {
                mount.dispose.dispose();
                URL.createObjectURL = originalCreate;
                URL.revokeObjectURL = originalRevoke;
            }
        });

        it('toggles the tree between all files and only the files git marks as changed', async () => {
            const tree: Record<string, Array<{ name: string; isDirectory: boolean }>> = {
                'file:///repo': [
                    { name: 'src', isDirectory: true },
                    { name: 'docs', isDirectory: true },
                    { name: 'README.md', isDirectory: false },
                ],
                'file:///repo/src': [
                    { name: 'a.ts', isDirectory: false },
                    { name: 'b.ts', isDirectory: false },
                ],
                'file:///repo/docs': [{ name: 'guide.md', isDirectory: false }],
            };
            const host = document.createElement('div');
            document.body.append(host);
            const mount = mountTranscriptFilesView(host, '/repo', {
                ...createServices(),
                listDirectory: async resourcePath => (tree[resourcePath] ?? []).map(child => ({
                    name: child.name,
                    resourcePath: `${resourcePath}/${child.name}`,
                    relativePath: child.name,
                    isDirectory: child.isDirectory,
                })),
                getFileDecoration: resourcePath => resourcePath === 'file:///repo/src/a.ts'
                    ? { letter: 'M', color: 'orange' }
                    : resourcePath === 'file:///repo/src' ? { color: 'orange' } : undefined,
            });
            const labels = (): string[] => [...host.querySelectorAll('.theia-mobile-transcript-files-label')].map(label => label.textContent ?? '');
            const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20));
            try {
                await settle();
                expect(labels()).to.include.members(['src', 'docs', 'README.md']);
                expect(host.querySelector('.theia-mobile-transcript-files-tree-header-name')?.textContent).to.equal('repo');

                const toggle = host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-changed-only')!;
                expect(toggle.hidden).to.equal(false);
                toggle.click();
                await settle();
                // Only the changed file, inside its folder, opened automatically.
                expect(labels()).to.deep.equal(['src', 'a.ts']);
                expect(toggle.getAttribute('aria-pressed')).to.equal('true');

                toggle.click();
                await settle();
                expect(labels()).to.include.members(['src', 'docs', 'README.md']);
                expect(labels()).to.not.include('a.ts');
            } finally {
                mount.dispose.dispose();
            }
        });

        it('hides the changed-only toggle when there is no SCM decoration source', () => {
            const host = document.createElement('div');
            document.body.append(host);
            const mount = mountTranscriptFilesView(host, '/repo', createServices());
            try {
                expect(host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-changed-only')?.hidden).to.equal(true);
                expect(host.querySelector('.theia-mobile-transcript-files-tree-refresh')).to.exist;
            } finally {
                mount.dispose.dispose();
            }
        });

        it('exposes file tree toggle in the preview header, not overflow menu', () => {
            const host = document.createElement('div');
            document.body.append(host);
            mountTranscriptFilesView(host, '/repo', createServices());

            const treeToggle = host.querySelector('.theia-mobile-transcript-files-tree-toggle');
            expect(treeToggle).to.exist;
            expect(treeToggle?.querySelector('svg')).to.exist;
            expect(treeToggle?.getAttribute('aria-pressed')).to.equal('true');
            expect(treeToggle?.getAttribute('aria-label')).to.equal('Hide file tree');

            const moreBtn = host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-more');
            moreBtn?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            const overflowMenu = document.querySelector('.theia-mobile-transcript-files-menu:not(.theia-mod-create)');
            expect(overflowMenu).to.exist;
            expect(overflowMenu?.textContent ?? '').to.not.include('Show file tree');
            expect(overflowMenu?.textContent ?? '').to.not.include('Hide file tree');
            expect(overflowMenu?.querySelector('svg path[d^="M20 17a2"]')).to.be.null;
        });

        it('relocates more-actions button to an external Work Hub header host', () => {
            const host = document.createElement('div');
            document.body.append(host);
            const headerHost = document.createElement('div');
            document.body.append(headerHost);
            const mount = mountTranscriptFilesView(host, '/repo', createServices());

            expect(mount.attachMoreActionsHost).to.be.a('function');
            mount.attachMoreActionsHost?.(headerHost);

            expect(headerHost.querySelector('.theia-mobile-transcript-files-more')).to.exist;
            expect(headerHost.querySelector('.theia-mobile-transcript-files-more--header')).to.exist;
            expect(host.querySelector('.theia-mobile-transcript-files-preview-actions .theia-mobile-transcript-files-more')).to.be.null;

            const moreBtn = headerHost.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-more');
            moreBtn?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            expect(document.querySelector('.theia-mobile-transcript-files-menu:not(.theia-mod-create)')).to.exist;

            mount.attachMoreActionsHost?.(undefined);
            expect(host.querySelector('.theia-mobile-transcript-files-preview-actions .theia-mobile-transcript-files-more')).to.exist;
            expect(headerHost.querySelector('.theia-mobile-transcript-files-more')).to.be.null;
        });

        it('re-lists a root that failed on the first load when re-attached', async () => {
            const host = document.createElement('div');
            document.body.append(host);
            let fail = true;
            const mount = mountTranscriptFilesView(host, '/repo', {
                ...createServices(),
                listDirectory: async () => {
                    if (fail) {
                        throw new Error('workspace not ready');
                    }
                    return [{ name: 'index.ts', resourcePath: 'file:///repo/index.ts', relativePath: 'index.ts', isDirectory: false }];
                },
            });
            const settle = async (): Promise<void> => {
                for (let i = 0; i < 10; i++) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
            };
            try {
                await settle();
                expect(host.querySelector('.theia-mobile-transcript-files-row')).to.be.null;
                expect(host.querySelector('.theia-mobile-transcript-files-tree-empty')?.textContent).to.contain('Could not load files');

                fail = false;
                mount.refreshIfEmpty?.();
                await settle();
                expect(host.querySelectorAll('.theia-mobile-transcript-files-row').length).to.equal(1);
            } finally {
                mount.dispose.dispose();
            }
        });

        it('switches the drawer header from the selected file to Changes', () => {
            const host = document.createElement('div');
            document.body.append(host);
            const headerHost = document.createElement('header');
            document.body.append(headerHost);
            const mount = mountTranscriptFilesView(host, '/repo', {
                ...createServices(),
                canShowChanges: true,
                mountChangesView: async () => undefined,
                unmountChangesView: () => undefined,
            });

            try {
                mount.attachPreviewHeaderHost?.(headerHost);
                expect(headerHost.querySelector('.theia-mobile-transcript-files-preview-header')).to.exist;
                expect(headerHost.querySelector('.theia-mobile-transcript-files-changes-header')).to.be.null;

                mount.setViewMode?.('changes');
                expect(headerHost.querySelector('.theia-mobile-transcript-files-preview-header')).to.be.null;
                expect(headerHost.querySelector('.theia-mobile-transcript-files-changes-header')?.textContent).to.equal('Changes');

                const historyHost = document.createElement('div');
                mount.attachChangesHeaderActionHost?.(historyHost);
                expect(headerHost.lastElementChild).to.equal(historyHost);
                expect(headerHost.querySelector('.theia-mobile-transcript-files-changes-header')?.lastElementChild).to.not.equal(historyHost);
                expect(historyHost.classList.contains('theia-mobile-transcript-history-toggle-host--header')).to.be.true;
                expect(historyHost.hidden).to.be.false;

                mount.setViewMode?.('files');
                expect(headerHost.querySelector('.theia-mobile-transcript-files-preview-header')).to.exist;
                expect(headerHost.querySelector('.theia-mobile-transcript-files-changes-header')).to.be.null;
                expect(historyHost.parentElement).to.equal(headerHost);
                expect(historyHost.hidden).to.be.true;

                mount.setViewMode?.('changes');
                expect(historyHost.hidden).to.be.false;

                mount.attachPreviewHeaderHost?.(undefined);
                expect(host.querySelector('.theia-mobile-transcript-files-preview-header')).to.exist;
            } finally {
                mount.dispose.dispose();
            }
        });

        it('toggles file tree visibility from the toolbar button', () => {
            const host = document.createElement('div');
            document.body.append(host);
            const mount = mountTranscriptFilesView(host, '/repo', createServices());

            const layout = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-layout');
            const tree = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-tree');
            const treeToggle = host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-tree-toggle');
            try {
                expect(layout?.classList.contains('theia-mod-tree-hidden')).to.be.false;

                treeToggle?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                expect(layout?.classList.contains('theia-mod-tree-hidden')).to.be.true;
                expect(treeToggle?.getAttribute('aria-pressed')).to.equal('false');
                expect(treeToggle?.getAttribute('aria-label')).to.equal('Show file tree');

                treeToggle?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                expect(layout?.classList.contains('theia-mod-tree-hidden')).to.be.false;
                expect(treeToggle?.getAttribute('aria-pressed')).to.equal('true');
                expect(treeToggle?.getAttribute('aria-label')).to.equal('Hide file tree');
                expect(tree?.isConnected).to.equal(true);
                expect(host.querySelector('.theia-mobile-transcript-files-tree')).to.equal(tree);
                expect(host.querySelector('.theia-mobile-transcript-files-empty')).to.exist;
                expect(layout?.style.getPropertyValue('--qaap-files-tree-height')).to.equal('');
            } finally {
                mount.dispose.dispose();
            }
        });

        it('restores the file tree after hide then show on a narrow viewport', () => {
            const originalInnerWidth = window.innerWidth;
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 480 });
            const host = document.createElement('div');
            document.body.append(host);
            const mount = mountTranscriptFilesView(host, '/repo', {
                ...createServices(),
                listDirectory: async () => [entry('README.md', 'README.md')],
            });

            const layout = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-layout');
            const tree = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-tree');
            const treeToggle = host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-tree-toggle');

            try {
                expect(layout?.classList.contains('theia-mod-tree-bottom')).to.equal(true);
                expect(layout?.classList.contains('theia-mod-tree-hidden')).to.equal(false);
                expect(tree).to.exist;

                treeToggle?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                expect(layout?.classList.contains('theia-mod-tree-hidden')).to.equal(true);

                treeToggle?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                expect(layout?.classList.contains('theia-mod-tree-hidden')).to.equal(false);
                expect(layout?.classList.contains('theia-mod-tree-bottom')).to.equal(true);
                expect(tree?.isConnected).to.equal(true);
                expect(host.querySelector('.theia-mobile-transcript-files-tree')).to.equal(tree);
                expect(host.querySelector('.theia-mobile-transcript-files-empty')).to.exist;
            } finally {
                mount.dispose.dispose();
                Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
            }
        });

        it('restores the file tree after switching from Changes back to Files', () => {
            const host = document.createElement('div');
            document.body.append(host);
            const mount = mountTranscriptFilesView(host, '/repo', {
                ...createServices(),
                canShowChanges: true,
                mountChangesView: async changesHost => {
                    const pane = document.createElement('div');
                    pane.className = 'qaap-test-changes-pane';
                    changesHost.append(pane);
                },
                unmountChangesView: () => undefined,
            });

            const root = host.querySelector<HTMLElement>('.theia-mobile-transcript-files');
            const layout = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-layout');
            const tree = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-tree');
            const changesHost = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-changes-host');
            const modeButtons = host.querySelectorAll<HTMLButtonElement>('.theia-mobile-transcript-files-view-mode-btn');
            const filesBtn = modeButtons[0];
            const changesBtn = modeButtons[1];

            try {
                expect(root).to.exist;
                expect(layout?.hidden).to.equal(false);
                expect(tree).to.exist;
                expect(layout?.classList.contains('theia-mod-tree-hidden')).to.equal(false);
                expect(host.querySelector('.theia-mobile-transcript-files-empty')).to.exist;
                expect(filesBtn.getAttribute('aria-label')).to.equal('Files');
                expect(changesBtn.getAttribute('aria-label')).to.equal('Changes');
                expect(filesBtn.querySelector('.theia-mobile-transcript-files-view-mode-btn-icon')).to.exist;
                expect(changesBtn.querySelector('.theia-mobile-transcript-files-view-mode-btn-icon')).to.exist;
                expect(filesBtn.querySelector('.theia-mobile-transcript-files-view-mode-btn-label')?.textContent).to.equal('Files');
                expect(changesBtn.querySelector('.theia-mobile-transcript-files-view-mode-btn-label')?.textContent).to.equal('Changes');

                changesBtn.click();
                expect(root?.classList.contains('theia-mod-files-view-changes')).to.equal(true);
                expect(layout?.hidden).to.equal(true);
                expect(changesHost?.hidden).to.equal(false);

                filesBtn.click();
                expect(root?.classList.contains('theia-mod-files-view-changes')).to.equal(false);
                expect(layout?.hidden).to.equal(false);
                expect(changesHost?.hidden).to.equal(true);
                expect(layout?.classList.contains('theia-mod-tree-hidden')).to.equal(false);
                expect(tree?.isConnected).to.equal(true);
                expect(host.querySelector('.theia-mobile-transcript-files-tree')).to.equal(tree);
                expect(host.querySelector('.theia-mobile-transcript-files-empty')).to.exist;
            } finally {
                mount.dispose.dispose();
            }
        });

        it('opens the more menu when requestAnimationFrame is missing', () => {
            const originalRaf = window.requestAnimationFrame;
            delete (window as { requestAnimationFrame?: typeof window.requestAnimationFrame }).requestAnimationFrame;
            const host = document.createElement('div');
            document.body.append(host);
            const mount = mountTranscriptFilesView(host, '/repo', createServices());

            try {
                const moreBtn = host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-more');
                moreBtn?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
                expect(document.querySelector('.theia-mobile-transcript-files-menu:not(.theia-mod-create)')).to.exist;
            } finally {
                mount.dispose.dispose();
                window.requestAnimationFrame = originalRaf;
            }
        });
    });
});
