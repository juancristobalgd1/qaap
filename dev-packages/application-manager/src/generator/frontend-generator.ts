// *****************************************************************************
// Copyright (C) 2017 TypeFox and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/* eslint-disable @stylistic/indent */

import { EOL } from 'os';
import { AbstractGenerator, GeneratorOptions } from './abstract-generator';
import { existsSync, readFileSync } from 'fs';
import * as fs from 'fs-extra';

interface WebAppManifestIcon {
    readonly src: string;
    readonly sizes: string;
    readonly type?: string;
    readonly purpose?: string;
}

interface PwaShortcut {
    readonly name: string;
    readonly shortName?: string;
    readonly url: string;
    readonly description?: string;
    readonly icons?: readonly WebAppManifestIcon[];
}

interface AppleTouchIcon {
    readonly src: string;
    /** Optional `<link sizes="..."/>` value (e.g. `180x180`). iOS Safari uses this to pick the best icon. */
    readonly sizes?: string;
}

interface PwaManifestConfig {
    readonly name?: string;
    readonly shortName?: string;
    readonly description?: string;
    readonly id?: string;
    readonly lang?: string;
    readonly dir?: 'ltr' | 'rtl' | 'auto';
    readonly display?: string;
    readonly displayOverride?: readonly string[];
    readonly orientation?: string;
    readonly startUrl?: string;
    readonly scope?: string;
    readonly themeColor?: string;
    readonly backgroundColor?: string;
    readonly icons?: readonly WebAppManifestIcon[];
    /**
     * iOS Safari-specific icons emitted as `<link rel="apple-touch-icon" sizes="...">`. iOS does NOT
     * read the manifest icons reliably for the home-screen icon - the highest-priority cue is the
     * `apple-touch-icon` link. Provide 180x180 (iPhone) and optionally 167x167 (iPad Pro) entries.
     */
    readonly appleTouchIcons?: readonly AppleTouchIcon[];
    readonly shortcuts?: readonly PwaShortcut[];
    readonly categories?: readonly string[];
    readonly preferRelatedApplications?: boolean;
    /**
     * When `true` (default), a service worker is generated and registered so the app is
     * installable as a PWA (Chromium installability criteria require an active SW with a
     * `fetch` handler). Set to `false` to opt out (e.g. embedded contexts where SW scope
     * would conflict).
     */
    readonly serviceWorker?: boolean;
}

/**
 * `qaapMobile` field of an extension package's `package.json` (read from the already-collected
 * extension packages, exactly like `theiaExtensions`). Describes the mobile-only frontend entry
 * (`index-mobile.js` -> `bundle-mobile.js`) that must never load IDE code.
 */
export interface QaapMobileConfig {
    /** Package names whose frontend modules are part of the mobile entry (desktop order is kept). */
    readonly frontendModules: readonly string[];
    /**
     * Removed from the mobile entry even when allowlisted: a package name (all its modules) or one
     * module path (`<package name>/<path inside the package>`, e.g. an IDE-only half of a split module).
     */
    readonly exclude: readonly string[];
    /**
     * Frontend modules that only the mobile entry loads (never `theiaExtensions`, so desktop never
     * sees them), e.g. mobile replacements of IDE services. Each one is inserted right after the
     * module path `after` when that module is part of the mobile entry, else appended at the end.
     */
    readonly mobileOnly: readonly QaapMobileOnlyModule[];
}

export interface QaapMobileOnlyModule {
    /** `<package name>/<path inside the package>`, resolvable from the application. */
    readonly module: string;
    readonly after?: string;
}

export class FrontendGenerator extends AbstractGenerator {

    /** Browser/OS chrome color when `prefers-color-scheme: dark` (VS Code editor background). */
    protected static readonly PWA_THEME_COLOR_DARK = '#1e1e1e';
    /** Browser/OS chrome color when `prefers-color-scheme: light`. */
    protected static readonly PWA_THEME_COLOR_LIGHT = '#ffffff';

    async generate(options?: GeneratorOptions): Promise<void> {
        await this.write(this.pck.frontend('index.html'), await this.compileIndexHtml(this.pck.targetFrontendModules));
        await this.write(this.pck.frontend('index.js'), this.compileIndexJs(this.pck.targetFrontendModules, this.pck.targetFrontendPreloadModules));
        await this.generateMobileIndex();
        await this.write(this.pck.frontend('secondary-window.html'), this.compileSecondaryWindowHtml());
        await this.write(this.pck.frontend('secondary-index.js'), this.compileSecondaryIndexJs(this.pck.secondaryWindowModules));
        if (this.pck.isBrowser() || this.pck.isBrowserOnly()) {
            await this.write(this.pck.frontend('manifest.webmanifest'), this.compileWebAppManifest());
            if (this.isServiceWorkerEnabled()) {
                await this.write(this.pck.frontend('service-worker.js'), this.compileServiceWorker());
            } else {
                await this.removeGeneratedServiceWorker();
            }
        }
        if (this.pck.isElectron()) {
            await this.write(this.pck.frontend('preload.js'), this.compilePreloadJs());
        }
    }

    /**
     * The `qaapMobile` configuration, taken from the first collected extension package that declares
     * one (`@theia/qaap-product`). `undefined` when no package does, e.g. apps without the Qaap product.
     */
    protected getQaapMobileConfig(): QaapMobileConfig | undefined {
        for (const extensionPackage of this.pck.extensionPackages) {
            const raw = (extensionPackage.raw as { qaapMobile?: Partial<QaapMobileConfig> }).qaapMobile;
            if (raw && Array.isArray(raw.frontendModules)) {
                return {
                    frontendModules: raw.frontendModules,
                    exclude: Array.isArray(raw.exclude) ? raw.exclude : [],
                    mobileOnly: Array.isArray(raw.mobileOnly) ? raw.mobileOnly.filter(entry => entry && typeof entry.module === 'string') : []
                };
            }
        }
        return undefined;
    }

    /** Writes `index-mobile.js` next to `index.js` (browser target only); removes a stale one otherwise. */
    protected async generateMobileIndex(): Promise<void> {
        const target = this.pck.frontend('index-mobile.js');
        const config = this.pck.isBrowser() ? this.getQaapMobileConfig() : undefined;
        if (!config) {
            if (await fs.pathExists(target)) {
                await fs.remove(target);
            }
            return;
        }
        await this.write(target, this.compileMobileIndexJs(
            this.addMobileOnlyModules(this.filterMobileModules(this.pck.targetFrontendModules, config), config),
            this.filterMobileModules(this.pck.targetFrontendPreloadModules, config)
        ));
    }

    /**
     * Keeps the entries of `modules` (desktop order) whose package is allowlisted and neither the package
     * nor the module path itself is excluded. A module path is `<package name>/<path inside the package>`.
     */
    protected addMobileOnlyModules(modules: Map<string, string>, config: QaapMobileConfig): Map<string, string> {
        const entries = [...modules.entries()];
        config.mobileOnly.forEach((mobileOnly, index) => {
            const entry: [string, string] = [`frontendMobileOnly_${index + 1}`, mobileOnly.module];
            const afterIndex = mobileOnly.after ? entries.findIndex(([, modulePath]) => modulePath === mobileOnly.after) : -1;
            if (afterIndex === -1) {
                entries.push(entry);
            } else {
                entries.splice(afterIndex + 1, 0, entry);
            }
        });
        return new Map(entries);
    }

