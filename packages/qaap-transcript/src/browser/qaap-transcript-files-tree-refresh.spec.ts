// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { FileChangeType } from '@theia/filesystem/lib/common/files';
import { FileChangeCollection } from '@theia/filesystem/lib/node/file-change-collection';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    TRANSCRIPT_FILES_FILTER_MAX_ROWS,
    mountTranscriptFilesView,
    shouldSkipTranscriptFilesDirectory,
    type TranscriptFileChange,
    type TranscriptFilesViewServices,
    type TranscriptFileTreeEntry,
} from './qaap-transcript-files-view';
import { TranscriptFilesTreeRefresh } from './qaap-transcript-files-tree-refresh';

disableImportJSDOM();

const ROOT = 'file:///repo';

/** An in-memory project whose events are coalesced like the backend watcher's. */
class FakeProject {
    /** path → whether it is a directory. */
    readonly nodes = new Map<string, boolean>([[ROOT, true]]);
    listings = 0;
    /** Holds listings until the test releases them: each one answers with the folder as it was when asked. */
    gate: Promise<void> | undefined;
    /** With any path here, only listings of these paths wait at the gate. */
    readonly gatedPaths = new Set<string>();
    protected pending = new FileChangeCollection();

    children(dir: string): [string, boolean][] {
        return Array.from(this.nodes).filter(([path]) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes('/'));
    }

    add(path: string, isDirectory = false): void {
        this.nodes.set(path, isDirectory);
        this.pending.push({ uri: path, type: FileChangeType.ADDED });
    }

    remove(path: string, reportChildren = true): void {
        for (const other of Array.from(this.nodes.keys())) {
            if (other === path || other.startsWith(`${path}/`)) {
                this.nodes.delete(other);
                if (other === path || reportChildren) {
                    this.pending.push({ uri: other, type: FileChangeType.DELETED });
                }
            }
        }
    }

    update(path: string): void {
        this.pending.push({ uri: path, type: FileChangeType.UPDATED });
    }

    takeChanges(): TranscriptFileChange[] {
        const changes = this.pending.values().map(({ uri, type }): TranscriptFileChange => ({
            resourcePath: uri,
            type: type === FileChangeType.ADDED ? 'added' : type === FileChangeType.DELETED ? 'deleted' : 'updated',
        }));
        this.pending = new FileChangeCollection();
        return changes;
    }

    /** The rows a view that lists everything afresh would show. */
    expectedRows(expanded: ReadonlySet<string>, filter = ''): string[] {
        const rows: string[] = [];
        const matches: string[] = [];
        const walk = (dir: string): void => {
            const sorted = this.children(dir).sort(([leftPath, left], [rightPath, right]) =>
                left !== right ? (left ? -1 : 1) : leftPath.slice(dir.length).localeCompare(rightPath.slice(dir.length)));
            for (const [path, isDirectory] of sorted) {
                if (isDirectory && shouldSkipTranscriptFilesDirectory(path.slice(path.lastIndexOf('/') + 1))) {
                    continue;
                }
                if (!filter) {
                    rows.push(`${path}${isDirectory ? '/' : ''}`);
                } else if (!isDirectory && path.slice(ROOT.length + 1).includes(filter)) {
                    matches.push(path);
                }
                if (isDirectory && (filter || expanded.has(path))) {
                    walk(path);
                }
            }
        };
        walk(ROOT);
        return filter ? matches : rows;
    }
}

interface Harness {
    readonly project: FakeProject;
    readonly expanded: Set<string>;
    rowBuilds: number;
    emit(changes?: readonly TranscriptFileChange[]): void;
    /** Delivers what the project did since the last call. */
    deliver(): void;
    rows(): string[];
    click(path: string): Promise<void>;
    filter(value: string): Promise<void>;
    /** Clicks the Refresh button of the tree. */
    refresh(): Promise<void>;
    hide(): void;
    show(): Promise<void>;
    settle(): Promise<void>;
    host: HTMLElement;
    dispose(): void;
}

