// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { QAAP_SKIP_AUTH_USER_LOGIN } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    agentMessageHasVisualVerificationMarker,
    parseQaapCaptureDirective,
    type QaapPreviewVisualValidationResult,
} from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import { buildQaapIdentityPreviewUrl } from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import {
    STATIC_INDEX_FILE,
    STATIC_ROOT_CANDIDATE_DIRS,
    STATIC_ROOT_SCAN_SKIP,
} from '@theia/qaap-shared-core/lib/common/qaap-project-bootstrap-static';
import {
    isQaapProcessPreviewIdentity,
    normalizeQaapPreviewConversationId,
    resolveQaapPreviewIdentity,
    type QaapProcessPreviewIdentity,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import {
    QaapDevPreviewPortRegistry,
    type QaapDevPreviewRecord,
} from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-port-registry';
import { QaapDevPreviewEndpoint, canonicalizeQaapPreviewRoot } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-endpoint';
import { deriveVisualFlowSteps } from '@theia/qaap-shared-core/lib/common/qaap-visual-flow-plan';
import { parseQaapScriptPinnedPort } from '@theia/qaap-shared-core/lib/common/qaap-project-config-port';
import { isQaapConversationWritableHere } from './qaap-handoff-conversation-guard';
import { readQaapViteConfigServerPort } from './qaap-project-configured-port';
import {
    QAAP_PREVIEW_CHANGE_WALK_MAX_DEPTH,
    QAAP_PREVIEW_CHANGE_WALK_MAX_ENTRIES,
    isQaapPreviewIgnoredPath,
    isQaapPreviewServerSideFile,
    qaapPreviewCommandRestartsServerItself,
    resolveQaapPreviewDevScript,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-turn-refresh';
import {
    QAAP_PREVIEW_CONFIG_PATH,
    QaapPreviewLaunchPlan,
    materializeQaapPreviewLaunchPlan,
    parseQaapPreviewLaunchConfigJson,
} from '@theia/qaap-shared-core/lib/common/qaap-preview-launch-plan';
import { isQaapConversationHandoffWritableHere } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { conversationNeedsVisualVerificationEvidence, type QaapAgentConversation } from '../common/qaap-agent-conversation';
import { resolveQaapHandoffSide } from './qaap-handoff-conversation-guard';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapBrowserDriverRegistry } from './qaap-browser-driver';
import { QaapPreviewSupervisor } from './qaap-preview-supervisor';
import { waitForQaapPreviewServer } from './qaap-preview-readiness';

/**
 * Server-side visual evidence: a headless Chromium (playwright-core) drives the workspace's dev
 * server and screenshots the walked routes, so evidence no longer depends on any browser tab
 * being open — the structural weakness of the frontend capture path on the VPS. The frontend
 * autopilot stays as fallback; the shared `[QAAP visual verification]` marker plus the store's
 * in-flight lock keep the two paths from double-attaching.
 *
 * Missing Chromium settles the requested evidence with a clean unavailable state.
 * Set `QAAP_HEADLESS_VISUAL_CAPTURE=0|false|off` to turn it off explicitly.
 */

const HEADLESS_CAPTURE_ENABLED = !/^(0|false|off)$/i.test(process.env.QAAP_HEADLESS_VISUAL_CAPTURE?.trim() ?? '');
/** Boot backlog cap: everything beyond this settles lazily when its conversation reactivates. */
const STARTUP_SWEEP_MAX_CAPTURES = 2;
/** Let the backend finish booting (plugins, frontends reconnecting) before any capture work. */
const STARTUP_SWEEP_DELAY_MS = 60_000;
/** Wait budget for a dev server we just started (cold installs can be slow). */
const SERVER_READY_TIMEOUT_MS = 90_000;
const SERVER_PROBE_INTERVAL_MS = 750;
const PAGE_LOAD_TIMEOUT_MS = 30_000;
const PAGE_SETTLE_MS = 700;
/** Stay under the 5 MB evidence cap with margin. */
const MAX_EVIDENCE_BYTES = 4_500_000;
const CAPTURE_VIEWPORT = { width: 1280, height: 900 } as const;
const DEFAULT_PUBLIC_PREVIEW_LEASE_MS = 15 * 60_000;
const MIN_PUBLIC_PREVIEW_LEASE_MS = 60_000;
const MAX_PUBLIC_PREVIEW_LEASE_MS = 24 * 60 * 60_000;
const MAX_RETAINED_PREVIEWS_PER_OWNER = 3;

const SKIPPED_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage', '.cache']);

declare const __non_webpack_require__: NodeRequire | undefined;

/**
 * playwright-core cannot be bundled (dynamic requires + browser assets) — load it from
 * node_modules at runtime, bypassing the backend webpack bundle.
 */
export function loadPlaywrightCore(): { chromium: { launch(options: object): Promise<any>; executablePath(): string } } {
    const nodeRequire: NodeRequire = typeof __non_webpack_require__ === 'function'
        ? __non_webpack_require__
        // eslint-disable-next-line no-eval
        : eval('require');
    return nodeRequire('playwright-core');
}

export interface QaapHeadlessCaptureAppTarget {
    /** Directory the dev server runs in (may be a child project of the workspace root). */
    readonly root: string;
    readonly kind: 'script' | 'static';
    /** Port the app is expected on; `PORT` env is injected, Vite-style configs are parsed. */
    readonly expectedPort: number;
    /** Exact argv plan shared with the frontend for non-package.json runtimes. */
    readonly launch?: QaapPreviewLaunchPlan;
}

interface QaapHeadlessPublicPreview {
    readonly identity: QaapProcessPreviewIdentity & { readonly previewId: string };
    readonly ownerLogin: string;
    readonly record: QaapDevPreviewRecord;
    readonly registeredByCapture: boolean;
}

interface QaapRetainedHeadlessPreview {
    readonly conversationId: string;
    readonly ownerLogin: string;
    readonly preview: QaapHeadlessPublicPreview;
    readonly staticServer?: http.Server;
    readonly supervisedPreviewId?: string;
    readonly retainedAt: number;
    readonly expiryTimer: ReturnType<typeof setTimeout>;
}

export function qaapHeadlessPublicPreviewLeaseMs(value = process.env.QAAP_HEADLESS_PREVIEW_LEASE_MS): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_PUBLIC_PREVIEW_LEASE_MS;
    }
    return Math.min(MAX_PUBLIC_PREVIEW_LEASE_MS, Math.max(MIN_PUBLIC_PREVIEW_LEASE_MS, Math.round(parsed)));
}