    protected filterMobileModules(modules: Map<string, string>, config: QaapMobileConfig): Map<string, string> {
        const allowed = new Set(config.frontendModules);
        const excluded = new Set(config.exclude);
        const result = new Map<string, string>();
        for (const [key, modulePath] of modules) {
            const segments = modulePath.split('/');
            const packageName = modulePath.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
            if (allowed.has(packageName) && !excluded.has(packageName) && !excluded.has(modulePath)) {
                result.set(key, modulePath);
            }
        }
        return result;
    }

    protected compileIndexPreload(frontendModules: Map<string, string>): string {
        const template = this.pck.props.generator.config.preloadTemplate;
        if (!template) {
            return '';
        }

        // Support path to html file
        if (existsSync(template)) {
            return readFileSync(template).toString();
        }

        return template;
    }

    /** Qaap apps load bundle.js via qaap-login-gate.js (auth before IDE startup). */
    protected usesQaapLoginGate(): boolean {
        const deps = this.pck.pck.dependencies ?? {};
        return '@theia/qaap-product' in deps;
    }

    protected compileIndexScriptTag(): string {
        if (this.usesQaapLoginGate()) {
            return '<script type="text/javascript" src="./qaap-login-gate.js" charset="utf-8"></script>';
        }
        return '<script type="text/javascript" src="./bundle.js" charset="utf-8"></script>';
    }

    protected async compileIndexHtml(frontendModules: Map<string, string>): Promise<string> {
        const appIcon = this.pck.props.frontend.config.applicationIcon?.trim();
        const htmlSplashClass = appIcon ? ' class="theia-splash-branded"' : '';
        return `<!DOCTYPE html>
<html lang="en"${htmlSplashClass}>

<head>${await this.compileIndexHead(frontendModules)}
</head>

<body>
    <div class="theia-preload">${this.compileIndexPreload(frontendModules)}</div>
    ${this.compileIndexScriptTag()}
</body>

</html>`;
    }

    protected async compileIndexHead(frontendModules: Map<string, string>): Promise<string> {
        const appName = this.pck.props.frontend.config.applicationName;
        const appIcon = this.pck.props.frontend.config.applicationIcon?.trim();
        const isWebTarget = this.pck.isBrowser() || this.pck.isBrowserOnly();
        const appleTouchIconTags = this.compileAppleTouchIconLinks(appIcon);
        const pwaConfig = this.getPwaManifestConfig();
        const description = pwaConfig?.description?.trim();
        const appleTitle = pwaConfig?.shortName?.trim() || appName;
        const descriptionTag = description
            ? `\n  <meta name="description" content="${this.escapeHtmlAttribute(description)}">`
            : '';
        const iconLines = appIcon || appleTouchIconTags
            ? `
  ${appIcon ? `<meta name="application-icon" content="${this.escapeHtmlAttribute(appIcon)}">
  <link rel="icon" href="${this.escapeHtmlAttribute(appIcon)}">` : ''}${appleTouchIconTags}`
            : '';
        const splashBranding = appIcon ? this.compileSplashBrandingScript() : '';
        const pwaHead = isWebTarget ? this.compilePwaHeadFragment(appleTitle) : '';
        const swRegister = isWebTarget && this.isServiceWorkerEnabled() ? this.compileServiceWorkerRegistration() : '';
        // When the Qaap login gate is active, bundle.js is loaded dynamically by the gate
        // after auth verification. bundle.css (4+ MB) is render-blocking in <head> — the
        // browser won't paint the splash until it downloads and parses the full stylesheet.
        // Switch to a non-blocking pattern: preload + async load, so the splash and login
        // gate render immediately using inline critical CSS while bundle.css loads in the
        // background. A <noscript> fallback keeps the stylesheet for non-JS clients.
        const usesLoginGate = this.usesQaapLoginGate();
        const splashCriticalCss = usesLoginGate ? this.compileSplashCriticalCss() : '';
        const bundleCssTag = usesLoginGate
            ? '<link rel="preload" href="./bundle.css" as="style" onload="this.onload=null;this.rel=\'stylesheet\'">'
            + '<noscript><link rel="stylesheet" href="./bundle.css"></noscript>'
            : '<link rel="stylesheet" href="./bundle.css">';
        return `
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">${descriptionTag}${pwaHead}
  <meta name="application-name" content="${this.escapeHtmlAttribute(appName)}">${iconLines}${splashBranding}${swRegister}${splashCriticalCss}
  ${bundleCssTag}
  <title>${this.escapeHtmlAttribute(appName)}</title>`;
    }

    /**
     * Web App Manifest for installable PWA (browser targets only).
     *
     * Targets full Chromium installability:
     *  - `name`, `short_name`, `start_url`, `scope`, `display`, `theme_color`, `background_color`
     *  - icons of at least 192x192 and 512x512 px (the Chromium minimum)
     *  - explicit `id` (stable app identity across `start_url` changes)
     *  - explicit `prefer_related_applications: false`
     *  - separate `purpose: "any"` and `purpose: "maskable"` icon entries (auto-split from a combined
     *    `"any maskable"` purpose when consumer config doesn't separate them)
     */
    protected compileWebAppManifest(): string {
        const pwaConfig = this.getPwaManifestConfig();
        const appName = pwaConfig?.name ?? this.pck.props.frontend.config.applicationName;
        const appIcon = this.pck.props.frontend.config.applicationIcon?.trim();
        const shortName = pwaConfig?.shortName ?? (appName.length > 12 ? appName.slice(0, 12).trimEnd() : appName);
        const manifest: Record<string, unknown> = {
            id: pwaConfig?.id ?? pwaConfig?.startUrl ?? './',
            name: appName,
            short_name: shortName,
            lang: pwaConfig?.lang ?? 'en',
            dir: pwaConfig?.dir ?? 'auto',
            display: pwaConfig?.display ?? 'standalone',
            display_override: pwaConfig?.displayOverride
                ? [...pwaConfig.displayOverride]
                : ['window-controls-overlay', 'standalone', 'minimal-ui', 'browser'],
            start_url: pwaConfig?.startUrl ?? './',
            scope: pwaConfig?.scope ?? './',
            orientation: pwaConfig?.orientation ?? 'any',
            theme_color: pwaConfig?.themeColor ?? FrontendGenerator.PWA_THEME_COLOR_DARK,
            background_color: pwaConfig?.backgroundColor ?? FrontendGenerator.PWA_THEME_COLOR_DARK,
            prefer_related_applications: pwaConfig?.preferRelatedApplications ?? false
        };
        if (pwaConfig?.description?.trim()) {
            manifest.description = pwaConfig.description.trim();
        }
        if (pwaConfig?.categories?.length) {
            manifest.categories = [...pwaConfig.categories];
        }
        if (pwaConfig?.shortcuts?.length) {
            manifest.shortcuts = pwaConfig.shortcuts.map(s => ({
                name: s.name,
                ...(s.shortName ? { short_name: s.shortName } : {}),
                url: s.url,
                ...(s.description ? { description: s.description } : {}),
                ...(s.icons?.length ? { icons: s.icons } : {})
            }));
        }
        const icons = this.buildManifestIcons(pwaConfig?.icons, appIcon);
        if (icons.length) {
            manifest.icons = icons;
        }
        return JSON.stringify(manifest, undefined, 4) + '\n';
    }