describe('qaap-transcript-files-view refresh on file events', function (): void {
    this.timeout(20_000);
    useSuiteJSDOM();

    /** Timers run only when the test settles, so the cool-down costs no wall time. */
    let timers: Map<number, () => void>;
    let restoreTimers: () => void;

    beforeEach(() => {
        document.body.innerHTML = '';
        window.localStorage.clear();
        window.sessionStorage.clear();
        const original = { set: window.setTimeout, clear: window.clearTimeout };
        timers = new Map();
        let next = 0;
        window.setTimeout = ((run: () => void) => {
            timers.set(++next, run);
            return next;
        }) as unknown as typeof window.setTimeout;
        window.clearTimeout = ((id: number) => { timers.delete(id); }) as typeof window.clearTimeout;
        restoreTimers = () => {
            window.setTimeout = original.set;
            window.clearTimeout = original.clear;
        };
    });

    afterEach(() => restoreTimers());

    const tick = async (): Promise<void> => {
        for (let i = 0; i < 3; i++) {
            await new Promise(resolve => setImmediate(resolve));
        }
    };

    const settle = async (): Promise<void> => {
        await tick();
        for (let guard = 0; timers.size > 0; guard++) {
            expect(guard, 'timers never stop').to.be.lessThan(100);
            const [id, run] = timers.entries().next().value!;
            timers.delete(id);
            run();
            await tick();
        }
    };

    const harness = async (project: FakeProject, rootUri = ROOT): Promise<Harness> => {
        let listener: ((changes?: readonly TranscriptFileChange[]) => void) | undefined;
        const result = { rowBuilds: 0 };
        const services: TranscriptFilesViewServices = {
            resolveRootUri: () => rootUri,
            listDirectory: async dir => {
                project.listings++;
                const target = dir.replace(rootUri, ROOT);
                if (project.nodes.get(target) !== true) {
                    throw new Error('not a directory');
                }
                const listing = project.children(target).map(([path, isDirectory]) => ({
                    name: path.slice(path.lastIndexOf('/') + 1),
                    resourcePath: path.replace(ROOT, rootUri),
                    relativePath: path.slice(ROOT.length + 1),
                    isDirectory,
                }));
                if (project.gate && (project.gatedPaths.size === 0 || project.gatedPaths.has(target))) {
                    await project.gate;
                }
                return listing;
            },
            relativePathForResource: resource => resource.slice(rootUri.length + 1),
            readFile: async () => '',
            resolveFileIcon: () => {
                result.rowBuilds++;
                return 'codicon';
            },
            watchFileTreeChanges: onChange => {
                listener = onChange;
                return { dispose: () => { listener = undefined; } };
            },
            localize: (_key, defaultValue, ...args) => defaultValue.replace(/\{(\d+)\}/g, (_match, index) => args[+index]),
        };
        const host = document.createElement('div');
        document.body.append(host);
        const mount = mountTranscriptFilesView(host, '/repo', services);
        const layout = host.querySelector<HTMLElement>('.theia-mobile-transcript-files-layout')!;
        let hidden = false;
        layout.checkVisibility = () => !hidden;
        await settle();
        const expanded = new Set<string>();
        const row = (path: string): HTMLElement | undefined => Array.from(host.querySelectorAll<HTMLElement>('.theia-mobile-transcript-files-row'))
            .find(candidate => candidate.dataset.resourcePath === path.replace(ROOT, rootUri));
        return Object.assign(result, {
            project,
            expanded,
            host,
            emit: (changes?: readonly TranscriptFileChange[]) => listener?.(changes),
            deliver: () => {
                const changes = project.takeChanges();
                if (changes.length) {
                    listener?.(changes.map(change => ({ ...change, resourcePath: change.resourcePath.replace(ROOT, rootUri) })));
                }
            },
            rows: () => Array.from(host.querySelectorAll<HTMLElement>('.theia-mobile-transcript-files-row'))
                .map(element => element.dataset.resourcePath!.replace(rootUri, ROOT) + (element.classList.contains('theia-mod-folder') ? '/' : '')),
            click: async (path: string) => {
                const target = row(path);
                expect(target, path).to.exist;
                if (project.nodes.get(path)) {
                    if (!expanded.delete(path)) {
                        expanded.add(path);
                    }
                }
                target!.click();
                await tick();
            },
            filter: async (value: string) => {
                const input = host.querySelector<HTMLInputElement>('.theia-mobile-transcript-files-filter')!;
                input.value = value;
                input.dispatchEvent(new window.Event('input'));
                await tick();
            },
            refresh: async () => {
                host.querySelector<HTMLButtonElement>('.theia-mobile-transcript-files-tree-refresh')!.click();
                await tick();
            },
            hide: () => { hidden = true; },
            show: async () => {
                hidden = false;
                mount.refreshIfEmpty?.();
                await tick();
            },
            settle,
            dispose: () => mount.dispose.dispose(),
        });
    };

    const sample = (): FakeProject => {
        const project = new FakeProject();
        for (const dir of ['src', 'src/a', 'src/b', 'docs', 'node_modules', 'out', '.git']) {
            project.add(`${ROOT}/${dir}`, true);
        }
        for (const file of ['src/a/one.ts', 'src/b/two.ts', 'src/index.ts', 'docs/guide.txt', 'package.json']) {
            project.add(`${ROOT}/${file}`);
        }
        project.takeChanges();
        return project;
    };

    const openSample = async (): Promise<Harness> => {
        const view = await harness(sample());
        await view.click(`${ROOT}/src`);
        await view.click(`${ROOT}/src/a`);
        view.project.listings = 0;
        view.rowBuilds = 0;
        return view;
    };

    it('does nothing for changes the tree cannot show', async () => {
        const view = await openSample();
        // Seen once, so changes elsewhere are known not to be the root's under another name.
        view.project.update(`${ROOT}/src/index.ts`);
        view.deliver();
        await view.settle();
        view.project.listings = 0;
        for (let i = 0; i < 50; i++) {
            view.project.add(`${ROOT}/node_modules/dep${i}.js`);
            view.project.add(`${ROOT}/out/chunk${i}.js`);
            view.project.add(`${ROOT}/.git/object${i}`);
            view.project.add(`${ROOT}/src/b/new${i}.ts`);
            view.deliver();
        }
        view.emit([{ resourcePath: 'file:///elsewhere/file.ts', type: 'added' }]);
        await view.settle();
        expect(view.project.listings).to.equal(0);
        expect(view.rowBuilds).to.equal(0);
        await view.click(`${ROOT}/src/b`);
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.dispose();
    });

    it('reads the affected folder again for a content update, without rebuilding rows', async () => {
        const view = await openSample();
        view.project.update(`${ROOT}/src/a/one.ts`);
        view.deliver();
        await view.settle();
        expect(view.project.listings).to.equal(1);
        expect(view.rowBuilds).to.equal(0);
        view.dispose();
    });

    it('shows one change at once and coalesces a storm into a few refreshes', async () => {
        const view = await openSample();
        view.project.add(`${ROOT}/src/first.ts`);
        view.deliver();
        const [id, run] = timers.entries().next().value!;
        timers.delete(id);
        run();
        await tick();
        expect(view.rows()).to.include(`${ROOT}/src/first.ts`);
        view.project.listings = 0;
        view.rowBuilds = 0;
        for (let i = 0; i < 80; i++) {
            view.project.add(`${ROOT}/src/a/f${i}.ts`);
            view.deliver();
        }
        await view.settle();
        expect(view.project.listings).to.equal(1);
        expect(view.rowBuilds).to.equal(view.rows().length);
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.dispose();
    });

    it('does no work while hidden and refreshes once when shown again', async () => {
        const view = await openSample();
        view.hide();
        for (let i = 0; i < 30; i++) {
            view.project.add(`${ROOT}/src/h${i}.ts`);
            view.deliver();
        }
        await view.settle();
        expect(view.project.listings).to.equal(0);
        expect(view.rowBuilds).to.equal(0);
        await view.show();
        await view.settle();
        expect(view.project.listings).to.equal(1);
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.dispose();
    });

    it('is right after events were lost (reconnection) and after an expanded folder is deleted and recreated', async () => {
        const view = await openSample();
        view.project.add(`${ROOT}/src/a/lost.ts`);
        view.project.remove(`${ROOT}/docs`);
        view.project.takeChanges();
        view.emit(undefined);
        await view.settle();
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.project.remove(`${ROOT}/src/a`, false);
        view.deliver();
        await view.settle();
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.project.add(`${ROOT}/src/a`, true);
        view.project.add(`${ROOT}/src/a/again.ts`);
        view.deliver();
        await view.settle();
        expect(view.rows()).to.include(`${ROOT}/src/a/again.ts`);
        view.dispose();
    });

    it('forgets what it cached of a folder that was replaced while collapsed', async () => {
        const view = await openSample();
        await view.click(`${ROOT}/src/a`);
        // Another folder takes its place: only the folder itself is reported.
        view.project.remove(`${ROOT}/src/a`, false);
        view.deliver();
        view.project.add(`${ROOT}/src/a`, true);
        view.project.nodes.set(`${ROOT}/src/a/moved-in.ts`, false);
        view.deliver();
        await view.settle();
        await view.click(`${ROOT}/src/a`);
        await view.settle();
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.dispose();
    });

    it('renders a bounded number of filter results and says how many more there are', async () => {
        const project = sample();
        for (let i = 0; i < TRANSCRIPT_FILES_FILTER_MAX_ROWS + 50; i++) {
            project.add(`${ROOT}/src/b/many${i}.ts`);
        }
        project.takeChanges();
        const view = await harness(project);
        view.rowBuilds = 0;
        await view.filter('many');
        await view.settle();
        expect(view.rows()).to.have.length(TRANSCRIPT_FILES_FILTER_MAX_ROWS);
        expect(view.rowBuilds).to.equal(TRANSCRIPT_FILES_FILTER_MAX_ROWS);
        expect(view.host.querySelector('.theia-mobile-transcript-files-tree-empty')?.textContent)
            .to.equal('50 more results. Refine the filter to see them.');
        await view.filter('many1.');
        await view.settle();
        expect(view.rows()).to.deep.equal([`${ROOT}/src/b/many1.ts`]);
        expect(view.host.querySelector('.theia-mobile-transcript-files-tree-empty')).to.be.null;
        view.dispose();
    });

    it('reads a folder again when it is replaced while its listing is in flight', async () => {
        const view = await openSample();
        await view.click(`${ROOT}/src/a`);
        await view.click(`${ROOT}/src/a`);
        let release = (): void => undefined;
        view.project.gate = new Promise<void>(resolve => release = resolve);
        view.project.add(`${ROOT}/src/a/early.ts`);
        view.deliver();
        const [id, run] = timers.entries().next().value!;
        timers.delete(id);
        run();
        view.project.remove(`${ROOT}/src/a`, false);
        view.deliver();
        view.project.add(`${ROOT}/src/a`, true);
        view.project.nodes.set(`${ROOT}/src/a/moved-in.ts`, false);
        view.deliver();
        view.project.gate = undefined;
        release();
        await view.settle();
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.dispose();
    });

    it('reads an expanded folder again when it is deleted and recreated before the refresh', async () => {
        const view = await openSample();
        view.project.remove(`${ROOT}/src/a`, false);
        view.deliver();
        view.project.add(`${ROOT}/src/a`, true);
        view.project.nodes.set(`${ROOT}/src/a/other.ts`, false);
        view.deliver();
        await view.settle();
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.dispose();
    });

    it('Refresh reads every expanded folder again when no watcher event ever arrived', async () => {
        const view = await openSample();
        view.project.add(`${ROOT}/src/a/silent.ts`);
        view.project.takeChanges();
        await view.refresh();
        await view.settle();
        expect(view.rows()).to.include(`${ROOT}/src/a/silent.ts`);
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.dispose();
    });

    it('a second Refresh does not keep a listing of an expanded folder that was in flight before a change', async () => {
        const view = await openSample();
        let release = (): void => undefined;
        view.project.gatedPaths.add(`${ROOT}/src/a`);
        view.project.gate = new Promise<void>(resolve => release = resolve);
        await view.refresh();
        // The first listing of src/a answers with the folder as it was when asked, and waits at the gate.
        view.project.add(`${ROOT}/src/a/late.ts`);
        view.project.takeChanges();
        await view.refresh();
        view.project.gate = undefined;
        release();
        await view.settle();
        expect(view.rows()).to.include(`${ROOT}/src/a/late.ts`);
        expect(view.rows()).to.deep.equal(view.project.expectedRows(view.expanded));
        view.dispose();
    });

    it('keeps refreshing when the watcher reports the root under another path', async () => {
        const view = await harness(sample(), 'file:///link/repo');
        view.project.add(`${ROOT}/added.ts`);
        view.emit([{ resourcePath: 'file:///real/repo/added.ts', type: 'added' }]);
        await view.settle();
        expect(view.rows()).to.include(`${ROOT}/added.ts`);
        view.dispose();
    });

    for (let seed = 1; seed <= 40; seed++) {
        it(`shows the same tree as a fresh listing after random changes (seed ${seed})`, async () => {
            let state = seed * 2654435761 % 2147483647;
            const random = (bound: number): number => (state = state * 48271 % 2147483647) % bound;
            const view = await harness(sample());
            const { project } = view;
            const names = ['src', 'a', 'b', 'x.ts', 'y.ts', 'node_modules', '.git', 'docs'];
            const directories = (): string[] => Array.from(project.nodes).filter(([, isDirectory]) => isDirectory).map(([path]) => path);
            const entries = (): string[] => Array.from(project.nodes.keys()).filter(path => path !== ROOT);
            const pick = <T>(list: readonly T[]): T => list[random(list.length)];
            const create = (): void => {
                const path = `${pick(directories())}/${pick(names)}`;
                if (!project.nodes.has(path) && path.split('/').length < 9) {
                    project.add(path, !path.endsWith('.ts'));
                }
            };
            let filter = '';
            for (let step = 0; step < 150; step++) {
                const action = random(20);
                if (action < 5) {
                    create();
                } else if (action < 7 && entries().length) {
                    project.remove(pick(entries()), random(2) === 0);
                } else if (action === 7 && entries().length) {
                    // Rename: the watcher may report only the folder itself.
                    const from = pick(entries());
                    const to = `${from.slice(0, from.lastIndexOf('/'))}/r${step}${from.endsWith('.ts') ? '.ts' : ''}`;
                    const moved = Array.from(project.nodes).filter(([path]) => path === from || path.startsWith(`${from}/`));
                    project.remove(from, false);
                    for (const [path, isDirectory] of moved) {
                        if (path === from) {
                            project.add(to, isDirectory);
                        } else {
                            project.nodes.set(path.replace(from, to), isDirectory);
                        }
                    }
                } else if (action === 8 && entries().length) {
                    project.update(pick(entries()));
                } else if (action === 9) {
                    view.deliver();
                } else if (action === 10) {
                    view.deliver();
                    await view.settle();
                } else if (action === 11) {
                    const folders = view.rows().filter(path => path.endsWith('/')).map(path => path.slice(0, -1))
                        .filter(path => project.nodes.get(path));
                    if (folders.length) {
                        await view.click(pick(folders));
                    }
                } else if (action === 12) {
                    view.hide();
                } else if (action === 13) {
                    await view.show();
                } else if (action === 14 && random(3) === 0) {
                    project.takeChanges();
                    view.emit(undefined);
                } else if (action >= 16 && action < 18) {
                    // A folder on screen is replaced by another one of the same name.
                    const shown = view.rows().filter(path => path.endsWith('/')).map(path => path.slice(0, -1))
                        .filter(path => project.nodes.get(path));
                    if (shown.length) {
                        const folder = pick(shown);
                        project.remove(folder, random(2) === 0);
                        if (random(2) === 0) {
                            view.deliver();
                        }
                        project.add(folder, true);
                        project.nodes.set(`${folder}/n${step}.ts`, false);
                    }
                } else if (action === 15 && random(2) === 0) {
                    filter = filter ? '' : pick(['x', 'src/', '.ts']);
                    await view.filter(filter);
                }
            }
            view.deliver();
            await view.show();
            await view.settle();
            expect(view.rows()).to.deep.equal(project.expectedRows(view.expanded, filter));
            await view.filter('');
            await view.settle();
            expect(view.rows()).to.deep.equal(project.expectedRows(view.expanded));
            view.dispose();
        });
    }

    it('reads the folders below a symlinked one again when its target changes', async () => {
        const entry = (path: string, isDirectory: boolean, isSymbolicLink = false): TranscriptFileTreeEntry =>
            ({ name: path.slice(path.lastIndexOf('/') + 1), resourcePath: path, relativePath: path, isDirectory, isSymbolicLink });
        const link = `${ROOT}/link`;
        const sub = `${link}/sub`;
        const disk = new Map([
            [ROOT, [entry(link, true, true)]],
            [link, [entry(sub, true)]],
            [sub, [entry(`${sub}/old.ts`, false)]],
        ]);
        const childrenByPath = new Map<string, readonly TranscriptFileTreeEntry[]>(disk);
        let renders = 0;
        const refresh = new TranscriptFilesTreeRefresh({
            rootUri: ROOT, childrenByPath, loadingPaths: new Set(), failedPaths: new Set(), expanded: new Set([ROOT, link, sub]),
            showsFolder: () => true, isShown: () => true, list: async path => disk.get(path) ?? [],
            forgetPreview: () => undefined, render: () => { renders++; },
        });
        // One change under the root: from here on, changes elsewhere are only read for what a link can reach.
        refresh.accept([{ resourcePath: `${ROOT}/a.ts`, type: 'updated' }]);
        await refresh.flushNow();
        disk.set(sub, [entry(`${sub}/new.ts`, false), entry(`${sub}/old.ts`, false)]);
        refresh.accept([{ resourcePath: 'file:///elsewhere/sub/new.ts', type: 'added' }]);
        await refresh.flushNow();
        expect(childrenByPath.get(sub)!.map(child => child.name)).to.deep.equal(['new.ts', 'old.ts']);
        expect(renders).to.equal(1);
        refresh.dispose();
    });
});