function isPathContainedBy(root: string, candidate: string): boolean {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/**
 * Resolves a static-preview request without allowing lexical or symlink traversal outside root.
 * Unknown application routes retain the SPA fallback to the root index.html.
 */
export async function resolveQaapStaticPreviewFile(root: string, requestUrl: string): Promise<string | undefined> {
    let requested: string;
    try {
        requested = decodeURIComponent(requestUrl.split('?')[0]);
    } catch {
        return undefined;
    }
    if (requested.includes('\0')) {
        return undefined;
    }
    const absoluteRoot = path.resolve(root);
    const relativeRequest = requested.replace(/^[/\\]+/, '');
    const candidate = path.resolve(absoluteRoot, relativeRequest);
    if (!isPathContainedBy(absoluteRoot, candidate)) {
        return undefined;
    }
    const stat = await fsp.stat(candidate).catch(() => undefined);
    const filePath = stat?.isDirectory()
        ? path.join(candidate, 'index.html')
        : stat
            ? candidate
            : path.join(absoluteRoot, 'index.html');
    const [realRoot, realFile] = await Promise.all([
        fsp.realpath(absoluteRoot).catch(() => undefined),
        fsp.realpath(filePath).catch(() => undefined),
    ]);
    return realRoot && realFile && isPathContainedBy(realRoot, realFile) ? realFile : undefined;
}

function readPackageJson(dir: string): { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | undefined {
    try {
        return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch {
        return undefined;
    }
}

function expectedPortForProject(dir: string, pkg: NonNullable<ReturnType<typeof readPackageJson>>): number {
    // A port pinned in the dev/start script itself wins over everything —
    // "http-server -p 8080", "python3 -m http.server 5173", "vite --port 4444".
    for (const script of [pkg.scripts?.['dev'], pkg.scripts?.['start']]) {
        const pinned = parseQaapScriptPinnedPort(script ?? '');
        if (pinned !== undefined) {
            return pinned;
        }
    }
    // An explicit Vite server.port wins over framework defaults.
    const viteConfigPort = readQaapViteConfigServerPort(dir);
    if (viteConfigPort !== undefined) {
        return viteConfigPort;
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps['vite']) {
        return 5173;
    }
    if (deps['astro']) {
        return 4321;
    }
    // next / react-scripts / nuxt / generic node servers default to 3000 and honor $PORT.
    return 3000;
}

function scriptProjectAt(dir: string): QaapHeadlessCaptureAppTarget | undefined {
    const pkg = readPackageJson(dir);
    if (!pkg?.scripts || !(pkg.scripts['dev'] || pkg.scripts['start'])) {
        return undefined;
    }
    return { root: dir, kind: 'script', expectedPort: expectedPortForProject(dir, pkg) };
}

function configuredProjectAt(workspaceRoot: string): QaapHeadlessCaptureAppTarget | undefined {
    try {
        const parsed = parseQaapPreviewLaunchConfigJson(
            fs.readFileSync(path.join(workspaceRoot, QAAP_PREVIEW_CONFIG_PATH), 'utf8'),
        );
        if (!parsed.ok) {
            return undefined;
        }
        const root = path.resolve(workspaceRoot, parsed.plan.cwd);
        const contained = root === workspaceRoot || root.startsWith(`${workspaceRoot}${path.sep}`);
        if (!contained || !fs.statSync(root).isDirectory()) {
            return undefined;
        }
        return { root, kind: 'script', expectedPort: parsed.plan.port, launch: parsed.plan };
    } catch {
        return undefined;
    }
}

function nativePlan(
    root: string,
    runtime: QaapPreviewLaunchPlan['runtime'],
    command: string,
    args: string[],
    port: number = 8080,
): QaapHeadlessCaptureAppTarget {
    return {
        root,
        kind: 'script',
        expectedPort: port,
        launch: { version: 1, runtime, cwd: '.', command, args, port },
    };
}

/** Conservative native-runtime discovery matching the frontend detector. */
function nativeProjectAt(dir: string): QaapHeadlessCaptureAppTarget | undefined {
    if (fs.existsSync(path.join(dir, 'manage.py'))) {
        return nativePlan(dir, 'python', 'python3', ['manage.py', 'runserver', '0.0.0.0:{{PORT}}'], 8000);
    }
    const pythonManifest = ['requirements.txt', 'pyproject.toml']
        .map(name => {
            try {
                return fs.readFileSync(path.join(dir, name), 'utf8');
            } catch {
                return '';
            }
        })
        .join('\n');
    if (pythonManifest && fs.existsSync(path.join(dir, 'app.py'))) {
        if (/\b(?:fastapi|uvicorn)\b/i.test(pythonManifest)) {
            return nativePlan(dir, 'python', 'python3', [
                '-m', 'uvicorn', 'app:app', '--host', '0.0.0.0', '--port', '{{PORT}}',
            ], 8000);
        }
        if (/\bflask\b/i.test(pythonManifest)) {
            return nativePlan(dir, 'python', 'python3', [
                '-m', 'flask', '--app', 'app', 'run', '--host', '0.0.0.0', '--port', '{{PORT}}',
            ], 5000);
        }
    }
    if (fs.existsSync(path.join(dir, 'go.mod'))) {
        return nativePlan(dir, 'go', 'go', ['run', '.']);
    }
    if (fs.existsSync(path.join(dir, 'Cargo.toml'))) {
        return nativePlan(dir, 'rust', 'cargo', ['run']);
    }
    let csproj: string | undefined;
    try {
        csproj = fs.readdirSync(dir).filter(name => name.toLowerCase().endsWith('.csproj')).sort()[0];
    } catch {
        // Not a readable .NET project.
    }
    if (csproj) {
        return nativePlan(dir, 'dotnet', 'dotnet', [
            'run', '--project', csproj, '--urls', 'http://0.0.0.0:{{PORT}}',
        ]);
    }
    if (fs.existsSync(path.join(dir, 'index.php'))) {
        return nativePlan(dir, 'php', 'php', ['-S', '0.0.0.0:{{PORT}}']);
    }
    return undefined;
}

/**
 * Resolves what to run for a workspace: the root project, the first runnable child project
 * (depth ≤ 2 — covers `artifacts/<app>` layouts), or a plain static site (`index.html`).
 */
/**
 * The folder of a plain static site, searched like the Run app detector does (`findStaticRoot`): the root,
 * then the conventional site folders (`web/`, `public/`, `docs/`…), then any first-level folder with an
 * `index.html`. Before, only the root counted, so a repo with `web/index.html` and no dev script ran fine with
 * Run app while the capture reported "No runnable preview target was found" and asked for a repair.
 */
export function resolveHeadlessStaticSiteRoot(cwd: string, firstLevelDirs?: readonly string[]): string | undefined {
    const hasIndex = (dir: string): boolean => fs.existsSync(path.join(dir, STATIC_INDEX_FILE));
    if (hasIndex(cwd)) {
        return cwd;
    }
    for (const candidate of STATIC_ROOT_CANDIDATE_DIRS) {
        const dir = path.join(cwd, candidate);
        if (hasIndex(dir)) {
            return dir;
        }
    }
    const children = firstLevelDirs ?? (() => {
        try {
            return fs.readdirSync(cwd, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
                .map(entry => path.join(cwd, entry.name));
        } catch {
            return [];
        }
    })();
    return children
        .filter(dir => !STATIC_ROOT_SCAN_SKIP.has(path.basename(dir)))
        .sort()
        .find(hasIndex);
}

export function resolveHeadlessCaptureAppTarget(cwd: string): QaapHeadlessCaptureAppTarget | undefined {
    const configured = configuredProjectAt(cwd);
    if (configured) {
        return configured;
    }
    const atRoot = scriptProjectAt(cwd);
    if (atRoot) {
        return atRoot;
    }
    const listDirs = (dir: string): string[] => {
        try {
            return fs.readdirSync(dir, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && !SKIPPED_SCAN_DIRS.has(entry.name) && !entry.name.startsWith('.'))
                .map(entry => path.join(dir, entry.name));
        } catch {
            return [];
        }
    };
    const level1 = listDirs(cwd);
    for (const child of level1) {
        const target = configuredProjectAt(child);
        if (target) {
            return target;
        }
    }
    for (const child of level1) {
        const target = scriptProjectAt(child);
        if (target) {
            return target;
        }
    }
    for (const child of level1) {
        for (const grandChild of listDirs(child)) {
            const configuredChild = configuredProjectAt(grandChild);
            if (configuredChild) {
                return configuredChild;
            }
            const target = scriptProjectAt(grandChild);
            if (target) {
                return target;
            }
        }
    }
    if (fs.existsSync(path.join(cwd, STATIC_INDEX_FILE))) {
        return { root: cwd, kind: 'static', expectedPort: 0 };
    }
    const nativeRoot = nativeProjectAt(cwd);
    if (nativeRoot) {
        return nativeRoot;
    }
    for (const child of level1) {
        const target = nativeProjectAt(child);
        if (target) {
            return target;
        }
    }
    for (const child of level1) {
        for (const grandChild of listDirs(child)) {
            const target = nativeProjectAt(grandChild);
            if (target) {
                return target;
            }
        }
    }
    // Last resort, after every runtime: a Flask/Django app keeps HTML under templates/ or static/, and serving
    // that file statically would capture an unrendered template instead of the app.
    const staticRoot = resolveHeadlessStaticSiteRoot(cwd, level1);
    return staticRoot ? { root: staticRoot, kind: 'static', expectedPort: 0 } : undefined;
}

/** Resolves a Chromium executable: explicit env → playwright-core install → system binaries. */
export function resolveHeadlessChromiumExecutable(): string | undefined {
    const explicit = process.env.QAAP_HEADLESS_CHROMIUM?.trim();
    if (explicit && fs.existsSync(explicit)) {
        return explicit;
    }
    try {
        const bundled = loadPlaywrightCore().chromium.executablePath();
        if (bundled && fs.existsSync(bundled)) {
            return bundled;
        }
    } catch {
        /* fall through to system binaries */
    }
    const systemCandidates = [
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/google-chrome',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ];
    return systemCandidates.find(candidate => fs.existsSync(candidate));
}

/** Playwright's navigation timeout (`TimeoutError`), as opposed to a navigation that failed outright. */
export function isQaapHeadlessNavigationTimeout(error: unknown): boolean {
    const name = (error as { name?: unknown } | undefined)?.name;
    const message = String((error as { message?: unknown } | undefined)?.message ?? '');
    return name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(message);
}

function currentQaapHeadlessPageUrl(page: { url?: () => string }): string {
    try {
        return typeof page.url === 'function' ? String(page.url()) : '';
    } catch {
        return '';
    }
}

/**
 * Whether a timed-out navigation committed a new document: the page left the URL it had before `goto` and is
 * not a blank tab. A `TimeoutError` alone does not prove it (the response may never have arrived).
 */
export function qaapHeadlessNavigationCommitted(urlBefore: string, urlAfter: string): boolean {
    const after = urlAfter.trim();
    return !!after && after !== 'about:blank' && after !== urlBefore.trim();
}

/**
 * Every page threw during the capture (browser, navigation or screenshot), so there is no evidence either way.
 * A broken app does not throw here: it yields a `failed` smoke result. This note is about the capture, never
 * asks the agent to repair the app, and points the user at the live preview.
 */
export function resolveQaapHeadlessCaptureIncompleteMessage(): string {
    return nls.localize(
        'qaap/headlessCapture/captureIncomplete',
        'Qaap could not capture the preview this time (the page did not finish loading for the headless browser). The app itself may be fine: open the preview to check it.',
    );
}

/** Keep browser launch details in server logs; never expose Chromium argv or host paths in chat. */
export function resolveQaapHeadlessCaptureFailureMessage(_error: unknown): string {
    return nls.localize('qaap/headlessCapture/previewUnavailable', 'Vista previa no disponible');
}

/**
 * Same-shape DOM smoke check as the frontend's validateQaapPreviewDocument, run in the page.
 * The empty-page rule and its selector mirror qaapPreviewHasRenderedMeaningfulElement in
 * packages/qaap-shared-core/src/browser/qaap-preview-visual-validation.ts; keep both in sync.
 */
const PAGE_SMOKE_CHECK = `(() => {
    const issues = [];
    const fatalIssues = [];
    const bodyText = (document.body && (document.body.innerText || document.body.textContent) || '').trim();
    const meaningfulSelector = 'h1, h2, h3, h4, h5, h6, img, svg, canvas, video, picture, button, input, textarea, select, iframe';
    const isFullyTransparent = element => {
        for (let current = element; current; current = current.parentElement) {
            if (parseFloat(getComputedStyle(current).opacity) === 0) { return true; }
        }
        return false;
    };
    const hasRenderedMeaningfulElement = () => {
        for (const element of document.querySelectorAll(meaningfulSelector)) {
            const style = getComputedStyle(element);
            if (style.display === 'none' || style.visibility === 'hidden' || isFullyTransparent(element)) { continue; }
            const rect = element.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) { return true; }
        }
        return false;
    };
    if (bodyText.length < 20 && !hasRenderedMeaningfulElement()) { fatalIssues.push('The page appears empty or contains very little visible text.'); }
    if (!document.querySelector('h1')) { issues.push('No primary page heading (h1) was found.'); }
    const brokenImages = [...document.images].filter(i => i.complete && i.naturalWidth === 0).length;
    if (brokenImages > 0) { issues.push(brokenImages + ' image' + (brokenImages === 1 ? '' : 's') + ' failed to load.'); }
    const hasName = el => !!((el.getAttribute('aria-label') || '').trim()
        || (el.getAttribute('aria-labelledby') || '').trim()
        || (el.getAttribute('title') || '').trim()
        || (el.textContent || '').trim());
    const unnamed = [...document.querySelectorAll('button, [role="button"]')].filter(b => !hasName(b)).length;
    if (unnamed > 0) { issues.push(unnamed + ' button' + (unnamed === 1 ? '' : 's') + ' lack an accessible name.'); }
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 2) {
        issues.push('The page has horizontal overflow at the captured viewport width.');
    }
    const interactive = document.querySelectorAll('a, button, input, textarea, select, [role="button"]').length;
    const allIssues = fatalIssues.concat(issues);
    return {
        status: fatalIssues.length > 0 ? 'failed' : issues.length === 0 ? 'passed' : 'warning',
        readiness: allIssues.length === 0 ? 'render_ready' : 'failed',
        summary: fatalIssues.length > 0
            ? 'Preview render failed with ' + fatalIssues.length + ' blocking finding' + (fatalIssues.length === 1 ? '' : 's') + '.'
            : issues.length === 0
            ? 'Preview loaded and passed the DOM smoke check (' + interactive + ' interactive elements).'
            : 'Preview loaded with ' + issues.length + ' visual/accessibility finding' + (issues.length === 1 ? '' : 's') + '.',
        issues: allIssues,
    };
})()`;

function boundedDiagnostic(value: unknown): string {
    const text = value instanceof Error ? value.message : String(value ?? 'Unknown application error');
    return text.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Unknown application error';
}

/** Applies browser/runtime failures to the DOM result without losing the captured screenshot. */
export function applyQaapHeadlessRuntimeDiagnostics(
    result: QaapPreviewVisualValidationResult,
    diagnostics: readonly string[],
): QaapPreviewVisualValidationResult {
    const unique = [...new Set(diagnostics.map(boundedDiagnostic).filter(Boolean))].slice(0, 20);
    if (unique.length === 0) {
        return result;
    }
    return {
        status: 'failed',
        readiness: 'failed',
        summary: nls.localize(
            'qaap/visualVerification/browserRuntimeErrors',
            'Preview render failed with {0} browser/runtime error(s).',
            unique.length,
        ),
        issues: [...unique, ...result.issues].slice(0, 30),
    };
}

/**
 * Project files (relative, `/`-separated) modified after `sinceMs`, from a bounded walk that skips
 * dependency, VCS and build-output directories.
 */
export async function listQaapPreviewFilesChangedSince(root: string, sinceMs: number): Promise<string[]> {
    const changed: string[] = [];
    let visited = 0;
    const walk = async (dir: string, relative: string, depth: number): Promise<void> => {
        if (depth > QAAP_PREVIEW_CHANGE_WALK_MAX_DEPTH || visited >= QAAP_PREVIEW_CHANGE_WALK_MAX_ENTRIES) {
            return;
        }
        let entries: fs.Dirent[];
        try {
            entries = await fsp.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (++visited > QAAP_PREVIEW_CHANGE_WALK_MAX_ENTRIES) {
                return;
            }
            const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
            if (isQaapPreviewIgnoredPath(childRelative)) {
                continue;
            }
            const childPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(childPath, childRelative, depth + 1);
            } else if (entry.isFile()) {
                try {
                    if ((await fsp.stat(childPath)).mtimeMs > sinceMs) {
                        changed.push(childRelative);
                    }
                } catch {
                    /* removed mid-walk */
                }
            }
        }
    };
    await walk(root, '', 0);
    return changed;
}

/**
 * Whether the settled turn changed code the live dev server only picks up on restart. Such a
 * server still runs the old code (a user preview Qaap started before the turn), so the capture
 * must not reuse it: it would verify stale behaviour and keep failing after a correct fix.
 */
export async function qaapLivePreviewRunsStaleServerCode(
    app: Pick<QaapHeadlessCaptureAppTarget, 'root' | 'launch'>,
    turnStartedAt: number | undefined,
): Promise<boolean> {
    if (turnStartedAt === undefined) {
        return false;
    }
    const devCommand = app.launch
        ? [app.launch.command, ...app.launch.args].join(' ')
        : resolveQaapPreviewDevScript(readPackageJson(app.root));
    if (qaapPreviewCommandRestartsServerItself(devCommand)) {
        return false;
    }
    const changed = await listQaapPreviewFilesChangedSince(app.root, turnStartedAt);
    return changed.some(isQaapPreviewServerSideFile);
}

/** When the turn that produced `targetAgentMessageId` started: its user message, else the reply. */
export function resolveQaapCaptureTurnStartedAt(conv: Pick<QaapAgentConversation, 'messages'>, targetAgentMessageId: string): number | undefined {
    const index = conv.messages.findIndex(message => message.id === targetAgentMessageId);
    if (index < 0) {
        return undefined;
    }
    for (let i = index - 1; i >= 0; i--) {
        if (conv.messages[i]!.role === 'user') {
            return conv.messages[i]!.createdAt;
        }
    }
    return conv.messages[index]!.createdAt;
}

/**
 * Resources the browser requests on its own (tab icon, home-screen icon, crawler policy, devtools
 * source maps) rather than because the app asked for them. A 404 on one of these is not an app
 * defect, so it must never turn visual verification red.
 */
const QAAP_BROWSER_IMPLICIT_RESOURCE_PATHS: readonly RegExp[] = [
    /^\/favicon\.ico$/i,
    /^\/apple-touch-icon(?:-precomposed)?(?:-\d+x\d+)?\.png$/i,
    /^\/robots\.txt$/i,
    /\.map$/i,
];

export function isQaapBrowserImplicitResourceUrl(url: string | undefined): boolean {
    if (!url) {
        return false;
    }
    let pathname: string;
    try {
        pathname = new URL(url, 'http://127.0.0.1').pathname;
    } catch {
        return false;
    }
    return QAAP_BROWSER_IMPLICIT_RESOURCE_PATHS.some(pattern => pattern.test(pathname));
}

const FAILED_RESOURCE_CONSOLE_PATTERN = /^Failed to load resource\b/i;

/**
 * Verification only observes the app: a request that could change the user's data (anything but
 * GET/HEAD/OPTIONS) is refused before it reaches the dev server, whatever the page's scripts try.
 */
export function isQaapHeadlessMutatingRequestMethod(method: string | undefined): boolean {
    const normalized = (method ?? 'GET').toUpperCase();
    return normalized !== 'GET' && normalized !== 'HEAD' && normalized !== 'OPTIONS';
}

/**
 * Navigates one route and combines DOM smoke findings with Playwright's runtime/network truth.
 * A successful HTTP response alone can never produce `passed` when the page throws, rejects,
 * drops a request, or receives a 5xx response. The capture is read-only: mutating requests are
 * blocked, and failures of browser-implicit resources (favicon, robots.txt, source maps) are ignored.
 */
export async function inspectQaapHeadlessPage(
    page: any,
    url: string,
    settleMs: number = PAGE_SETTLE_MS,
): Promise<QaapPreviewVisualValidationResult> {
    const diagnostics: string[] = [];
    const add = (kind: string, message: unknown): void => {
        diagnostics.push(`${kind}: ${boundedDiagnostic(message)}`);
    };
    const blockedRequests = new Set<unknown>();
    const blockedUrls = new Set<string>();
    /** 4xx counts, to attribute console "Failed to load resource" lines that carry no resource URL. */
    let implicitClientErrors = 0;
    let appClientErrors = 0;
    const unattributedLoadFailures: string[] = [];
    const onPageError = (error: unknown): void => add('pageerror', error);
    const onConsole = (message: any): void => {
        if (message.type?.() !== 'error') {
            return;
        }
        const text = String(message.text?.() ?? message);
        if (!FAILED_RESOURCE_CONSOLE_PATTERN.test(text)) {
            add('console.error', text);
            return;
        }
        const resourceUrl: string | undefined = message.location?.()?.url || undefined;
        if (!resourceUrl) {
            unattributedLoadFailures.push(text);
            return;
        }
        if (isQaapBrowserImplicitResourceUrl(resourceUrl) || blockedUrls.has(resourceUrl)) {
            return;
        }
        add('console.error', `${text} (${resourceUrl})`);
    };
    const onRequestFailed = (request: any): void => {
        if (blockedRequests.has(request)) {
            return;
        }
        const requestUrl: string | undefined = request.url?.();
        if (isQaapBrowserImplicitResourceUrl(requestUrl)) {
            return;
        }
        const failure = request.failure?.();
        add('requestfailed', `${requestUrl ?? 'unknown URL'} (${failure?.errorText ?? 'unknown failure'})`);
    };
    const onResponse = (response: any): void => {
        const status = Number(response.status?.());
        const responseUrl: string | undefined = response.url?.();
        const implicit = isQaapBrowserImplicitResourceUrl(responseUrl);
        if (status >= 400 && status < 500) {
            if (implicit) {
                implicitClientErrors++;
            } else {
                appClientErrors++;
            }
        }
        if (status >= 500 && !implicit) {
            add('http', `${status} ${responseUrl ?? 'unknown URL'}`);
        }
    };
    const readOnlyGuard = async (route: any): Promise<void> => {
        const request = route.request();
        try {
            if (isQaapHeadlessMutatingRequestMethod(request.method())) {
                blockedRequests.add(request);
                blockedUrls.add(request.url());
                await route.abort('blockedbyclient');
            } else {
                await route.continue();
            }
        } catch {
            /* page closed mid-request */
        }
    };
    page.on('pageerror', onPageError);
    page.on('console', onConsole);
    page.on('requestfailed', onRequestFailed);
    page.on('response', onResponse);
    if (typeof page.route === 'function') {
        await page.route('**/*', readOnlyGuard);
    }
    await page.addInitScript(`(() => {
        const key = '__qaapHeadlessUnhandledRejections';
        globalThis[key] = [];
        addEventListener('unhandledrejection', event => {
            const reason = event.reason;
            const message = reason && reason.message ? reason.message : String(reason || 'Unknown rejection');
            if (globalThis[key].length < 20) { globalThis[key].push(message.slice(0, 500)); }
        });
    })()`);
    let loadTimedOut = false;
    const urlBeforeNavigation = currentQaapHeadlessPageUrl(page);
    try {
        try {
            await page.goto(url, { waitUntil: 'load', timeout: PAGE_LOAD_TIMEOUT_MS });
        } catch (error) {
            // A dev server compiling on demand (Vite, Next) or a slow third-party asset can hold the `load`
            // event past the timeout while the app has already painted. That is not a broken app: inspect what
            // rendered. A navigation that never reached the server (refused, DNS) still fails the step, and so
            // does one that never committed: the reused page would still show the previous route (or a blank
            // tab), which must not be stored under this route's label.
            if (!isQaapHeadlessNavigationTimeout(error)
                || !qaapHeadlessNavigationCommitted(urlBeforeNavigation, currentQaapHeadlessPageUrl(page))) {
                throw error;
            }
            // Not a runtime diagnostic: those fail the result (and start a repair). A clean page only drops to a warning.
            loadTimedOut = true;
            await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
        }
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined);
        await page.waitForTimeout(settleMs);
        const result = await page.evaluate(PAGE_SMOKE_CHECK) as QaapPreviewVisualValidationResult;
        const rejections = await page.evaluate('globalThis.__qaapHeadlessUnhandledRejections || []')
            .catch(() => []) as string[];
        for (const rejection of rejections) {
            add('unhandledrejection', rejection);
        }
        // A URL-less "Failed to load resource" line is the browser's echo of a 4xx/5xx: when every
        // client error on this page was a browser-implicit resource, it is that echo — drop it.
        if (appClientErrors > 0 || implicitClientErrors === 0) {
            for (const failure of unattributedLoadFailures) {
                add('console.error', failure);
            }
        }
        const checked = applyQaapHeadlessRuntimeDiagnostics(result, diagnostics);
        if (loadTimedOut && checked.status === 'passed') {
            return {
                ...checked,
                status: 'warning',
                readiness: undefined,
                issues: [...checked.issues, nls.localize(
                    'qaap/headlessCapture/loadEventSlow',
                    'The page did not finish loading within {0} s; this capture shows what had rendered by then.',
                    Math.round(PAGE_LOAD_TIMEOUT_MS / 1000),
                )],
            };
        }
        return checked;
    } finally {
        page.off('pageerror', onPageError);
        page.off('console', onConsole);
        page.off('requestfailed', onRequestFailed);
        page.off('response', onResponse);
        if (typeof page.unroute === 'function') {
            await page.unroute('**/*', readOnlyGuard).catch(() => undefined);
        }
    }
}

@injectable()
export class QaapHeadlessVisualCaptureService {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapPreviewSupervisor)
    protected readonly supervisor: QaapPreviewSupervisor;

    @inject(QaapDevPreviewPortRegistry)
    protected readonly previewRegistry: QaapDevPreviewPortRegistry;

    /** Shared port allocator and liveness probes of the claim endpoint. */
    @inject(QaapDevPreviewEndpoint)
    protected readonly previewEndpoint: QaapDevPreviewEndpoint;

    @inject(QaapBrowserDriverRegistry) @optional()
    protected readonly browserDrivers?: QaapBrowserDriverRegistry;

    protected readonly inFlight = new Set<string>();
    /** One headless attempt per settled turn (`conversationId:messageCount`). */
    protected readonly attemptedTurns = new Set<string>();
    /** Successful capture previews are short-lived links, not permanent background processes. */
    protected readonly retainedPreviews = new Map<string, QaapRetainedHeadlessPreview>();
    protected chromiumMissingLogged = false;
    /** Serializes captures — one headless browser at a time. */
    protected queue: Promise<void> = Promise.resolve();

    @postConstruct()
    protected init(): void {
        if (!HEADLESS_CAPTURE_ENABLED) {
            return;
        }
        this.store.onDidChange(event => {
            if ((event.type === 'updated' || event.type === 'created') && event.conversation.visualVerificationPending
                && isQaapConversationWritableHere(event.conversation)) {
                this.schedule(event.conversation.id, event.conversation.messageCount);
            }
        });
        // Startup sweep: settle evidence slots that were pending when the backend last stopped
        // (turns that settled mid-restart, or before this service existed). BOUNDED: an unbounded
        // sweep over a day's backlog once queued a capture per pending conversation right after
        // boot, spawned a dev server for each, pinned the CPU, failed the container healthcheck,
        // and crash-looped the VPS. Only the most recent few are worth settling automatically —
        // older ones settle if/when their conversation becomes active again.
        setTimeout(() => {
            const pending = this.store.list(undefined)
                .filter(summary => summary.visualVerificationPending)
                .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
                .slice(0, STARTUP_SWEEP_MAX_CAPTURES);
            for (const summary of pending) {
                this.schedule(summary.id, summary.messageCount);
            }
        }, STARTUP_SWEEP_DELAY_MS);
    }

    protected schedule(conversationId: string, messageCount: number): void {
        const turnKey = `${conversationId}:${messageCount}`;
        if (this.inFlight.has(conversationId) || this.attemptedTurns.has(turnKey)) {
            return;
        }
        this.attemptedTurns.add(turnKey);
        this.inFlight.add(conversationId);
        this.queue = this.queue
            .then(() => this.captureConversation(conversationId))
            .catch(async error => {
                console.warn('[qaap-headless-visual-capture] capture failed:', error);
                await this.recordHeadlessCaptureFailure(conversationId, error);
            })
            .finally(() => {
                this.inFlight.delete(conversationId);
            });
    }

    /**
     * Uncaught capture failures (Playwright launch, temp-dir IO, etc.) used to leave
     * `[QAAP record]` turns spinning forever — attemptedTurns blocks retry, so settle the
     * evidence slot with a visible note instead.
     */
    protected async recordHeadlessCaptureFailure(conversationId: string, error: unknown): Promise<void> {
        const conv = this.store.get(conversationId);
        if (!conv || !conversationNeedsVisualVerificationEvidence(conv)) {
            return;
        }
        const target = [...conv.messages].reverse().find(message => message.role === 'agent');
        if (!target || agentMessageHasVisualVerificationMarker(target)) {
            return;
        }
        await this.store.recordVisualVerificationFailure(
            conversationId,
            resolveQaapHeadlessCaptureFailureMessage(error),
            target.id,
            false,
        );
    }

    protected async captureConversation(conversationId: string): Promise<void> {
        const conv = this.store.get(conversationId);
        // A task that lives on the other side (it moved) is not captured here: its evidence is written where it lives.
        if (!conv || !isQaapConversationHandoffWritableHere(conv.handoff, resolveQaapHandoffSide()) || !conversationNeedsVisualVerificationEvidence(conv)) {
            return;
        }
        const target = [...conv.messages].reverse().find(message => message.role === 'agent');
        if (!target || agentMessageHasVisualVerificationMarker(target)) {
            return;
        }
        if (this.browserDrivers && !this.browserDrivers.hasActiveDriver(conv.ownerLogin)) {
            await this.store.recordVisualVerificationFailure(
                conversationId,
                nls.localize(
                    'qaap/headlessCapture/browserDriverDisabled',
                    'Automatic visual verification was skipped because no browser driver plugin is enabled. Enable Qaaq Browser in Plugins to capture screenshots and recordings.',
                ),
                target.id,
                false,
            );
            return;
        }
        const captureDirective = parseQaapCaptureDirective(target);
        const chromium = resolveHeadlessChromiumExecutable();
        if (!chromium) {
            if (!this.chromiumMissingLogged) {
                this.chromiumMissingLogged = true;
                console.warn('[qaap-headless-visual-capture] no Chromium binary found; visual evidence is unavailable.');
            }
            await this.store.recordVisualVerificationFailure(
                conversationId,
                resolveQaapHeadlessCaptureFailureMessage(undefined),
                target.id,
                false,
            );
            return;
        }
        const app = resolveHeadlessCaptureAppTarget(conv.cwd);
        if (!app) {
            await this.store.recordVisualVerificationFailure(
                conversationId,
                nls.localize(
                    'qaap/headlessCapture/noRunnablePreview',
                    'No runnable preview target was found. Add a supported entry point or .qaap/preview.json before requesting visual evidence.',
                ),
                target.id,
                // Finding the app to preview is Qaap's job: a miss is a Qaap repair, not a change to ask of the project.
                false,
            );
            return;
        }
        this.releaseRetainedPreview(conversationId);
        let staticServer: http.Server | undefined;
        let supervisedPreviewId: string | undefined;
        let publicPreview: QaapHeadlessPublicPreview | undefined;
        let captureSucceeded = false;
        try {
            let port: number;
            if (app.kind === 'static') {
                const started = await this.startStaticServer(app.root);
                staticServer = started.server;
                port = started.port;
                publicPreview = this.registerPublicPreview(conv, app.root, port);
            } else {
                const staleLiveServer = await qaapLivePreviewRunsStaleServerCode(
                    app,
                    resolveQaapCaptureTurnStartedAt(conv, target.id),
                );
                publicPreview = await this.reserveScriptPreview(conv, app, { skipLivePreview: staleLiveServer });
                const ready = await this.ensureScriptServer(app, publicPreview);
                if (ready.ok) {
                    supervisedPreviewId = ready.startedPreviewId;
                    port = ready.port;
                    if (publicPreview && supervisedPreviewId) {
                        this.previewRegistry.attachProcess(
                            publicPreview.record.previewId,
                            publicPreview.ownerLogin,
                            this.supervisor.describe(supervisedPreviewId)?.processId,
                        );
                    }
                } else {
                    // The dev script did not yield a reachable port, but the app may still be a
                    // plain static site behind a wrapper script — serve it in-process instead of
                    // giving up (a landing page's `dev: http-server` counts on exactly this).
                    const staticRoot = [app.root, conv.cwd].find(dir => fs.existsSync(path.join(dir, 'index.html')));
                    if (!staticRoot) {
                        await this.store.recordVisualVerificationFailure(
                            conversationId,
                            nls.localize(
                                'qaap/headlessCapture/devServerNotReady',
                                'The dev server did not become ready for the capture: {0}',
                                ready.reason,
                            ),
                            target.id,
                            false,
                        );
                        return;
                    }
                    if (publicPreview?.registeredByCapture) {
                        this.previewRegistry.releasePreview(publicPreview.record.previewId, publicPreview.ownerLogin);
                    }
                    publicPreview = undefined;
                    const started = await this.startStaticServer(staticRoot);
                    staticServer = started.server;
                    port = started.port;
                    publicPreview = this.registerPublicPreview(conv, staticRoot, port);
                }
            }
            const previewUrl = publicPreview
                ? buildQaapIdentityPreviewUrl('', publicPreview.record.previewId, deriveVisualFlowSteps(conv)[0] ?? '/')
                : undefined;
            if (captureDirective.mode === 'video') {
                captureSucceeded = await this.recordFlowVideo(conversationId, conv, target.id, port, previewUrl);
            } else {
                captureSucceeded = await this.captureFlow(conversationId, conv, target.id, port, previewUrl);
            }
            if (captureSucceeded && publicPreview?.registeredByCapture) {
                this.retainPublicPreview(conversationId, publicPreview, staticServer, supervisedPreviewId);
                staticServer = undefined;
                supervisedPreviewId = undefined;
                publicPreview = undefined;
            }
        } finally {
            staticServer?.close();
            if (supervisedPreviewId) {
                this.supervisor.stop(supervisedPreviewId);
            }
            if (publicPreview?.registeredByCapture) {
                this.previewRegistry.releasePreview(publicPreview.record.previewId, publicPreview.ownerLogin);
            }
        }
    }

    protected retainPublicPreview(
        conversationId: string,
        preview: QaapHeadlessPublicPreview,
        staticServer?: http.Server,
        supervisedPreviewId?: string,
    ): void {
        this.releaseRetainedPreview(conversationId);
        const expiryTimer = setTimeout(
            () => this.releaseRetainedPreview(conversationId),
            qaapHeadlessPublicPreviewLeaseMs(),
        );
        expiryTimer.unref?.();
        this.retainedPreviews.set(conversationId, {
            conversationId,
            ownerLogin: preview.ownerLogin,
            preview,
            staticServer,
            supervisedPreviewId,
            retainedAt: Date.now(),
            expiryTimer,
        });
        const owned = [...this.retainedPreviews.values()]
            .filter(retained => retained.ownerLogin === preview.ownerLogin)
            .sort((left, right) => left.retainedAt - right.retainedAt);
        for (const retained of owned.slice(0, Math.max(0, owned.length - MAX_RETAINED_PREVIEWS_PER_OWNER))) {
            this.releaseRetainedPreview(retained.conversationId);
        }
    }

    protected releaseRetainedPreview(conversationId: string): void {
        const retained = this.retainedPreviews.get(conversationId);
        if (!retained) {
            return;
        }
        this.retainedPreviews.delete(conversationId);
        clearTimeout(retained.expiryTimer);
        retained.staticServer?.close();
        if (retained.supervisedPreviewId) {
            this.supervisor.stop(retained.supervisedPreviewId);
        }
        this.previewRegistry.releasePreview(retained.preview.record.previewId, retained.ownerLogin);
    }

    /**
     * The preview a script app is captured on. Worktree threads share the framework port with
     * their sibling threads, so a port that merely answers HTTP proves nothing: reuse only a live
     * preview registered for the same root (this thread's own first, else the project's shared one), otherwise reserve
     * a fresh port through the claim endpoint's allocator. Undefined when no safe port is free.
     */
    protected async reserveScriptPreview(
        conv: QaapAgentConversation,
        app: QaapHeadlessCaptureAppTarget,
        options?: { readonly skipLivePreview?: boolean },
    ): Promise<QaapHeadlessPublicPreview | undefined> {
        const ownerLogin = conv.ownerLogin ?? QAAP_SKIP_AUTH_USER_LOGIN;
        const root = canonicalizeQaapPreviewRoot(app.root);
        // A live server that predates the turn's server-code change runs the old code: capture on
        // a fresh server of our own instead (the user's preview is restarted by the Work Hub).
        const live = options?.skipLivePreview
            ? undefined
            : await this.findLiveConversationPreview(conv.id, ownerLogin, root);
        if (live) {
            return {
                identity: {
                    userId: live.userId,
                    workspaceId: live.workspaceId,
                    projectId: live.projectId,
                    conversationId: live.conversationId,
                    processId: live.processId,
                    previewId: live.previewId,
                },
                ownerLogin,
                record: live,
                registeredByCapture: false,
            };
        }
        const identity = this.freshCaptureIdentity(conv, ownerLogin);
        const record = await this.previewEndpoint.allocatePreviewPort({ ...identity, ownerLogin, root }, app.expectedPort);
        return record && { identity, ownerLogin, record, registeredByCapture: true };
    }

    /**
     * Most recently touched live process preview of this owner + canonical root: this conversation's
     * own record first, then a sibling conversation's, since a project shares one dev server.
     */
    protected async findLiveConversationPreview(
        conversationId: string,
        ownerLogin: string,
        root: string,
    ): Promise<(QaapDevPreviewRecord & QaapProcessPreviewIdentity) | undefined> {
        const conversation = normalizeQaapPreviewConversationId(conversationId);
        const sameRoot = this.previewRegistry.records()
            .filter((record): record is QaapDevPreviewRecord & QaapProcessPreviewIdentity => record.ownerLogin === ownerLogin
                && record.root === root
                && isQaapProcessPreviewIdentity(record))
            .sort((left, right) => right.touchedAt - left.touchedAt);
        const candidates = [
            ...sameRoot.filter(record => normalizeQaapPreviewConversationId(record.conversationId) === conversation),
            ...sameRoot.filter(record => normalizeQaapPreviewConversationId(record.conversationId) !== conversation),
        ];
        for (const record of candidates) {
            if (!this.previewEndpoint.isPreviewProcessDead(record)
                && await this.previewEndpoint.probeLocalDevServer(record.port, ownerLogin)) {
                return record;
            }
        }
        return undefined;
    }

    /**
     * The capture's own preview identity, with any leftover of a previous capture (crashed job,
     * changed app root) stopped and released: a stale registration would block re-registering it,
     * and a stale supervised child would be returned by `start` instead of a server on the new port.
     */
    protected freshCaptureIdentity(
        conv: QaapAgentConversation,
        ownerLogin: string,
    ): QaapProcessPreviewIdentity & { readonly previewId: string } {
        const identity = resolveQaapPreviewIdentity({
            userId: ownerLogin,
            workspaceId: conv.cwd,
            projectId: conv.cwd,
            conversationId: conv.id,
            processId: `visual-${conv.id}`,
        });
        this.supervisor.stop(identity.previewId);
        this.previewRegistry.releasePreview(identity.previewId, ownerLogin);
        return identity;
    }

    /** Registers an in-process static capture server as an identity-scoped preview so transcript links can open it. */
    protected registerPublicPreview(
        conv: QaapAgentConversation,
        root: string,
        port: number,
    ): QaapHeadlessPublicPreview | undefined {
        const ownerLogin = conv.ownerLogin ?? QAAP_SKIP_AUTH_USER_LOGIN;
        const identity = this.freshCaptureIdentity(conv, ownerLogin);
        const record = this.previewRegistry.register({
            ...identity,
            ownerLogin,
            root: canonicalizeQaapPreviewRoot(root),
            port,
        });
        return record
            ? { identity, ownerLogin, record, registeredByCapture: true }
            : undefined;
    }

    /**
     * Reuses the conversation's live preview as-is; otherwise starts the app via the supervisor on
     * the port reserved for this capture and waits until that port answers.
     */
    protected async ensureScriptServer(
        app: QaapHeadlessCaptureAppTarget,
        preview: QaapHeadlessPublicPreview | undefined,
    ): Promise<{ ok: true; port: number; startedPreviewId?: string } | { ok: false; reason: string }> {
        if (!preview) {
            return { ok: false, reason: 'no safe dev-preview port is available' };
        }
        const port = preview.record.port;
        if (!preview.registeredByCapture) {
            return { ok: true, port };
        }
        // Identity-keyed, never the global `legacy-port-<port>` supervisor key: capture servers
        // must not collide with (or be mistaken for) user preview processes.
        const { identity } = preview;
        const startedPreviewId = identity.previewId;
        const launch = app.launch ? materializeQaapPreviewLaunchPlan(app.launch, port) : undefined;
        await this.supervisor.start(app.root, port, {
            previewId: startedPreviewId,
            projectId: identity.projectId,
            userId: identity.userId,
            workspaceId: identity.workspaceId,
            conversationId: identity.conversationId,
            processId: identity.processId,
            ownerLogin: preview.ownerLogin,
        }, launch);
        const waited = await waitForQaapPreviewServer({
            answers: () => this.isStartedServerLive(startedPreviewId, port),
            exited: () => this.supervisor.describe(startedPreviewId)?.status === 'exited',
            timeoutMs: SERVER_READY_TIMEOUT_MS,
            intervalMs: SERVER_PROBE_INTERVAL_MS,
        });
        if (waited.ok) {
            return { ok: true, port, startedPreviewId };
        }
        if (waited.reason === 'exited') {
            const snapshot = this.supervisor.describe(startedPreviewId);
            const tail = snapshot?.stderrTail?.slice(-3).join(' ').trim();
            this.supervisor.stop(startedPreviewId);
            return { ok: false, reason: tail || `the dev process exited (code ${snapshot?.exitCode ?? '?'})` };
        }
        this.supervisor.stop(startedPreviewId);
        return { ok: false, reason: `nothing answered on port ${port} within ${SERVER_READY_TIMEOUT_MS / 1000}s` };
    }

    /**
     * Whether the server started for `previewId` answers on `port` while its supervised child is neither
     * exited nor being stopped. A port that still answers during a shutdown is not a server to capture.
     */
    protected async isStartedServerLive(previewId: string, port: number): Promise<boolean> {
        const snapshot = this.supervisor.describe(previewId);
        if (snapshot?.status === 'exited' || snapshot?.stopRequested === true) {
            return false;
        }
        return this.probePort(port);
    }

    protected probePort(port: number): Promise<boolean> {
        const probeHost = (host: string): Promise<boolean> => new Promise(resolve => {
            const request = http.get({ host, port, path: '/', timeout: 2000 }, response => {
                response.resume();
                resolve(true);
            });
            request.on('timeout', () => {
                request.destroy();
                resolve(false);
            });
            request.on('error', () => resolve(false));
        });
        return probeHost('127.0.0.1').then(ok => ok || probeHost('::1'));
    }

    /** Minimal read-only static file server for `index.html` workspaces, bound to loopback. */
    protected startStaticServer(root: string): Promise<{ server: http.Server; port: number }> {
        const server = http.createServer(async (request, response) => {
            try {
                const filePath = await resolveQaapStaticPreviewFile(root, request.url ?? '/');
                if (!filePath) {
                    response.writeHead(403).end();
                    return;
                }
                const body = await fsp.readFile(filePath);
                const types: Record<string, string> = {
                    '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript',
                    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json',
                };
                response.writeHead(200, {
                    'Content-Type': types[path.extname(filePath)] ?? 'application/octet-stream',
                    'X-Content-Type-Options': 'nosniff',
                });
                response.end(body);
            } catch {
                response.writeHead(404).end();
            }
        });
        return new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                const address = server.address();
                if (address && typeof address === 'object') {
                    resolve({ server, port: address.port });
                } else {
                    reject(new Error('static server did not report a port'));
                }
            });
        });
    }

    protected async captureFlow(
        conversationId: string,
        conv: QaapAgentConversation,
        targetAgentMessageId: string,
        port: number,
        previewUrl?: string,
    ): Promise<boolean> {
        const { chromium } = loadPlaywrightCore();
        const launchEnv = await prepareHeadlessChromiumLaunchEnv();
        let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
        try {
            browser = await chromium.launch({
                executablePath: resolveHeadlessChromiumExecutable(),
                headless: true,
                args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
                env: launchEnv.env,
            });
            const context = await browser.newContext({ viewport: { ...CAPTURE_VIEWPORT } });
            const page = await context.newPage();
            const steps = deriveVisualFlowSteps(conv);
            const captured: { label: string; evidenceId: string; result: QaapPreviewVisualValidationResult }[] = [];
            const skipped: string[] = [];
            for (const step of steps) {
                try {
                    const result = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}${step}`);
                    let png: Buffer = await page.screenshot({ fullPage: true, type: 'png' });
                    if (png.length > MAX_EVIDENCE_BYTES) {
                        png = await page.screenshot({ fullPage: false, type: 'png' });
                    }
                    const evidenceId = await this.store.saveVisualEvidenceImage(conversationId, png);
                    if (!evidenceId) {
                        throw new Error('the evidence store rejected the image');
                    }
                    captured.push({ label: step, evidenceId, result });
                } catch (error) {
                    console.warn(`[qaap-headless-visual-capture] could not capture ${step}:`, error);
                    skipped.push(step);
                }
            }
            if (captured.length === 0) {
                await this.store.recordVisualVerificationFailure(
                    conversationId,
                    resolveQaapHeadlessCaptureIncompleteMessage(),
                    targetAgentMessageId,
                    false,
                );
                return false;
            }
            if (skipped.length > 0) {
                const first = captured[0];
                captured[0] = {
                    ...first,
                    result: {
                        ...first.result,
                        // A route the capture could not reach is a capture gap, not proof the app is broken.
                        status: first.result.status === 'failed' ? 'failed' : 'warning',
                        // Warnings are not render-ready (see QaapPreviewVisualValidationResult.readiness).
                        readiness: first.result.readiness === 'render_ready' ? undefined : first.result.readiness,
                        issues: [...first.result.issues, ...skipped.map(route => nls.localize(
                            'qaap/headlessCapture/couldNotCaptureRoute',
                            'Could not capture route {0}.',
                            route,
                        ))],
                    },
                };
            }
            return (await this.store.recordVisualVerificationFlow(
                conversationId,
                captured,
                targetAgentMessageId,
                previewUrl,
            )) !== undefined;
        } finally {
            await browser?.close().catch(() => undefined);
            await launchEnv.cleanup();
        }
    }

    /**
     * `[QAAP record]`: one continuous webm of the walked routes — each page is loaded, settled,
     * and smoothly scrolled top-to-bottom, so motion, transitions, and below-the-fold content
     * show up where a static screenshot cannot.
     */
    protected async recordFlowVideo(
        conversationId: string,
        conv: QaapAgentConversation,
        targetAgentMessageId: string,
        port: number,
        previewUrl?: string,
    ): Promise<boolean> {
        const { chromium } = loadPlaywrightCore();
        const videoDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qaap-visual-video-'));
        const launchEnv = await prepareHeadlessChromiumLaunchEnv();
        let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
        let videoPath: string | undefined;
        const stepResults: { label: string; result: QaapPreviewVisualValidationResult }[] = [];
        const skipped: string[] = [];
        try {
            browser = await chromium.launch({
                executablePath: resolveHeadlessChromiumExecutable(),
                headless: true,
                args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
                env: launchEnv.env,
            });
            const context = await browser.newContext({
                viewport: { ...CAPTURE_VIEWPORT },
                recordVideo: { dir: videoDir, size: { ...CAPTURE_VIEWPORT } },
            });
            const page = await context.newPage();
            const video = page.video();
            for (const step of deriveVisualFlowSteps(conv)) {
                try {
                    const result = await inspectQaapHeadlessPage(page, `http://127.0.0.1:${port}${step}`);
                    stepResults.push({ label: step, result });
                    // Scroll tour: reveal the page gradually so the recording shows all content.
                    await page.evaluate(`new Promise(resolve => {
                        const total = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
                        if (total === 0) { resolve(undefined); return; }
                        let y = 0;
                        const tick = () => {
                            y = Math.min(total, y + Math.max(12, total / 90));
                            window.scrollTo(0, y);
                            if (y >= total) { resolve(undefined); } else { requestAnimationFrame(tick); }
                        };
                        requestAnimationFrame(tick);
                    })`);
                    await page.waitForTimeout(800);
                } catch (error) {
                    console.warn(`[qaap-headless-visual-capture] could not record ${step}:`, error);
                    skipped.push(step);
                }
            }
            await context.close();
            videoPath = video ? await video.path() : undefined;
        } finally {
            await browser?.close().catch(() => undefined);
            await launchEnv.cleanup();
        }
        try {
            if (stepResults.length === 0 || !videoPath) {
                await this.store.recordVisualVerificationFailure(
                    conversationId,
                    resolveQaapHeadlessCaptureIncompleteMessage(),
                    targetAgentMessageId,
                    false,
                );
                return false;
            }
            if (skipped.length > 0) {
                const first = stepResults[0];
                stepResults[0] = {
                    ...first,
                    result: {
                        ...first.result,
                        status: first.result.status === 'failed' ? 'failed' : 'warning',
                        // Warnings are not render-ready (see QaapPreviewVisualValidationResult.readiness).
                        readiness: first.result.readiness === 'render_ready' ? undefined : first.result.readiness,
                        issues: [...first.result.issues, ...skipped.map(route => nls.localize(
                            'qaap/headlessCapture/couldNotRecordRoute',
                            'Could not record route {0}.',
                            route,
                        ))],
                    },
                };
            }
            const evidenceId = await this.store.saveVisualEvidenceVideo(conversationId, videoPath);
            if (!evidenceId) {
                await this.store.recordVisualVerificationFailure(
                    conversationId,
                    nls.localize(
                        'qaap/headlessCapture/videoStoreRejected',
                        'The recorded video could not be stored (size cap or storage limit reached).',
                    ),
                    targetAgentMessageId,
                    false,
                );
                return false;
            }
            return (await this.store.recordVisualVerificationVideo(
                conversationId,
                evidenceId,
                stepResults,
                targetAgentMessageId,
                previewUrl,
            )) !== undefined;
        } finally {
            await fsp.rm(videoDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }
}