    /**
     * Builds the manifest icon array, splitting combined `"any maskable"` purposes into separate
     * entries (Chrome and Lighthouse recommend declaring `any` and `maskable` independently so the
     * browser can pick the right asset for each surface).
     */
    protected buildManifestIcons(
        configured: readonly WebAppManifestIcon[] | undefined,
        appIcon: string | undefined
    ): WebAppManifestIcon[] {
        if (configured?.length) {
            const split: WebAppManifestIcon[] = [];
            for (const icon of configured) {
                const purposes = (icon.purpose ?? 'any').split(/\s+/).filter(Boolean);
                if (purposes.length > 1) {
                    for (const purpose of purposes) {
                        split.push({ ...icon, purpose });
                    }
                } else {
                    split.push(icon);
                }
            }
            return split;
        }
        if (!appIcon) {
            return [];
        }
        const mime = this.inferImageMimeType(appIcon);
        const base: WebAppManifestIcon = {
            src: appIcon,
            sizes: '192x192 512x512',
            ...(mime ? { type: mime } : {}),
            purpose: 'any'
        };
        return [base, { ...base, purpose: 'maskable' }];
    }

    protected getPwaManifestConfig(): PwaManifestConfig | undefined {
        return this.pck.props.frontend.config.pwa as PwaManifestConfig | undefined;
    }

    /**
     * PWA service worker generation. Off when `pwa.serviceWorker === false`, when
     * `QAAP_DISABLE_SERVICE_WORKER` is set, or by default for `mode: 'development'` builds
     * (local iteration — stale SW caches mask fresh `bundle.js`). Set
     * `QAAP_ENABLE_SERVICE_WORKER=1` to keep the SW in development builds.
     */
    protected isServiceWorkerEnabled(): boolean {
        if (this.getPwaManifestConfig()?.serviceWorker === false) {
            return false;
        }
        const disable = process.env.QAAP_DISABLE_SERVICE_WORKER?.trim();
        if (disable === '1' || disable === 'true') {
            return false;
        }
        if (this.options.mode === 'development') {
            const enable = process.env.QAAP_ENABLE_SERVICE_WORKER?.trim();
            return enable === '1' || enable === 'true';
        }
        return this.getPwaManifestConfig()?.serviceWorker !== false;
    }

    protected async removeGeneratedServiceWorker(): Promise<void> {
        const swPath = this.pck.frontend('service-worker.js');
        if (await fs.pathExists(swPath)) {
            await fs.remove(swPath);
        }
    }

    /**
     * Cache-busting version used in the SW cache keys.  We prefer the package version + a
     * `BUILD_VERSION` env var (set by CI) so each deployment invalidates the previous shell cache.
     * Development builds without `BUILD_VERSION` stamp a unique id on each generate so local
     * rebuilds evict `qaap-runtime-*` / `qaap-shell-*` caches even when the package version is unchanged.
     */
    protected resolveServiceWorkerVersion(): string {
        const pkgVersion = (this.pck.pck as { version?: string }).version ?? '0.0.0';
        const buildId = this.resolveServiceWorkerBuildId();
        return buildId ? `${pkgVersion}+${buildId}` : pkgVersion;
    }

    /** Development stamp, taken once per generator instance so the page and its worker agree on it. */
    protected developmentBuildStamp: string | undefined;

    /**
     * Id of the build this generate run produces, or `undefined` when none is known (a production
     * generate without `BUILD_VERSION` / `VERCEL_GIT_COMMIT_SHA`). The page and its worker are generated
     * in the same run and must read the same id, so the development stamp is memoised per instance.
     */
    protected resolveServiceWorkerBuildId(): string | undefined {
        const envBuildId = process.env.BUILD_VERSION?.trim() || process.env.VERCEL_GIT_COMMIT_SHA?.trim();
        if (envBuildId) {
            return envBuildId;
        }
        if (this.options.mode === 'development') {
            this.developmentBuildStamp ??= `dev-${Date.now()}`;
            return this.developmentBuildStamp;
        }
        return undefined;
    }

    /** JSON literal that is safe to embed in an inline `<script>` (no `<`, so no `</script>` breakout). */
    protected inlineJsonString(value: string): string {
        return JSON.stringify(value).replace(/</g, '\\u003c');
    }

    /**
     * Inline script registering the PWA service worker. Kept tiny and runs as early as possible so
     * the SW is active before user interaction (Chromium's installability heuristic prefers SWs
     * that activated quickly). The browser itself enforces secure-context requirements - we don't
     * second-guess it with a hostname check so that `http://` LAN previews still attempt registration
     * (the navigator will reject it cleanly and our `.catch` swallows the warning).
     */
    protected compileServiceWorkerRegistration(): string {
        // The build this page belongs to. Empty when no build id is known: the page then reloads on every
        // controllerchange, as it always did, because it cannot tell whether the new worker is the same build.
        const pageVersion = this.resolveServiceWorkerBuildId() ? this.resolveServiceWorkerVersion() : '';
        const js = [
            '(function(){',
            'if(!(\'serviceWorker\' in navigator))return;',
            'var swUrl="./service-worker.js";',
            'var register=function(){',
            'navigator.serviceWorker.register(swUrl,{scope:"./"}).then(function(reg){',
            // Periodically poll for updates so long-lived IDE sessions pick up new builds.
            'try{setInterval(function(){reg.update().catch(function(){});},60*60*1000);}catch(_){}',
            // The first visit loads bundle.js, CSS and chunks before the SW controls the page, so the
            // SW never sees (or caches) them and the next offline open would get the shell without
            // its code. Once the SW is active, hand it the same-origin code / font URLs this page
            // already loaded (now, and again after boot has pulled its lazy chunks).
            'var warm=function(){try{var sw=navigator.serviceWorker.controller||(reg.active);',
            'if(!sw||typeof performance==="undefined")return;',
            'var urls=performance.getEntriesByType("resource").map(function(e){return e.name;})',
            '.filter(function(u){try{var p=new URL(u);return p.origin===location.origin&&/\\.(?:js|css|woff2?|ttf|wasm)$/i.test(p.pathname);}catch(_){return false;}});',
            'if(urls.length)sw.postMessage({type:"CACHE_URLS",urls:urls});}catch(_){}};',
            'navigator.serviceWorker.ready.then(function(){warm();setTimeout(warm,15000);}).catch(function(){});}',
            ').catch(function(err){console.warn("[pwa] service worker registration failed (likely insecure context)",err&&err.message||err);});',
            '};',
            // Register ASAP - waiting for `load` delays SW activation, which hurts Chromium's
            // "installability" heuristic (the install banner won't appear until the SW controls the page).
            'if(document.readyState!=="loading"){register();}else{document.addEventListener("DOMContentLoaded",register,{once:true});}',
            // Reload once when a new SW takes over so the page is consistent with cached assets, unless the
            // new worker runs the build this page was generated with: the page already has that code, and a
            // reload would boot the frontend a second time. The first install also fires controllerchange
            // (clients.claim() on an uncontrolled page): nothing was served by an older SW then, and a reload
            // would start the frontend a second time while it is still booting.
            'var hadController=!!navigator.serviceWorker.controller;',
            'var reloaded=false;',
            `var pageVersion=${this.inlineJsonString(pageVersion)};`,
            'var asked=0;',
            'var reloadPage=function(){reloaded=true;try{location.reload();}catch(_){}};',
            'navigator.serviceWorker.addEventListener("controllerchange",function(){',
            'if(!hadController){hadController=true;return;}',
            'if(reloaded)return;',
            'if(window.location.search.indexOf("qaap_oauth=")>=0)return;',
            'var sw=navigator.serviceWorker.controller;',
            'if(!pageVersion||!sw){reloadPage();return;}',
            // Only the newest question decides: an answer to an older one is ignored once a newer
            // controllerchange has started its own question.
            'var id=++asked;',
            'var settled=false;',
            'var decide=function(same){if(settled)return;settled=true;if(id===asked&&!same&&!reloaded)reloadPage();};',
            // An older worker never answers GET_VERSION, so the timeout treats silence as a different build.
            'try{var channel=new MessageChannel();',
            'channel.port1.onmessage=function(event){decide(!!event.data&&event.data.version===pageVersion);};',
            'sw.postMessage({type:"GET_VERSION"},[channel.port2]);',
            'setTimeout(function(){decide(false);},2000);',
            '}catch(_){decide(false);}',
            '});',
            '})();'
        ].join('');
        return `\n  <script type="text/javascript">${js}</script>`;
    }

    /**
     * Body of the service worker. Hand-written vanilla JS (NOT bundled), targeting modern evergreen
     * browsers. Strategy:
     *  - Precache a tiny app shell (HTML, manifest, icons, login gate) on `install`.
     *  - Warm the runtime cache with the code the page loaded before the SW controlled it (`CACHE_URLS`).
     *  - Navigation requests: network-first, fall back to cached shell when offline (SPA behaviour).
     *  - Application code (`bundle.js`, webpack chunks, `bundle.css`): network-first, cache as offline fallback.
     *  - Other static assets (workers, fonts, media, icons, wasm): stale-while-revalidate.
     *  - Everything else (WebSocket upgrades, plugin endpoints, file streaming, auth, APIs, sourcemaps,
     *    non-GET, Range requests) is passed through to the network untouched.
     *  - Old version caches are evicted on `activate`.
     *  - `SKIP_WAITING` message lets the page request immediate activation when the user agrees.
     */
    protected compileServiceWorker(): string {
        const cachePrefix = this.pck.props.frontend.config.applicationName
            ?.toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'theia';
        const version = this.resolveServiceWorkerVersion();
        const appIcon = this.pck.props.frontend.config.applicationIcon?.trim();
        const pwaIcons = this.getPwaManifestConfig()?.icons ?? [];
        const shellExtras = new Set<string>([
            './',
            './index.html',
            './manifest.webmanifest'
        ]);
        if (appIcon) {
            shellExtras.add(appIcon.startsWith('./') || appIcon.startsWith('/') || /^https?:\/\//i.test(appIcon) ? appIcon : './' + appIcon);
        }
        for (const icon of pwaIcons) {
            shellExtras.add(icon.src);
        }
        const shellList = JSON.stringify([...shellExtras]);
        return `/* eslint-disable */
/**
 * Auto-generated PWA service worker. Edit \`FrontendGenerator.compileServiceWorker\` instead.
 *
 * Caching strategy summary:
 *   - install: precache the app shell (index.html, manifest, branding icons).
 *   - first visit: the page posts the code / fonts it already loaded (CACHE_URLS) so the runtime
 *     cache has them before the next offline open.
 *   - activate: evict caches that don't match the current version.
 *   - navigations: network-first with an offline fallback to the cached shell.
 *   - application code (js/css): network-first so a redeploy is always served consistently.
 *   - content-hashed chunks (chunk-HASH.js/css): cache-first (immutable); the entries bundle.js and
 *     bundle-mobile.js stay network-first.
 *   - other static assets (wasm/fonts/media/icons): stale-while-revalidate, same-origin only.
 *   - non-GET, Range requests, WebSocket-adjacent and plugin/file/api endpoints: pass-through.
 */
'use strict';

const VERSION = ${JSON.stringify(version)};
const PREFIX = ${JSON.stringify(cachePrefix)};
const SHELL_CACHE = PREFIX + '-shell-' + VERSION;
const RUNTIME_CACHE = PREFIX + '-runtime-' + VERSION;
const SHELL_ASSETS = ${shellList};

// Endpoints that must never be served from cache. These are dynamic, websocket-adjacent, plugin
// runtime or auth surfaces - intercepting them would break the IDE.
const BYPASS_PATHS = [
    /\\/services(?:\\/|$)/,
    /\\/sockjs(?:\\/|$)/,
    /\\/hostedPlugin(?:\\/|$)/,
    /\\/webview(?:\\/|$)/,
    /\\/plugin(?:s|-)?(?:\\/|$)/,
    /\\/file(?:s)?(?:\\/|$)/,
    /\\/api(?:\\/|$)/,
    /\\/oauth(?:\\/|$)/,
    /\\/auth(?:\\/|$)/,
    /\\/qaap(?:\\/|$)/,
    /\\/qaap-(?:github-)?oauth(?:\\/|$)/,
    // Live previews of the user's own app (identity and legacy port routes). Their bytes change on
    // every edit while URLs such as style.css?v=4 stay the same, so caching them here served stale
    // images and kept another app's responses in Qaap's own cache.
    /\\/qaap-(?:preview|dev)(?:\\/|$)/,
    /\\.hot-update\\./,
    /\\.map$/
];

// Application code: bundle.js, webpack chunks and bundle.css. Served network-first so a fresh
// deploy is always picked up as a consistent whole.
const SCRIPT_EXT = /\\.(?:js|css)(?:$|\\?)/i;
// esbuild content-hashed chunks (chunk-<HASH>.js|css): the name changes whenever the bytes do, so they
// are immutable and served cache-first. The entries bundle.js and bundle-mobile.js stay network-first
// (they are not chunk- names) and always name the current chunks. The runtime cache is versioned, so a
// new epoch/build evicts them on activate.
const HASHED_CHUNK = /\\/chunk-[A-Za-z0-9_-]{6,}\\.(?:js|css)$/;
// Immutable-ish assets: safe to serve stale while revalidating.
const ASSET_EXT = /\\.(?:woff2?|ttf|otf|eot|svg|png|jpg|jpeg|gif|webp|ico|wasm)(?:$|\\?)/i;

self.addEventListener('install', event => {
    // Take over as soon as installed so a redeployed build reaches open tabs without
    // waiting for every tab to close (otherwise stale assets linger for the whole session).
    self.skipWaiting();
    event.waitUntil((async () => {
        const cache = await caches.open(SHELL_CACHE);
        await Promise.all(SHELL_ASSETS.map(async url => {
            try {
                await cache.add(new Request(url, { cache: 'reload', credentials: 'same-origin' }));
            } catch (err) {
                // Non-fatal - missing shell assets shouldn't block install.
                console.warn('[sw] failed to precache', url, err);
            }
        }));
    })());
});

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(names
            .filter(name => name.startsWith(PREFIX + '-') && name !== SHELL_CACHE && name !== RUNTIME_CACHE)
            .map(name => caches.delete(name)));
        if (self.registration.navigationPreload) {
            try { await self.registration.navigationPreload.enable(); } catch (_) { /* not supported */ }
        }
        await self.clients.claim();
    })());
});

self.addEventListener('message', event => {
    const data = event.data;
    if (!data) return;
    if (data === 'SKIP_WAITING' || data.type === 'SKIP_WAITING') {
        self.skipWaiting();
    }
    if (data.type === 'GET_VERSION') {
        // The page compares this with the version it was generated with before it decides to reload.
        const port = event.ports && event.ports[0];
        if (port) {
            port.postMessage({ version: VERSION });
        }
    }
    if (data.type === 'CACHE_URLS' && Array.isArray(data.urls)) {
        event.waitUntil(warmRuntimeCache(data.urls));
    }
});

// The page loaded its code before this SW controlled it, so fetch never saw those requests. Cache
// what it reports (same rules as fetch: same-origin, not bypassed, code / static assets only) so the
// next offline open has the code the shell needs, not just index.html.
async function warmRuntimeCache(urls) {
    const cache = await caches.open(RUNTIME_CACHE);
    await Promise.all(urls.slice(0, 500).map(async raw => {
        let url;
        try { url = new URL(raw, self.location.href); } catch (_) { return; }
        if (url.origin !== self.location.origin) return;
        if (BYPASS_PATHS.some(rx => rx.test(url.pathname))) return;
        if (!SCRIPT_EXT.test(url.pathname) && !ASSET_EXT.test(url.pathname)) return;
        const req = new Request(url.href, { credentials: 'same-origin' });
        if (await cache.match(req)) return;
        try {
            const res = await fetch(req);
            if (res && res.ok && (res.type === 'basic' || res.type === 'default')) {
                await cache.put(req, res);
            }
        } catch (_) { /* offline or gone: nothing to warm */ }
    }));
}

self.addEventListener('fetch', event => {
    const req = event.request;
    if (req.method !== 'GET') return;
    if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;
    if (req.headers.has('range')) return;

    let url;
    try { url = new URL(req.url); } catch (_) { return; }
    if (url.origin !== self.location.origin) return;
    if (BYPASS_PATHS.some(rx => rx.test(url.pathname))) {
        // Navigation preload is on: a navigation the worker leaves unanswered is fetched twice (the
        // preload and the browser's own request). One-shot URLs break on that, e.g. the OAuth
        // callback consumes its state on the first hit and fails the second. Answer bypassed
        // navigations with the preload itself (uncached).
        if (req.mode === 'navigate' && event.preloadResponse) {
            event.respondWith(Promise.resolve(event.preloadResponse).then(res => res || fetch(req)));
        }
        return;
    }

    if (req.mode === 'navigate' || (req.destination === '' && req.headers.get('accept')?.includes('text/html'))) {
        event.respondWith(handleNavigate(event));
        return;
    }
    if (HASHED_CHUNK.test(url.pathname)) {
        event.respondWith(cacheFirst(req));
        return;
    }
    if (SCRIPT_EXT.test(url.pathname)) {
        event.respondWith(networkFirst(req));
        return;
    }
    if (ASSET_EXT.test(url.pathname)) {
        event.respondWith(staleWhileRevalidate(req));
    }
});

// Network-first for application code. A stale bundle.js references webpack chunk names that a
// newer deploy no longer serves; that mismatch fails chunk loading and hangs the IDE on the
// splash screen forever. The cache is only an offline fallback here.
async function networkFirst(req) {
    const cache = await caches.open(RUNTIME_CACHE);
    try {
        const res = await fetch(req);
        if (res && res.ok && (res.type === 'basic' || res.type === 'default')) {
            cache.put(req, res.clone()).catch(() => {});
        }
        return res;
    } catch (_) {
        const cached = await cache.match(req);
        return cached || new Response('', { status: 504, statusText: 'Gateway Timeout' });
    }
}

// Cache-first for content-hashed chunks: a hit never touches the network; a miss is fetched and stored.
async function cacheFirst(req) {
    const cache = await caches.open(RUNTIME_CACHE);
    const cached = await cache.match(req);
    if (cached) return cached;
    try {
        const res = await fetch(req);
        if (res && res.ok && (res.type === 'basic' || res.type === 'default')) {
            cache.put(req, res.clone()).catch(() => {});
        }
        return res;
    } catch (_) {
        return new Response('', { status: 504, statusText: 'Gateway Timeout' });
    }
}

async function handleNavigate(event) {
    const req = event.request;
    try {
        const preload = event.preloadResponse ? await event.preloadResponse : undefined;
        if (preload) return preload;
        return await fetch(req);
    } catch (_) {
        const cache = await caches.open(SHELL_CACHE);
        const cached = (await cache.match(req)) || (await cache.match('./index.html')) || (await cache.match('./'));
        return cached || new Response('Offline', { status: 503, statusText: 'Offline', headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
}

async function staleWhileRevalidate(req) {
    const cache = await caches.open(RUNTIME_CACHE);
    const cached = await cache.match(req);
    const network = fetch(req).then(res => {
        if (res && res.ok && (res.type === 'basic' || res.type === 'default')) {
            cache.put(req, res.clone()).catch(() => {});
        }
        return res;
    }).catch(() => undefined);
    return cached || (await network) || new Response('', { status: 504, statusText: 'Gateway Timeout' });
}

// Web Push (Qaap): show notifications when the tab is in the background.
self.addEventListener('push', event => {
    let payload = { title: 'Qaap', body: '', tag: 'qaap' };
    try {
        payload = event.data ? Object.assign(payload, event.data.json()) : payload;
    } catch (_) { /* ignore malformed payload */ }
    const title = payload.title || 'Qaap';
    const options = { body: payload.body || '', tag: payload.tag || 'qaap', data: payload };
    event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    const data = event.notification.data || {};
    const route = data.route;
    event.waitUntil((async () => {
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        if (clients.length > 0) {
            await clients[0].focus();
            // Tell the live app where to navigate (it may have been backgrounded, not closed).
            if (route) {
                clients[0].postMessage({
                    type: 'qaap-notification-route',
                    route: route,
                    conversationId: data.conversationId,
                    cwd: data.cwd,
                });
            }
            return;
        }
        // No window open — carry the route as query params for the fresh page to read.
        if (!route) {
            await self.clients.openWindow('./');
            return;
        }
        const params = new URLSearchParams({ qaap_route: route });
        if (data.conversationId) params.set('qaap_conversation', data.conversationId);
        if (data.cwd) params.set('qaap_cwd', data.cwd);
        await self.clients.openWindow('./?' + params.toString());
    })());
});
`;
    }

    /**
     * Emits the `<link rel="apple-touch-icon">` tags that iOS Safari uses for the home-screen icon.
     * Priority order:
     *   1. Explicit `pwa.appleTouchIcons` array (preferred — emits one tag per entry, with `sizes`).
     *   2. PNG entry in `pwa.icons` whose `sizes` exactly contains `180x180` (iPhone size).
     *   3. Any 192x192 or 512x512 PNG in `pwa.icons`.
     *   4. The generic `applicationIcon` as a last resort.
     *
     * Returns an HTML fragment (possibly empty) ready to splice into the `<head>`.
     */
    protected compileAppleTouchIconLinks(appIcon: string | undefined): string {
        const pwaConfig = this.getPwaManifestConfig();
        const explicit = pwaConfig?.appleTouchIcons;
        if (explicit?.length) {
            return '\n  ' + explicit.map(entry => {
                const explicitSizes = entry.sizes?.trim();
                const explicitSizesAttr = explicitSizes ? ` sizes="${this.escapeHtmlAttribute(explicitSizes)}"` : '';
                return `<link rel="apple-touch-icon"${explicitSizesAttr} href="${this.escapeHtmlAttribute(entry.src)}">`;
            }).join('\n  ');
        }
        const icons = pwaConfig?.icons ?? [];
        const candidate = icons.find(i => i.type === 'image/png' && / 180x180(?:$|\s)/.test(' ' + i.sizes))
            ?? icons.find(i => i.type === 'image/png' && /(?:^|\s)(192x192|512x512)(?:\s|$)/.test(i.sizes))
            ?? (appIcon ? { src: appIcon, sizes: '' } as AppleTouchIcon : undefined);
        if (!candidate) {
            return '';
        }
        const sizes = (candidate.sizes ?? '').trim().split(/\s+/).find(s => /^\d+x\d+$/.test(s));
        const sizesAttr = sizes ? ` sizes="${this.escapeHtmlAttribute(sizes)}"` : '';
        return `\n  <link rel="apple-touch-icon"${sizesAttr} href="${this.escapeHtmlAttribute(candidate.src)}">`;
    }

    protected inferImageMimeType(iconPath: string): string | undefined {
        const lower = iconPath.split('?')[0].toLowerCase();
        if (lower.endsWith('.svg')) {
            return 'image/svg+xml';
        }
        if (lower.endsWith('.png')) {
            return 'image/png';
        }
        if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
            return 'image/jpeg';
        }
        if (lower.endsWith('.webp')) {
            return 'image/webp';
        }
        if (lower.endsWith('.ico')) {
            return 'image/x-icon';
        }
        return undefined;
    }