export interface QaapHeadlessChromiumLaunchEnv {
    readonly env: Record<string, string>;
    readonly cleanup: () => Promise<void>;
}

/**
 * Chromium's crashpad handler initializes its database under `XDG_CONFIG_HOME`/`HOME` and aborts
 * (`--database is required` / SIGTRAP) on read-only tenant root filesystems where `HOME=/home/theia`
 * cannot be written. Point `HOME`, `XDG_CONFIG_HOME`, and `XDG_CACHE_HOME` at a fresh writable
 * directory under `tmpRoot` and remove it once the browser exits.
 */
export async function prepareHeadlessChromiumLaunchEnv(
    baseEnv: NodeJS.ProcessEnv = process.env,
    tmpRoot: string = os.tmpdir(),
): Promise<QaapHeadlessChromiumLaunchEnv> {
    const homeDir = await fsp.mkdtemp(path.join(tmpRoot, 'qaap-chromium-home-'));
    const configDir = path.join(homeDir, 'config');
    const cacheDir = path.join(homeDir, 'cache');
    await Promise.all([
        fsp.mkdir(configDir, { recursive: true }),
        fsp.mkdir(cacheDir, { recursive: true }),
    ]);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(baseEnv)) {
        if (typeof value === 'string') {
            env[key] = value;
        }
    }
    env.HOME = homeDir;
    env.XDG_CONFIG_HOME = configDir;
    env.XDG_CACHE_HOME = cacheDir;
    return {
        env,
        cleanup: async () => {
            await fsp.rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
        },
    };
}