    protected compilePwaHeadFragment(appleTitle?: string): string {
        const light = FrontendGenerator.PWA_THEME_COLOR_LIGHT;
        const dark = FrontendGenerator.PWA_THEME_COLOR_DARK;
        const js = [
            '(function(){',
            'function syncPwaChrome(){var d=window.matchMedia(\'(prefers-color-scheme: dark)\').matches;',
            `var tc=d?${JSON.stringify(dark)}:${JSON.stringify(light)};`,
            'var sb=d?\'black-translucent\':\'default\';',
            'var m=document.querySelector(\'meta[name="theme-color"]:not([media])\');if(m){m.setAttribute(\'content\',tc);}',
            'm=document.querySelector(\'meta[name="apple-mobile-web-app-status-bar-style"]\');if(m){m.setAttribute(\'content\',sb);}',
            '}',
            'syncPwaChrome();',
            'try{window.matchMedia(\'(prefers-color-scheme: dark)\').addEventListener(\'change\',syncPwaChrome);}catch(_){}',
            '})();'
        ].join('');
        const appleTitleTag = appleTitle
            ? `\n  <meta name="apple-mobile-web-app-title" content="${this.escapeHtmlAttribute(appleTitle)}">`
            : '';
        return `
  <link rel="manifest" href="./manifest.webmanifest">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="default">${appleTitleTag}
  <meta name="theme-color" content="${light}" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="${dark}" media="(prefers-color-scheme: dark)">
  <meta name="theme-color" content="${light}">
  <script type="text/javascript">${js}</script>`;
    }

    /**
     * Resolves `meta[name="application-icon"]` against `document.baseURI`, then sets `--theia-preload-logo-url`,
     * `--theia-workbench-brand-logo-url` (empty editor watermark), and the favicon link. Relative paths in `url()`
     * inside `bundle.css` would otherwise resolve against the stylesheet URL and can fail for `./media/...`;
     * an absolute URL avoids that.
     */
    protected compileSplashBrandingScript(): string {
        const js = [
            '(function(){try{',
            'var m=document.querySelector(\'meta[name="application-icon"]\');',
            'var r=m&&m.getAttribute(\'content\');',
            'if(!r)return;',
            'var h=r.trim();',
            'if(!h)return;',
            'var u=(/^https?:\\/\\//i.test(h)||h.startsWith(\'data:\')||h.startsWith(\'/\'))?h:new URL(h,document.baseURI).href;',
            'document.documentElement.classList.add(\'theia-splash-branded\');',
            'document.documentElement.style.setProperty(\'--theia-preload-spinner-content\',\'none\');',
            'document.documentElement.style.setProperty(\'--theia-preload-spinner-animation\',\'none\');',
            'document.documentElement.style.setProperty(\'--theia-preload-logo-url\',\'url(\' + JSON.stringify(u) + \')\');',
            'document.documentElement.style.setProperty(\'--theia-workbench-brand-logo-url\',\'url(\' + JSON.stringify(u) + \')\');',
            'var l=document.querySelector(\'link[rel="icon"]\');',
            'if(l){l.setAttribute(\'href\',u);}',
            '}catch(_){}})();'
        ].join('');
        return `\n  <script type="text/javascript">${js}</script>`;
    }

    /**
     * Inline critical CSS for the splash screen and Work Hub boot guard.
     * Rendered immediately in <head> so the splash / login gate paints without
     * waiting for bundle.css (4+ MB) to download and parse.
     */
    /* eslint-disable max-len -- critical CSS is intentionally serialized for inline boot output. */
    protected compileSplashCriticalCss(): string {
        const css = [
            '.theia-preload{position:absolute;inset:0;z-index:50000;background:var(--theia-editor-background,#f5f5f5);display:flex;justify-content:center;align-items:center;transition:opacity .8s}',
            '.theia-preload::after{content:"\\eb19";font:normal normal normal 72px/1 codicon;color:#777;animation:1s theia-preload-rotate infinite}',
            '@keyframes theia-preload-rotate{0%{transform:rotate(0)}100%{transform:rotate(360deg)}}',
            '.theia-preload.theia-hidden{opacity:0}',
            'html.theia-splash-branded .theia-preload{background-image:var(--theia-preload-logo-url);background-size:60px 60px;background-repeat:no-repeat;background-position:center}',
            'html.theia-splash-branded .theia-preload::after{content:var(--theia-preload-spinner-content,"\\eb19");animation:var(--theia-preload-spinner-animation,1s theia-preload-rotate infinite)}',
            'html.theia-mobile-workhub-boot,html.theia-mobile-workhub-boot body{background:#f5f5f5!important}',
            'html.theia-mobile-workhub-boot #theia-app-shell,html.theia-mobile-workhub-boot #theia-top-panel,html.theia-mobile-workhub-boot #theia-left-content-panel,html.theia-mobile-workhub-boot #theia-right-content-panel,html.theia-mobile-workhub-boot #theia-bottom-content-panel,html.theia-mobile-workhub-boot #theia-bottom-split-panel,html.theia-mobile-workhub-boot .theia-mobile-workbench-top-bar,html.theia-mobile-workhub-boot .theia-mobile-bottom-chrome-host,html.theia-mobile-workhub-boot #theia-statusBar,html.theia-mobile-workhub-boot .theia-mobile-bottom-bar{visibility:hidden!important;pointer-events:none!important}',
            'body.theia-mobile-mod-workhub-composer-header #theia-main-content-panel,body.theia-mobile-mod-workhub-composer-header #theia-top-panel,body.theia-mobile-mod-workhub-composer-header #theia-left-content-panel,body.theia-mobile-mod-workhub-composer-header #theia-right-content-panel,body.theia-mobile-mod-workhub-composer-header #theia-bottom-content-panel,body.theia-mobile-mod-workhub-composer-header #theia-bottom-split-panel{visibility:hidden!important;pointer-events:none!important}',
            'body.theia-mobile-mod-workhub-hide-ide-side-panels #theia-left-content-panel,body.theia-mobile-mod-workhub-hide-ide-side-panels #theia-right-content-panel,body.theia-mobile-mod-workhub-hide-ide-side-panels #theia-bottom-content-panel,body.theia-mobile-mod-workhub-hide-ide-side-panels #theia-bottom-split-panel{visibility:hidden!important;pointer-events:none!important}'
        ].join('');
        return `\n  <style id="qaap-splash-critical">${css}</style>`;
    }
    /* eslint-enable max-len */

    /** Frontend config bootstrap shared by the desktop and the mobile entry (identical output). */
    protected compileFrontendConfigPrelude(): string {
        return `\
function applyApplicationNameFromMeta(cfg) {
    try {
        const meta = typeof document !== 'undefined' && document.querySelector('meta[name="application-name"]');
        const fromMeta = meta && meta.getAttribute('content');
        if (fromMeta && fromMeta.trim()) {
            cfg.applicationName = fromMeta.trim();
        }
    } catch {
        /* ignore: meta may be unavailable in non-browser contexts */
    }
}
function applyApplicationIconFromMeta(cfg) {
    try {
        const meta = typeof document !== 'undefined' && document.querySelector('meta[name="application-icon"]');
        const fromMeta = meta && meta.getAttribute('content');
        if (fromMeta && fromMeta.trim()) {
            cfg.applicationIcon = fromMeta.trim();
        }
    } catch {
        /* ignore: meta may be unavailable in non-browser contexts */
    }
}
const __theiaFrontendConfig = ${this.prettyStringify(this.pck.props.frontend.config)};
applyApplicationNameFromMeta(__theiaFrontendConfig);
applyApplicationIconFromMeta(__theiaFrontendConfig);
FrontendApplicationConfigProvider.set(__theiaFrontendConfig);`;
    }

    /**
     * Everything the emitted code requires ahead of the `await preload(container)` that ends the
     * preload phase runs while the localization data is still missing. A module of '@theia/core'
     * required there has to be listed in 'dev-packages/private-eslint-plugin/util/preload-phase-modules.json',
     * which is what the '@theia/preload-localization-check' ESLint rule checks such modules against.
     * The test of that list runs this generator and fails when the two drift apart.
     */
    protected compileIndexJs(frontendModules: Map<string, string>, frontendPreloadModules: Map<string, string>): string {
        return `\
// @ts-check
import 'reflect-metadata';
import { Container } from '@theia/core/shared/inversify';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
${this.emitStartupLogger('Frontend', 'frontend page start')}
${this.emitStartupLog('loading modules...')}

${this.compileFrontendConfigPrelude()}

${this.ifMonaco(() => `
self.MonacoEnvironment = {
    getWorkerUrl: function (moduleId, label) {
        return './editor.worker.js';
    }
}`)}

function load(container, jsModule) {
    return Promise.resolve(jsModule)
        .then(containerModule => container.load(containerModule.default));
}

function reportError(message, reason) {
    console.error(message);
    if (reason) {
        console.error(reason);
    }
}

/**
 * Loads the \`frontendPreload\` modules and runs the \`Preloader\`.
 * Resolves to \`false\` if the frontend cannot start.
 */
async function preload(container) {
    let preloadModulesLoaded = false;
    try {
${Array.from(frontendPreloadModules.values(), jsModulePath => `\
        await load(container, import('${jsModulePath}'));`).join(EOL)}
        preloadModulesLoaded = true;
    } catch (reason) {
        reportError('Failed to run preload scripts.', reason);
    }
${this.ifElectron(`
    // The window loads while the backend is still starting, and the Preloader makes the first connection to it.
    // The port is resolved once the preload modules are loaded, so that they can rebind the resolver.
    try {
        const { ElectronBackendPortResolver } = await import('@theia/core/lib/electron-browser/messaging/electron-backend-port-resolver');
        await container.get(ElectronBackendPortResolver).resolve();
        ${this.emitStartupLog('backend port resolved')}
    } catch (reason) {
        reportError('Failed to resolve the backend port.', reason);
        return false;
    }
`)}
    if (preloadModulesLoaded) {
        try {
            const { Preloader } = await import('@theia/core/lib/browser/preload/preloader');
            const preloader = container.get(Preloader);
            await preloader.initialize();
        } catch (reason) {
            reportError('Failed to run preload scripts.', reason);
        }
    }
    return true;
}

export default (async () => {
    const { messagingFrontendModule } = await import('@theia/core/lib/${this.pck.isBrowser() || this.pck.isBrowserOnly()
                ? 'browser/messaging/messaging-frontend-module'
                : 'electron-browser/messaging/electron-messaging-frontend-module'}');
    const container = new Container();
    container.load(messagingFrontendModule);
    ${this.ifBrowserOnly(`const { messagingFrontendOnlyModule } = await import('@theia/core/lib/browser-only/messaging/messaging-frontend-only-module');
    container.load(messagingFrontendOnlyModule);`)}

    ${this.emitStartupLog('container created')}

    if (!await preload(container)) {
        return;
    }
    ${this.emitStartupLog('preloaded')}

    ${this.ifMonaco(() => `
    const { MonacoInit } = await import('@theia/monaco/lib/browser/monaco-init');
    `)};

    const { FrontendApplication } = await import('@theia/core/lib/browser');
    const { frontendApplicationModule } = await import('@theia/core/lib/browser/frontend-application-module');
    const { loggerFrontendModule } = await import('@theia/core/lib/browser/logger-frontend-module');

    container.load(frontendApplicationModule);
    ${this.pck.ifBrowserOnly(`const { frontendOnlyApplicationModule } = await import('@theia/core/lib/browser-only/frontend-only-application-module');
    container.load(frontendOnlyApplicationModule);`)}

    container.load(loggerFrontendModule);
    ${this.ifBrowserOnly(`const { loggerFrontendOnlyModule } = await import('@theia/core/lib/browser-only/logger-frontend-only-module');
    container.load(loggerFrontendOnlyModule);`)}

    ${this.emitStartupLog('core modules loaded')}

    try {
${Array.from(frontendModules.values(), jsModulePath => `\
        await load(container, import('${jsModulePath}'));`).join(EOL)}
        ${this.ifMonaco(() => `
        MonacoInit.init(container);
        `)};
        ${this.emitStartupLog('modules loaded')}
        await start();
    } catch (reason) {
        console.error('Failed to start the frontend application.');
        if (reason) {
            console.error(reason);
        }
    }

    function start() {
        (window['theia'] = window['theia'] || {}).container = container;
        ${this.emitStartupLog('resolving application')}
        const application = container.get(FrontendApplication);
        ${this.emitStartupLog('application resolved')}
        return application.start();
    }
})();
`;
    }

    /**
     * The mobile-only entry. It deliberately has no Monaco (`MonacoEnvironment`, `MonacoInit`), no
     * plugin host preload and loads only the allowlisted frontend modules, in desktop order.
     * `window.__qaapEntry` is set before any extension module loads, so every module can tell which entry
     * booted; the static imports above it are only reflect-metadata, inversify and the config provider.
     */
    protected compileMobileIndexJs(frontendModules: Map<string, string>, frontendPreloadModules: Map<string, string>): string {
        // Monaco is bootstrapped only while a `@theia/monaco` module is still allowlisted (ratchet in
        // scripts/qaap-mobile-bundle-budget.json); the editor worker is then created lazily by Monaco.
        const withMonaco = [...frontendModules.values()].some(modulePath => modulePath.startsWith('@theia/monaco/'));
        return `\
// @ts-check
import 'reflect-metadata';
import { Container } from '@theia/core/shared/inversify';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
window.__qaapEntry = 'mobile';
${this.emitStartupLogger('Frontend (mobile)', 'frontend page start')}
${this.emitStartupLog('loading modules...')}

${this.compileFrontendConfigPrelude()}
${withMonaco ? `
self.MonacoEnvironment = {
    getWorkerUrl: function (moduleId, label) {
        return './editor.worker.js';
    }
}
` : ''}
function load(container, jsModule) {
    return Promise.resolve(jsModule)
        .then(containerModule => container.load(containerModule.default));
}

async function preload(container) {
    try {
${Array.from(frontendPreloadModules.values(), jsModulePath => `\
        await load(container, import('${jsModulePath}'));`).join(EOL)}
        const { Preloader } = await import('@theia/core/lib/browser/preload/preloader');
        const preloader = container.get(Preloader);
        await preloader.initialize();
    } catch (reason) {
        console.error('Failed to run preload scripts.');
        if (reason) {
            console.error(reason);
        }
    }
}

export default (async () => {
    const { messagingFrontendModule } = await import('@theia/core/lib/browser/messaging/messaging-frontend-module');
    const container = new Container();
    container.load(messagingFrontendModule);

    ${this.emitStartupLog('container created')}

    await preload(container);
    ${this.emitStartupLog('preloaded')}
${withMonaco ? `
    const { MonacoInit } = await import('@theia/monaco/lib/browser/monaco-init');
` : ''}
    const { FrontendApplication } = await import('@theia/core/lib/browser');
    const { frontendApplicationModule } = await import('@theia/core/lib/browser/frontend-application-module');
    const { loggerFrontendModule } = await import('@theia/core/lib/browser/logger-frontend-module');

    container.load(frontendApplicationModule);
    container.load(loggerFrontendModule);

    ${this.emitStartupLog('core modules loaded')}

    try {
${Array.from(frontendModules.values(), jsModulePath => `\
        await load(container, import('${jsModulePath}'));`).join(EOL)}
${withMonaco ? `        MonacoInit.init(container);
` : ''}        ${this.emitStartupLog('modules loaded')}
        await start();
    } catch (reason) {
        console.error('Failed to start the frontend application.');
        if (reason) {
            console.error(reason);
        }
    }

    function start() {
        (window['theia'] = window['theia'] || {}).container = container;
        ${this.emitStartupLog('resolving application')}
        const application = container.get(FrontendApplication);
        ${this.emitStartupLog('application resolved')}
        return application.start();
    }
})();
`;
    }

    /** HTML for secondary windows that contain an extracted widget. */
    protected compileSecondaryWindowHtml(): string {
        const appIcon = this.pck.props.frontend.config.applicationIcon?.trim();
        const iconLines = appIcon
            ? `
    <meta name="application-icon" content="${this.escapeHtmlAttribute(appIcon)}">
    <link rel="icon" href="${this.escapeHtmlAttribute(appIcon)}">${this.compileSplashBrandingScript()}`
            : '';
        return `<!DOCTYPE html>
<html lang="en">

<head>
    <meta charset="UTF-8">
    <meta name="application-name" content="${this.escapeHtmlAttribute(this.pck.props.frontend.config.applicationName)}">${iconLines}
    <title>${this.pck.props.frontend.config.applicationName} — Secondary Window</title>
    <style>
    html, body {
        overflow: hidden;
        -ms-overflow-style: none;
    }

    body {
        margin: 0;
        display: flex;
        flex-direction: column;
    }

    html,
    head,
    body {
        width: 100% !important;
        height: 100% !important;
    }

    #theia-top-panel {
        flex: 0 0 auto;
    }

    #theia-top-panel:empty {
        display: none;
    }

    #widget-host {
        width: 100% !important;
        flex: 1 1 auto;
        overflow: hidden;
    }

    .secondary-widget-root {
        width: 100% !important;
        height: 100% !important;
    }
    </style>
    <link rel="stylesheet" href="./bundle.css">
    <link rel="stylesheet" href="./secondary-window.css">
</head>

<body>
    <div id="theia-top-panel"></div>
    <div id="widget-host"></div>
</body>

</html>`;
    }

    protected compileSecondaryIndexJs(secondaryWindowModules: Map<string, string>): string {
        return `\
// @ts-check
import 'reflect-metadata';
import { Container } from '@theia/core/shared/inversify';

export default (async () => {
    const { frontendApplicationModule } = await import('@theia/core/lib/browser/frontend-application-module');
    const container = new Container();
    container.load(frontendApplicationModule);
${Array.from(secondaryWindowModules.values(), jsModulePath => `\
    container.load((await import('${jsModulePath}')).default);`).join(EOL)}
})();
`;
    }

    compilePreloadJs(): string {
        const preloadModules = Array.from(this.pck.preloadModules.values());
        return `\
// @ts-check
${preloadModules.map((path, index) => `import { preload as preload${index} } from '${path}';`).join(EOL)}

${preloadModules.map((_, index) => `preload${index}();`).join(EOL)}
`;
    }
}
