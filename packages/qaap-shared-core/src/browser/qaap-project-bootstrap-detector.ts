// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { OS } from '@theia/core/lib/common/os';
import URI from '@theia/core/lib/common/uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import type { FileStat } from '@theia/filesystem/lib/common/files';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { buildBootstrapInstallCommand } from './qaap-project-bootstrap-install';
import {
    QAAP_VITE_CONFIG_FILE_NAMES,
    parseQaapViteConfigServerPort,
    qaapKindReadsViteConfigPort,
} from './qaap-project-bootstrap-config-port';
import {
    parseDeclaredPackageManager,
    parseNpmrcPackageManager,
    parsePnpmWorkspaceYaml,
} from './qaap-project-bootstrap-pm-detect';
import { QaapProjectFilesSnapshot } from './qaap-project-files-snapshot';
import {
    QAAP_STATIC_DEV_PORT,
    QAAP_THEIA_DEV_PORT,
    QaapMonorepoAppCandidate,
    QaapMonorepoFlavor,
    QaapPackageManager,
    QaapProjectDescriptor,
    QaapProjectKind,
} from './qaap-project-bootstrap-types';
import {
    STATIC_INDEX_FILE,
    STATIC_INSTALL_COMMAND,
    STATIC_ROOT_CANDIDATE_DIRS,
    STATIC_ROOT_SCAN_SKIP,
    buildStaticServeCommand,
    isQaapStaticBootstrapCommand,
    isStaticHtmlFileName,
    shouldServeNestedStaticFromWorkspaceRoot,
    staticEntryPathFromDevCommand,
} from './qaap-project-bootstrap-static';
import { formatMissingBootstrapProjectHint } from '../common/qaap-project-bootstrap-scaffold-plan';
import {
    QAAP_BUILD_OUTPUT_DIRS,
    QaapPreviewBuildPlan,
    QaapPreviewBuildPolicy,
    QaapWorkspaceManifests,
    buildQaapWorkspaceScriptCommand,
    declaredPackageBins,
    extractScriptBinary,
    findQaapWorkspaceRoot,
    isQaapInstalledBinary,
    parseQaapPreviewBuildPolicy,
    qaapTenantRepositoryCeiling,
    resolveQaapPreviewBuildPlan,
} from '../common/qaap-workspace-root';
import {
    QAAP_PREVIEW_CONFIG_PATH,
    QaapPreviewLaunchPlan,
    parseQaapPreviewLaunchConfigJson,
    renderQaapPreviewLaunchCommand,
} from '../common/qaap-preview-launch-plan';

interface PackageJsonShape {
    name?: unknown;
    bin?: unknown;
    scripts?: Record<string, unknown>;
    packageManager?: unknown;
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
    optionalDependencies?: Record<string, unknown>;
    workspaces?: unknown;
    theia?: unknown;
}

/** Hard cap on sub-apps enumerated so we never freeze the UI on enormous monorepos. */
const MAX_MONOREPO_APPS = 32;

/** Hard cap on direct-child scaffold folders probed when the workspace root has no manifest. */
const MAX_SCAFFOLD_SUBFOLDER_APPS = 16;

/** Keep nested-project discovery bounded while supporting nested projects under projects/. */
const MAX_SCAFFOLD_DISCOVERY_DEPTH = 2;

/** Directories skipped when scanning for orphan scaffold projects under the workspace root. */
const SCAFFOLD_SUBFOLDER_SKIP = new Set(['node_modules', '.git', '.qaap', 'dist', 'build', 'out']);

/** Direct-child folders probed for a `.qaap/preview.json` when the workspace root has no launch plan. */
const MAX_SUBFOLDER_PREVIEW_PLAN_SCAN = 50;

/** Extra `index.html` folders nested under {@link STATIC_ROOT_CANDIDATE_DIRS} (e.g. `docs/demo`). */
const NESTED_STATIC_INDEX_SEGMENTS = ['demo', 'public', 'dist'] as const;

/** Folders asked about at the same time while a detection scans many of them. */
const FOLDER_LOOKAHEAD = 32;

/** Fallback directories scanned when no explicit workspaces config exists ("implicit" layout). */
const IMPLICIT_MONOREPO_DIRS = [
    'apps', 'packages', 'examples', 'sites', 'services', 'artifacts', 'projects', 'frontends', 'backends',
];

/** Scripts the detector will pick up as a "dev server" entry point, in priority order. */
const DEV_SCRIPT_PRIORITY = ['dev', 'start', 'serve', 'develop'];

/**
 * Prefixed dev-style scripts (`dev:web`, `start:browser`, `serve:api`), tried in this order when the
 * package has no plain dev/start/serve/develop script. Stable: the first matching key in
 * `package.json` order wins within a prefix.
 */
const FALLBACK_DEV_SCRIPT_PREFIXES = ['dev:', 'start:', 'serve:'];
/** Suffixes that name a non-server script even under a dev-style prefix (`start:electron`, `dev:test`). */
const NON_SERVER_SCRIPT_SUFFIX_RE = /(?:test|lint|build|watch|electron|prod|typecheck|e2e|storybook|format|doc)/i;

const LOCKFILE_TO_PM: ReadonlyArray<readonly [string, QaapPackageManager]> = [
    ['bun.lockb', 'bun'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['package-lock.json', 'npm'],
    ['npm-shrinkwrap.json', 'npm'],
];

/** Monorepo flavors whose root install installs every member (package-manager workspaces). */
const PACKAGE_MANAGER_WORKSPACE_FLAVORS: ReadonlySet<QaapMonorepoFlavor> = new Set(['pnpm-workspace', 'npm-workspaces', 'yarn-workspaces']);

const FRAMEWORK_BY_DEP: ReadonlyArray<readonly [string, QaapProjectKind, number | undefined]> = [
    ['next', 'node-next', 3000],
    ['nuxt', 'node-nuxt', 3000],
    ['@remix-run/dev', 'node-remix', 3000],
    ['@remix-run/serve', 'node-remix', 3000],
    ['astro', 'node-astro', 4321],
    ['@sveltejs/kit', 'node-svelte', 5173],
    ['react-scripts', 'node-cra', 3000],
    ['vite', 'node-vite', 5173],
];

/** Fallback for repos that invoke a framework CLI from scripts without declaring it locally. */
const FRAMEWORK_BY_SCRIPT: ReadonlyArray<readonly [RegExp, QaapProjectKind, number | undefined]> = [
    [/\bnext(?:\.js)?\s+dev\b/i, 'node-next', 3000],
    [/\bnuxt\s+(?:dev|start)\b/i, 'node-nuxt', 3000],
    [/\bastro\s+dev\b/i, 'node-astro', 4321],
    [/\b(?:remix|remix-serve)\b/i, 'node-remix', 3000],
    [/\bsvelte-kit\s+dev\b/i, 'node-svelte', 5173],
    [/\breact-scripts\s+start\b/i, 'node-cra', 3000],
    [/\bvite(?:\s|$)/i, 'node-vite', 5173],
];

/** PORT=4173, --port 4173, --port=4173, or -p 4173 in a dev script. */
const EXPLICIT_SCRIPT_PORT_REGEX = /(?:\bPORT\s*=\s*|--port(?:\s+|=)|(?:^|\s)-p\s+)(\d{2,5})\b/i;

const NATIVE_INSTALL_COMMAND = buildBootstrapInstallCommand('native');

/** Commands that run Node tooling, so a launch plan running them needs the project's packages installed. */
const NODE_TOOLING_COMMANDS: ReadonlySet<string> = new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'node']);
/** Shells whose `-c` / `-lc` script may run Node tooling (`bash -c "npm run build && ..."`). */
const SHELL_COMMANDS: ReadonlySet<string> = new Set(['bash', 'sh']);
const NODE_TOOLING_WORD_RE = /(?:^|[\s;&|(])(?:npm|npx|pnpm|pnpx|yarn|bunx?|node)(?=\s|$)/;
/** Declared packages checked for `node_modules/<name>` per plan: one parallel batch, few round trips. */
const MAX_NODE_DEPENDENCY_CHECKS = 12;

/** Install facts of a launch plan that runs Node tooling in a folder with declared packages. */
interface NodeToolingPlanFacts {
    readonly packageManager: QaapPackageManager;
    readonly installCommand: string;
    readonly nodeModulesPresent: boolean;
}

@injectable()
export class QaapProjectBootstrapDetector {

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(WorkspaceService) @optional()
    protected readonly workspaceService?: WorkspaceService;

    async detect(rootUri: URI): Promise<QaapProjectDescriptor | undefined> {
        return this.withFilesSnapshot(rootUri).detectProject(rootUri);
    }

    /**
     * This detector reading through a fresh {@link QaapProjectFilesSnapshot}: a detection asks about dozens to hundreds
     * of paths one after another, which took seconds over a mobile connection. Two detections share nothing.
     */
    protected withFilesSnapshot(rootUri: URI): this {
        const files = new QaapProjectFilesSnapshot(this.fileService, rootUri);
        files.start([rootUri.resolve(QAAP_PREVIEW_CONFIG_PATH)]);
        return Object.create(this, { fileService: { value: files } });
    }

    /** Asks about `uris` together, so that asking one by one afterwards does not wait for each. */
    protected lookAhead(uris: readonly URI[]): void {
        for (const uri of uris) {
            this.fileService.exists(uri).catch(() => undefined);
        }
    }

    /** Reads the package manifest of each folder together, and lists the folders that can be started. */
    protected lookAheadPackages(folders: readonly URI[]): void {
        for (const folder of folders) {
            this.lookAheadPackage(folder).catch(() => undefined);
        }
    }

    /** Whether `folder` has a package manifest. */
    protected async lookAheadPackage(folder: URI): Promise<boolean> {
        if (!await this.fileService.exists(folder.resolve('package.json'))) {
            return false;
        }
        const { scripts } = await this.readPackageJson(folder);
        if (scripts && typeof scripts === 'object' && this.pickDevScript(scripts)) {
            await this.fileService.resolve(folder);
        }
        return true;
    }

    protected async detectProject(rootUri: URI): Promise<QaapProjectDescriptor | undefined> {
        const configured = await this.detectConfiguredPreview(rootUri);
        if (configured) {
            return configured;
        }
        const packageJsonUri = rootUri.resolve('package.json');
        if (!(await this.fileService.exists(packageJsonUri))) {
            // No Node project: fall back to serving a plain static site (index.html) if present, so
            // hand-written / exported front-ends get the same one-tap preview and AI bootstrap tools.
            const staticSite = await this.detectStaticSite(rootUri);
            if (staticSite) {
                return staticSite;
            }
            const subfolderPlan = await this.detectSubfolderConfiguredPreview(rootUri);
            if (subfolderPlan) {
                return subfolderPlan;
            }
            const scaffolded = await this.detectScaffoldedSubfolder(rootUri);
            return scaffolded ?? this.detectNativeProject(rootUri);
        }

        let pkg: PackageJsonShape;
        try {
            const content = await this.fileService.read(packageJsonUri);
            pkg = JSON.parse(content.value || '{}') as PackageJsonShape;
        } catch {
            return undefined;
        }

        const name = typeof pkg.name === 'string' && pkg.name.trim().length > 0
            ? pkg.name.trim()
            : rootUri.path.base || 'project';

        // A workspace member opened on its own still installs and resolves bins at its workspace root.
        const enclosingWorkspaceRoot = await this.findEnclosingWorkspaceRoot(rootUri, pkg);
        const packageManager = enclosingWorkspaceRoot
            ? await this.detectPackageManager(enclosingWorkspaceRoot, await this.readPackageJson(enclosingWorkspaceRoot))
            : await this.detectPackageManager(rootUri, pkg);
        const installCommand = buildBootstrapInstallCommand(packageManager, { npmLockfile: await this.hasNpmLockfile(enclosingWorkspaceRoot ?? rootUri) });

        const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        const devScriptKey = this.pickRootDevScript(scripts);
        const { kind, expectedPort: frameworkPort } = this.guessFramework(pkg);
        const expectedPort = await this.resolveConfiguredDevPort(rootUri, pkg, kind, frameworkPort);
        let isTheiaApp = this.isTheiaPackage(pkg);

        let devCommand: string | undefined;
        let devCommandLabel: string | undefined;
        if (devScriptKey) {
            const script = scripts[devScriptKey];
            const directFrameworkCommand = typeof script === 'string'
                ? this.buildDirectFrameworkCommand(kind, script)
                : undefined;
            devCommand = directFrameworkCommand ?? this.buildRunCommand(packageManager, devScriptKey);
            devCommandLabel = devCommand;
        }

        // Building before preview is opt-in only (`"build": "auto"` in `.qaap/preview.json`).
        const buildPolicy = await this.readPreviewBuildPolicy(rootUri, enclosingWorkspaceRoot);
        const { flavor, apps } = await this.detectMonorepo(rootUri, pkg, packageManager, buildPolicy);
        // A root script that launches a member through an indirection (`node scripts/start.mjs`,
        // `lerna run start`) runs whatever Theia app the workspace holds: isolate it like one.
        isTheiaApp = isTheiaApp || (!!devCommand && apps.some(app => app.isTheiaApp));
        const workspaceRootUri = flavor && PACKAGE_MANAGER_WORKSPACE_FLAVORS.has(flavor) ? rootUri : enclosingWorkspaceRoot;
        // A member opened on its own: its script's bin and build state, like a monorepo app's.
        const rootScript = devScriptKey ? String(scripts[devScriptKey]) : undefined;
        const rootBinary = enclosingWorkspaceRoot && rootScript
            ? this.installedScriptBinary(rootScript, [pkg, await this.readPackageJson(enclosingWorkspaceRoot)])
            : undefined;
        const rootBuild = enclosingWorkspaceRoot && devScriptKey && rootScript && packageManager !== 'native'
            ? await this.resolvePreviewBuildPlan(rootUri, devScriptKey, rootScript, scripts, kind, buildPolicy)
            : undefined;
        const rootStartCommand = devCommand && rootBuild?.buildScript ? devCommand : undefined;
        if (devCommand && rootBuild?.buildScript) {
            devCommand = `${this.buildRunCommand(packageManager, rootBuild.buildScript)} && ${devCommand}`;
            devCommandLabel = devCommand;
        }
        // A standalone Node project with zero declared dependencies (e.g. `node server.js`) never
        // produces a `node_modules/` folder even after `npm install`, so dependencies are already satisfied.
        const nodeModulesPresent = (apps.length === 0 && !enclosingWorkspaceRoot && !rootBinary
            && kind === 'node-generic' && !this.hasDeclaredDependencies(pkg))
            ? true
            : await this.resolveNodeModulesPresent(
                rootUri, kind, packageManager, apps, workspaceRootUri, !!devCommand, rootBinary,
            );

        // A package.json without any dev/start script and no runnable monorepo apps cannot serve a
        // preview — but a plain index.html next to it can (hand-written sites whose package.json
        // only tracks a lockfile or utilities). Fall back to the static server so "just an HTML
        // file" still gets the one-tap preview, whatever the stack.
        if (!devCommand && apps.length === 0) {
            const staticSite = await this.detectStaticSite(rootUri);
            if (staticSite) {
                return this.decorateLibraryStaticSite(staticSite, {
                    name,
                    packageManager,
                    installCommand,
                    nodeModulesPresent,
                    scripts,
                });
            }
            const subfolderPlan = await this.detectSubfolderConfiguredPreview(rootUri);
            if (subfolderPlan) {
                return subfolderPlan;
            }
            const native = await this.detectNativeProject(rootUri);
            if (native) {
                return native;
            }
        }

        return {
            rootUri,
            name,
            kind,
            packageManager,
            installCommand,
            devCommand,
            devCommandLabel,
            expectedPort,
            ...(isTheiaApp ? { isTheiaApp } : {}),
            nodeModulesPresent,
            monorepoFlavor: flavor,
            apps,
            workspaceRootUri,
            ...(rootBinary ? { devScriptBinary: rootBinary } : {}),
            ...(rootBuild?.buildScript && rootStartCommand ? { buildScript: rootBuild.buildScript, previewStartCommand: rootStartCommand } : {}),
            ...(rootBuild?.missingOutputDir ? { buildRequired: true, buildOutputUri: rootUri.resolve(rootBuild.missingOutputDir) } : {}),
            ...(rootBuild && !rootBuild.buildScript && devCommand && typeof scripts.build === 'string' ? {
                buildAndStartCommand: `${this.buildRunCommand(packageManager, 'build')} && ${devCommand}`,
                previewStartCommand: devCommand,
            } : {}),
        };
    }

    /** Whether a path exists (Preview re-checks a `build-required` output folder before failing). */
    async pathExists(uri: URI): Promise<boolean> {
        return this.fileService.exists(uri);
    }

    /**
     * `"build": "auto"` in `.qaap/preview.json` (of the opened folder, or of its enclosing workspace
     * root) opts the project into building before preview. Missing or unreadable config: manual.
     */
    protected async readPreviewBuildPolicy(rootUri: URI, enclosingWorkspaceRoot?: URI): Promise<QaapPreviewBuildPolicy> {
        for (const dir of enclosingWorkspaceRoot ? [rootUri, enclosingWorkspaceRoot] : [rootUri]) {
            const configUri = dir.resolve(QAAP_PREVIEW_CONFIG_PATH);
            try {
                if (await this.fileService.exists(configUri)
                    && parseQaapPreviewBuildPolicy(JSON.parse((await this.fileService.read(configUri)).value || '{}')) === 'auto') {
                    return 'auto';
                }
            } catch {
                // Malformed config keeps the build manual.
            }
        }
        return 'manual';
    }

    /**
     * The script's bin when install is what provides it (a declared dependency or a workspace
     * package's bin), so a missing bin means an unfinished install — not `docker`/`python3`.
     */
    protected installedScriptBinary(
        script: string,
        manifests: readonly PackageJsonShape[],
        workspaceBins?: ReadonlySet<string>,
    ): string | undefined {
        const binary = extractScriptBinary(script);
        if (!binary) {
            return undefined;
        }
        const dependencyNames = manifests.flatMap(manifest => [
            ...Object.keys(manifest.dependencies && typeof manifest.dependencies === 'object' ? manifest.dependencies : {}),
            ...Object.keys(manifest.devDependencies && typeof manifest.devDependencies === 'object' ? manifest.devDependencies : {}),
        ]);
        return isQaapInstalledBinary(binary, { dependencyNames, workspaceBins }) ? binary : undefined;
    }

    /**
     * The package-manager workspace that lists `rootUri` as a member, when `rootUri` is not a git
     * checkout root itself (a clone never adopts a workspace that merely encloses it).
     */
    protected async findEnclosingWorkspaceRoot(rootUri: URI, pkg: PackageJsonShape): Promise<URI | undefined> {
        if (pkg.workspaces !== undefined) {
            return undefined;
        }
        // Open workspace roots that contain this folder are a ceiling too (next to the tenant's
        // repository area): discovery stays inside what the user opened. Off the hosted layout
        // (a local checkout, no tenant area) the opened folder itself is the ceiling as well.
        const rootPath = rootUri.path.toString();
        const hosted = qaapTenantRepositoryCeiling(rootPath) !== undefined;
        const ceilingDirs = (this.workspaceService?.tryGetRoots() ?? [])
            .map(root => root.resource.path.toString().replace(/\/+$/, ''))
            .filter(root => rootPath.startsWith(`${root}/`) || (!hosted && root === rootPath));
        const match = await findQaapWorkspaceRoot(
            rootUri.path.toString(),
            dir => this.readWorkspaceManifests(rootUri.withPath(dir)),
            { isBoundary: async dir => this.fileService.exists(rootUri.withPath(dir).resolve('.git')), ceilingDirs },
        );
        return match ? rootUri.withPath(match.rootDir) : undefined;
    }

    protected async readWorkspaceManifests(dirUri: URI): Promise<QaapWorkspaceManifests | undefined> {
        const readJson = async (name: string): Promise<{ workspaces?: unknown; packages?: unknown } | undefined> => {
            const uri = dirUri.resolve(name);
            if (!(await this.fileService.exists(uri))) {
                return undefined;
            }
            try {
                const parsed = JSON.parse((await this.fileService.read(uri)).value || '{}');
                return parsed && typeof parsed === 'object' ? parsed : undefined;
            } catch {
                return undefined;
            }
        };
        const packageJson = await readJson('package.json');
        const lernaJson = await readJson('lerna.json');
        let pnpmPackages: string[] | undefined;
        const pnpmWorkspace = dirUri.resolve('pnpm-workspace.yaml');
        if (await this.fileService.exists(pnpmWorkspace)) {
            try {
                pnpmPackages = parsePnpmWorkspaceYaml((await this.fileService.read(pnpmWorkspace)).value || '');
            } catch {
                pnpmPackages = undefined;
            }
        }
        if (!packageJson && !lernaJson && !pnpmPackages) {
            return undefined;
        }
        return { packageJson, lernaJson, pnpmPackages };
    }

    /** Build decision for a workspace member's preview script (see `resolveQaapPreviewBuildPlan`). */
    protected async resolvePreviewBuildPlan(
        packageRootUri: URI,
        scriptKey: string,
        script: string,
        scripts: Record<string, unknown>,
        kind: QaapProjectKind,
        policy: QaapPreviewBuildPolicy,
    ): Promise<QaapPreviewBuildPlan> {
        const existing = new Set<string>();
        if (kind === 'node-generic' && typeof scripts.build === 'string') {
            for (const dir of QAAP_BUILD_OUTPUT_DIRS) {
                if (await this.fileService.exists(packageRootUri.resolve(dir))) {
                    existing.add(dir);
                }
            }
        }
        return resolveQaapPreviewBuildPlan({
            scriptKey, script, scripts, genericKind: kind === 'node-generic', outputDirExists: dir => existing.has(dir), policy,
        });
    }

    /** Explicit launch configuration is authoritative, including for mixed-language repos. */
    protected async detectConfiguredPreview(rootUri: URI): Promise<QaapProjectDescriptor | undefined> {
        const configUri = rootUri.resolve(QAAP_PREVIEW_CONFIG_PATH);
        if (!(await this.fileService.exists(configUri))) {
            return undefined;
        }
        try {
            const content = await this.fileService.read(configUri);
            const parsed = parseQaapPreviewLaunchConfigJson(content.value || '');
            if (!parsed.ok) {
                return undefined;
            }
            return await this.descriptorForNativePlan(rootUri, parsed.plan, this.kindForConfiguredRuntime(parsed.plan));
        } catch {
            return undefined;
        }
    }

    /**
     * A `.qaap/preview.json` written inside a direct child folder (an agent that scaffolded the app in
     * `<folder>/` and wrote its plan there). Only consulted when the root itself has no runnable plan.
     * Several valid plans: the most recently written one wins. The plan's cwd is rebased onto that
     * folder, so its command runs inside the app and `{{PORT}}` is substituted as usual.
     */
    protected async detectSubfolderConfiguredPreview(rootUri: URI): Promise<QaapProjectDescriptor | undefined> {
        const candidates = await this.listSubfolderPreviewPlans(rootUri);
        if (candidates.length === 0) {
            return undefined;
        }
        candidates.sort((a, b) => b.mtime - a.mtime || a.relativePath.localeCompare(b.relativePath));
        const chosen = candidates[0];
        const plan: QaapPreviewLaunchPlan = {
            ...chosen.plan,
            cwd: chosen.plan.cwd === '.' ? chosen.relativePath : `${chosen.relativePath}/${chosen.plan.cwd}`,
        };
        return this.descriptorForNativePlan(rootUri, plan, this.kindForConfiguredRuntime(plan));
    }

    protected async listSubfolderPreviewPlans(rootUri: URI): Promise<{ relativePath: string; plan: QaapPreviewLaunchPlan; mtime: number }[]> {
        const found: { relativePath: string; plan: QaapPreviewLaunchPlan; mtime: number }[] = [];
        let folders: FileStat[] = [];
        try {
            const resolved = await this.fileService.resolve(rootUri);
            folders = (resolved.children ?? [])
                .filter(child => child.isDirectory && !child.name.startsWith('.') && !SCAFFOLD_SUBFOLDER_SKIP.has(child.name))
                .slice(0, MAX_SUBFOLDER_PREVIEW_PLAN_SCAN);
        } catch {
            return found;
        }
        this.lookAhead(folders.map(folder => folder.resource.resolve(QAAP_PREVIEW_CONFIG_PATH)));
        for (const folder of folders) {
            const configUri = folder.resource.resolve(QAAP_PREVIEW_CONFIG_PATH);
            try {
                if (!(await this.fileService.exists(configUri))) {
                    continue;
                }
                const parsed = parseQaapPreviewLaunchConfigJson((await this.fileService.read(configUri)).value || '');
                if (!parsed.ok) {
                    continue;
                }
                const stat = await this.fileService.resolve(configUri);
                found.push({ relativePath: folder.name, plan: parsed.plan, mtime: stat.mtime ?? 0 });
            } catch {
                // An unreadable plan in one folder must not hide the others.
            }
        }
        return found;
    }

    /** Conservative marker-based discovery. Ambiguous Python entry points require preview.json. */
    protected async detectNativeProject(workspaceRoot: URI): Promise<QaapProjectDescriptor | undefined> {
        const atRoot = await this.detectNativeProjectAt(workspaceRoot, workspaceRoot);
        if (atRoot) {
            return atRoot;
        }
        try {
            const resolved = await this.fileService.resolve(workspaceRoot);
            const children = (resolved.children ?? [])
                .filter(child => child.isDirectory && !SCAFFOLD_SUBFOLDER_SKIP.has(child.name))
                .slice(0, MAX_SCAFFOLD_SUBFOLDER_APPS);
            children.forEach(child => this.fileService.resolve(child.resource).catch(() => undefined));
            for (const child of children) {
                const detected = await this.detectNativeProjectAt(workspaceRoot, child.resource);
                if (detected) {
                    return detected;
                }
            }
        } catch {
            // An unreadable workspace is simply not auto-runnable.
        }
        return undefined;
    }

    protected async detectNativeProjectAt(
        workspaceRoot: URI,
        projectRoot: URI,
    ): Promise<QaapProjectDescriptor | undefined> {
        if (await this.fileService.exists(projectRoot.resolve('manage.py'))) {
            return this.descriptorForNativePlan(workspaceRoot, {
                version: 1,
                runtime: 'python',
                name: projectRoot.path.base || 'Django app',
                cwd: this.relativePathFromRoot(workspaceRoot, projectRoot) ?? '.',
                command: 'python3',
                args: ['manage.py', 'runserver', '0.0.0.0:{{PORT}}'],
                port: 8000,
            }, 'python-django');
        }
        const pythonManifest = await this.readFirstText(projectRoot, ['requirements.txt', 'pyproject.toml']);
        if (pythonManifest && await this.fileService.exists(projectRoot.resolve('app.py'))) {
            if (/\b(?:fastapi|uvicorn)\b/i.test(pythonManifest)) {
                return this.descriptorForNativePlan(workspaceRoot, {
                    version: 1,
                    runtime: 'python',
                    name: projectRoot.path.base || 'FastAPI app',
                    cwd: this.relativePathFromRoot(workspaceRoot, projectRoot) ?? '.',
                    command: 'python3',
                    args: ['-m', 'uvicorn', 'app:app', '--host', '0.0.0.0', '--port', '{{PORT}}'],
                    port: 8000,
                }, 'python-fastapi');
            }
            if (/\bflask\b/i.test(pythonManifest)) {
                return this.descriptorForNativePlan(workspaceRoot, {
                    version: 1,
                    runtime: 'python',
                    name: projectRoot.path.base || 'Flask app',
                    cwd: this.relativePathFromRoot(workspaceRoot, projectRoot) ?? '.',
                    command: 'python3',
                    args: ['-m', 'flask', '--app', 'app', 'run', '--host', '0.0.0.0', '--port', '{{PORT}}'],
                    port: 5000,
                }, 'python-flask');
            }
        }
        if (await this.fileService.exists(projectRoot.resolve('go.mod'))) {
            return this.descriptorForNativePlan(workspaceRoot, this.nativePlan(projectRoot, workspaceRoot, 'go', 'go', ['run', '.']), 'go');
        }
        if (await this.fileService.exists(projectRoot.resolve('Cargo.toml'))) {
            return this.descriptorForNativePlan(workspaceRoot, this.nativePlan(projectRoot, workspaceRoot, 'rust', 'cargo', ['run']), 'rust');
        }
        const csproj = await this.findDotnetProject(projectRoot);
        if (csproj) {
            return this.descriptorForNativePlan(workspaceRoot, this.nativePlan(
                projectRoot, workspaceRoot, 'dotnet', 'dotnet', ['run', '--project', csproj, '--urls', 'http://0.0.0.0:{{PORT}}'],
            ), 'dotnet');
        }
        if (await this.fileService.exists(projectRoot.resolve('index.php'))) {
            return this.descriptorForNativePlan(workspaceRoot, this.nativePlan(
                projectRoot, workspaceRoot, 'php', 'php', ['-S', '0.0.0.0:{{PORT}}'],
            ), 'php');
        }
        return undefined;
    }

    protected nativePlan(
        projectRoot: URI,
        workspaceRoot: URI,
        runtime: QaapPreviewLaunchPlan['runtime'],
        command: string,
        args: string[],
    ): QaapPreviewLaunchPlan {
        return {
            version: 1,
            runtime,
            name: projectRoot.path.base || `${runtime} app`,
            cwd: this.relativePathFromRoot(workspaceRoot, projectRoot) ?? '.',
            command,
            args,
            port: 8080,
        };
    }

    protected async readFirstText(root: URI, names: readonly string[]): Promise<string | undefined> {
        for (const name of names) {
            const uri = root.resolve(name);
            if (await this.fileService.exists(uri)) {
                try {
                    return (await this.fileService.read(uri)).value || '';
                } catch {
                    return undefined;
                }
            }
        }
        return undefined;
    }

    protected async findDotnetProject(root: URI): Promise<string | undefined> {
        try {
            const resolved = await this.fileService.resolve(root);
            return (resolved.children ?? [])
                .filter(child => child.isFile && child.name.toLowerCase().endsWith('.csproj'))
                .map(child => child.name)
                .sort()[0];
        } catch {
            return undefined;
        }
    }

    /**
     * Descriptor for an explicit or native launch plan. A plan that runs Node tooling in a folder whose
     * `package.json` declares packages gets the real package manager, install and `nodeModulesPresent`;
     * every other plan keeps the no-op native values, since nothing installs for it.
     */
    protected async descriptorForNativePlan(
        workspaceRoot: URI,
        plan: QaapPreviewLaunchPlan,
        kind: QaapProjectKind,
    ): Promise<QaapProjectDescriptor> {
        const previewRootUri = plan.cwd === '.' ? workspaceRoot : workspaceRoot.resolve(plan.cwd);
        const node = await this.nodeToolingForPlan(workspaceRoot, previewRootUri, plan);
        return {
            rootUri: workspaceRoot,
            previewRootUri,
            name: plan.name ?? workspaceRoot.path.base ?? 'app',
            kind,
            packageManager: node?.packageManager ?? 'native',
            installCommand: node?.installCommand ?? NATIVE_INSTALL_COMMAND,
            devCommand: renderQaapPreviewLaunchCommand(plan, OS.backend.isWindows ? 'win32' : 'posix'),
            devCommandLabel: [plan.command, ...plan.args].join(' '),
            expectedPort: plan.port,
            readyTimeoutMs: plan.readyTimeoutMs,
            nodeModulesPresent: node?.nodeModulesPresent ?? true,
            // Install runs at the workspace root unless this is set: a plan in a subfolder installs where its package.json is.
            ...(node && plan.cwd !== '.' ? { workspaceRootUri: previewRootUri } : {}),
            apps: [],
            scaffoldRelativePath: plan.cwd === '.' ? undefined : plan.cwd,
        };
    }

    /**
     * Install facts for a plan that runs Node tooling (see {@link runsNodeTooling}) in a folder with a `package.json`
     * declaring dependencies or devDependencies. Undefined for every other plan, which keeps the native values.
     */
    protected async nodeToolingForPlan(
        workspaceRoot: URI,
        previewRootUri: URI,
        plan: QaapPreviewLaunchPlan,
    ): Promise<NodeToolingPlanFacts | undefined> {
        if (!this.runsNodeTooling(plan) || !await this.fileService.exists(previewRootUri.resolve('package.json'))) {
            return undefined;
        }
        const pkg = await this.readPackageJson(previewRootUri);
        const names = this.declaredRuntimePackageNames(pkg);
        if (names.length === 0) {
            return undefined;
        }
        const packageManager = await this.detectPackageManager(previewRootUri, pkg);
        const installCommand = buildBootstrapInstallCommand(packageManager, { npmLockfile: await this.hasNpmLockfile(previewRootUri) });
        const installed = await Promise.all(names.map(name => this.isPackageInstalled(previewRootUri, workspaceRoot, name)));
        return { packageManager, installCommand, nodeModulesPresent: installed.every(present => present) };
    }

    /** Whether the plan's command is Node tooling, or a `bash -c` / `sh -c` script that runs it. */
    protected runsNodeTooling(plan: QaapPreviewLaunchPlan): boolean {
        const command = (plan.command.trim().split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(?:cmd|exe)$/, '');
        if (NODE_TOOLING_COMMANDS.has(command)) {
            return true;
        }
        if (!SHELL_COMMANDS.has(command)) {
            return false;
        }
        const flagIndex = plan.args.findIndex(arg => arg === '-c' || arg === '-lc');
        const script = flagIndex >= 0 ? plan.args[flagIndex + 1] : undefined;
        return typeof script === 'string' && NODE_TOOLING_WORD_RE.test(script);
    }

    /** devDependencies first, then dependencies (optional and peer dependencies never install by default). */
    protected declaredRuntimePackageNames(pkg: PackageJsonShape): string[] {
        const names = new Set<string>();
        for (const group of [pkg.devDependencies, pkg.dependencies]) {
            if (group && typeof group === 'object') {
                Object.keys(group).forEach(name => names.add(name));
            }
        }
        return [...names].slice(0, MAX_NODE_DEPENDENCY_CHECKS);
    }

    /** A package is installed when its folder exists in the plan's folder or, hoisted, in the workspace root. */
    protected async isPackageInstalled(previewRootUri: URI, workspaceRoot: URI, name: string): Promise<boolean> {
        const modulePath = `node_modules/${name}`;
        const [local, hoisted] = await Promise.all([
            this.fileService.exists(previewRootUri.resolve(modulePath)),
            this.fileService.exists(workspaceRoot.resolve(modulePath)),
        ]);
        return local || hoisted;
    }

    protected kindForConfiguredRuntime(plan: QaapPreviewLaunchPlan): QaapProjectKind {
        switch (plan.runtime) {
            case 'python': return 'python-generic';
            case 'go': return 'go';
            case 'rust': return 'rust';
            case 'dotnet': return 'dotnet';
            case 'php': return 'php';
            default: return 'custom';
        }
    }

    /**
     * Builds a descriptor for a static front-end (no `package.json`). Looks for `index.html` at the
     * workspace root first, then in conventional output / source folders. The synthesized dev
     * command runs a zero-dependency inline Node static server (see `qaap-project-bootstrap-static`),
     * so the rest of the bootstrap pipeline (auto-run banner, AI tools, preview) works unchanged.
     */
    protected async detectStaticSite(rootUri: URI): Promise<QaapProjectDescriptor | undefined> {
        const found = await this.findStaticSiteRoot(rootUri);
        if (!found) {
            return undefined;
        }
        const { relDir, entryFile } = found;
        const devCommand = buildStaticServeCommand(relDir, entryFile);
        const label = entryFile
            ? (relDir === '.' ? entryFile : `${relDir}/${entryFile}`)
            : (relDir === '.' ? 'index.html' : `${relDir}/index.html`);
        return {
            rootUri,
            name: rootUri.path.base || 'static-site',
            kind: 'static',
            packageManager: 'npm',
            installCommand: STATIC_INSTALL_COMMAND,
            devCommand,
            devCommandLabel: `Static server · ${label}`,
            expectedPort: QAAP_STATIC_DEV_PORT,
            // Nothing to install for a static site, so the pipeline goes straight to "ready-to-run".
            nodeModulesPresent: true,
            monorepoFlavor: undefined,
            apps: [],
        };
    }

    /**
     * Library repos (marked, etc.) often have a `build` script and a nested `docs/demo` but no
     * `dev`/`start`. Serve from the workspace root so `/lib/*.js` resolves, and run the lightest
     * available build so that file exists after install.
     */
    protected decorateLibraryStaticSite(
        staticSite: QaapProjectDescriptor,
        options: {
            readonly name: string;
            readonly packageManager: QaapPackageManager;
            readonly installCommand: string;
            readonly nodeModulesPresent: boolean;
            readonly scripts: Record<string, unknown>;
        },
    ): QaapProjectDescriptor {
        const serveCommand = staticSite.devCommand ?? '';
        const entryPath = staticEntryPathFromDevCommand(serveCommand);
        const nested = shouldServeNestedStaticFromWorkspaceRoot(entryPath?.replace(/^\/|\/$/g, '') ?? '');
        const buildScript = this.pickLibraryStaticBuildScript(options.scripts);
        const buildPrefix = nested && buildScript
            ? `${this.buildRunCommand(options.packageManager, buildScript)} && `
            : '';
        return {
            ...staticSite,
            name: options.name,
            packageManager: options.packageManager,
            installCommand: options.installCommand,
            nodeModulesPresent: nested && buildScript ? options.nodeModulesPresent : true,
            devCommand: buildPrefix + serveCommand,
            devCommandLabel: staticSite.devCommandLabel,
        };
    }

    protected pickLibraryStaticBuildScript(scripts: Record<string, unknown>): string | undefined {
        if (typeof scripts['build:esbuild'] === 'string') {
            return 'build:esbuild';
        }
        if (typeof scripts.build === 'string') {
            return 'build';
        }
        return undefined;
    }

    /**
     * Returns the directory (relative to the workspace root) that holds `index.html`, or `undefined`
     * when the workspace is not a servable static site. `'.'` means the root itself.
     *
     * Nested library demos (`docs/demo`) are preferred over a parent `docs/index.html` so we serve
     * the interactive demo from the workspace root instead of chrooting into a docs homepage.
     * After conventional folders, any direct child with `index.html` is accepted (`landing/`,
     * `frontend/`, …) so hand-written HTML is previewable without a `package.json`.
     */
    protected async findStaticRoot(rootUri: URI): Promise<string | undefined> {
        if (await this.fileService.exists(rootUri.resolve(STATIC_INDEX_FILE))) {
            return '.';
        }
        const docsDir = 'docs';
        this.lookAhead(STATIC_ROOT_CANDIDATE_DIRS.flatMap(dir => ['', ...NESTED_STATIC_INDEX_SEGMENTS]
            .map(nested => rootUri.resolve(dir).resolve(nested).resolve(STATIC_INDEX_FILE))));
        for (const nested of NESTED_STATIC_INDEX_SEGMENTS) {
            const rel = `${docsDir}/${nested}`;
            if (await this.fileService.exists(rootUri.resolve(rel).resolve(STATIC_INDEX_FILE))) {
                return rel;
            }
        }
        for (const dir of STATIC_ROOT_CANDIDATE_DIRS) {
            if (await this.fileService.exists(rootUri.resolve(dir).resolve(STATIC_INDEX_FILE))) {
                return dir;
            }
        }
        for (const dir of STATIC_ROOT_CANDIDATE_DIRS) {
            if (dir === docsDir) {
                continue;
            }
            for (const nested of NESTED_STATIC_INDEX_SEGMENTS) {
                const rel = `${dir}/${nested}`;
                if (await this.fileService.exists(rootUri.resolve(rel).resolve(STATIC_INDEX_FILE))) {
                    return rel;
                }
            }
        }
        return this.findStaticRootInChildFolders(rootUri);
    }

    /**
     * Locates a servable static site: an `index.html` folder, or a lone HTML file at the workspace
     * root (`game.html`, `home.htm`) when no index exists.
     */
    protected async findStaticSiteRoot(rootUri: URI): Promise<{ relDir: string; entryFile?: string } | undefined> {
        const relDir = await this.findStaticRoot(rootUri);
        if (relDir !== undefined) {
            return { relDir };
        }
        const entryFile = await this.findRootHtmlFile(rootUri);
        if (!entryFile) {
            return undefined;
        }
        return { relDir: '.', entryFile };
    }

    protected async findStaticRootInChildFolders(rootUri: URI): Promise<string | undefined> {
        try {
            const stat = await this.fileService.resolve(rootUri);
            const folders = (stat.children ?? [])
                .filter(child => child.isDirectory && !child.name.startsWith('.') && !STATIC_ROOT_SCAN_SKIP.has(child.name))
                .slice(0, MAX_SCAFFOLD_SUBFOLDER_APPS);
            this.lookAhead(folders.map(child => child.resource.resolve(STATIC_INDEX_FILE)));
            for (const child of folders) {
                // A scaffolded app (`create-vite` puts `index.html` next to `package.json`) is not a
                // static site: serving its raw `index.html` skips the dev server, and it would shadow
                // `detectScaffoldedSubfolder`, which runs after this scan.
                if (await this.fileService.exists(child.resource.resolve(STATIC_INDEX_FILE))
                    && !await this.toAppCandidate(rootUri, child.resource, 'npm')) {
                    return child.name;
                }
            }
        } catch {
            return undefined;
        }
        return undefined;
    }

    protected async findRootHtmlFile(rootUri: URI): Promise<string | undefined> {
        try {
            const stat = await this.fileService.resolve(rootUri);
            const htmlFiles = (stat.children ?? [])
                .filter(child => child.isFile && isStaticHtmlFileName(child.name))
                .map(child => child.name)
                .sort((left, right) => {
                    const rank = (name: string): number => {
                        const lower = name.toLowerCase();
                        if (lower === 'index.html') {
                            return 0;
                        }
                        if (lower === 'index.htm') {
                            return 1;
                        }
                        return 2;
                    };
                    const byRank = rank(left) - rank(right);
                    return byRank !== 0 ? byRank : left.localeCompare(right);
                });
            return htmlFiles[0];
        } catch {
            return undefined;
        }
    }

    /**
     * Lists runnable child folders (direct children with `package.json` + dev script). Used when
     * agents scaffold with `create-vite` / `npm create` into a subfolder instead of the workspace root.
     */
    async listScaffoldSubfolderCandidates(workspaceRoot: URI): Promise<QaapMonorepoAppCandidate[]> {
        return this.withFilesSnapshot(workspaceRoot).enumerateScaffoldSubfolderApps(workspaceRoot);
    }

    /** Human-readable hint when preview cannot run because the workspace root has no manifest. */
    formatMissingProjectHint(candidatePaths: readonly string[]): string | undefined {
        return formatMissingBootstrapProjectHint(candidatePaths);
    }

    /**
     * When the workspace root has no Node manifest, look for a freshly scaffolded app in a direct
     * child folder (common `create-vite` / `npm create` layout).
     */
    protected async detectScaffoldedSubfolder(workspaceRoot: URI): Promise<QaapProjectDescriptor | undefined> {
        const apps = await this.enumerateScaffoldSubfolderApps(workspaceRoot);
        if (apps.length === 0) {
            return undefined;
        }
        const primary = apps[0];
        const packageManager = await this.detectPackageManager(primary.rootUri, await this.readPackageJson(primary.rootUri));
        const installCommand = buildBootstrapInstallCommand(packageManager, { npmLockfile: await this.hasNpmLockfile(primary.rootUri) });
        const nodeModulesPresent = await this.resolveNodeModulesPresent(
            workspaceRoot,
            primary.kind,
            packageManager,
            apps,
        );
        const scaffoldRelativePath = primary.relativePath;
        if (apps.length === 1) {
            return {
                rootUri: workspaceRoot,
                name: primary.name,
                kind: primary.kind,
                packageManager,
                installCommand,
                expectedPort: primary.expectedPort,
                nodeModulesPresent,
                monorepoFlavor: undefined,
                apps,
                scaffoldRelativePath,
            };
        }
        return {
            rootUri: workspaceRoot,
            name: workspaceRoot.path.base || 'project',
            kind: primary.kind,
            packageManager,
            installCommand,
            nodeModulesPresent,
            monorepoFlavor: 'implicit',
            apps,
        };
    }

    protected async enumerateScaffoldSubfolderApps(workspaceRoot: URI): Promise<QaapMonorepoAppCandidate[]> {
        const apps: QaapMonorepoAppCandidate[] = [];
        await this.collectScaffoldSubfolderApps(workspaceRoot, workspaceRoot, 0, apps);
        apps.sort((a, b) => this.compareScaffoldCandidates(a, b));
        return apps;
    }

    /**
     * Finds runnable projects below a workspace that has no usable root dev script. Agents often
     * create `projects/<name>/web` or `apps/<name>` layouts before the user asks for a preview;
     * limiting this walk to two levels keeps detection predictable without requiring a monorepo
     * marker or scanning dependencies/build output.
     */
    protected async collectScaffoldSubfolderApps(
        workspaceRoot: URI,
        directory: URI,
        depth: number,
        apps: QaapMonorepoAppCandidate[],
    ): Promise<void> {
        if (apps.length >= MAX_SCAFFOLD_SUBFOLDER_APPS || depth >= MAX_SCAFFOLD_DISCOVERY_DEPTH) {
            return;
        }
        let children: FileStat[] = [];
        try {
            const stat = await this.fileService.resolve(directory);
            children = stat.children ?? [];
        } catch {
            return;
        }
        const folders = this.scaffoldFolders(children);
        for (let index = 0; index < folders.length; index++) {
            if (apps.length >= MAX_SCAFFOLD_SUBFOLDER_APPS) {
                return;
            }
            if (index % FOLDER_LOOKAHEAD === 0) {
                this.lookAheadScaffoldFolders(folders.slice(index, index + FOLDER_LOOKAHEAD), depth);
            }
            const child = folders[index];
            // Without a manifest it is no app, whatever its package manager.
            if (await this.fileService.exists(child.resource.resolve('package.json'))) {
                const pm = await this.detectPackageManager(child.resource, await this.readPackageJson(child.resource));
                const candidate = await this.toAppCandidate(workspaceRoot, child.resource, pm);
                if (candidate) {
                    apps.push(candidate);
                    continue;
                }
            }
            await this.collectScaffoldSubfolderApps(workspaceRoot, child.resource, depth + 1, apps);
        }
    }

    protected scaffoldFolders(children: readonly FileStat[]): FileStat[] {
        return children.filter(child => child.isDirectory && !child.name.startsWith('.') && !SCAFFOLD_SUBFOLDER_SKIP.has(child.name));
    }

    /** The manifests of `folders`, and the ones a level below the folders without any, which are searched next. */
    protected lookAheadScaffoldFolders(folders: readonly FileStat[], depth: number): void {
        for (const folder of folders) {
            this.lookAheadPackage(folder.resource).then(async found => {
                if (!found && depth + 1 < MAX_SCAFFOLD_DISCOVERY_DEPTH) {
                    const { children } = await this.fileService.resolve(folder.resource);
                    this.lookAheadPackages(this.scaffoldFolders(children ?? []).slice(0, FOLDER_LOOKAHEAD).map(child => child.resource));
                }
            }).catch(() => undefined);
        }
    }

    protected compareScaffoldCandidates(a: QaapMonorepoAppCandidate, b: QaapMonorepoAppCandidate): number {
        const score = (kind: QaapProjectKind): number => {
            switch (kind) {
                case 'node-vite': return 0;
                case 'node-next': return 1;
                case 'node-astro': return 2;
                case 'node-svelte': return 3;
                case 'node-remix': return 4;
                case 'node-cra': return 5;
                case 'node-nuxt': return 6;
                default: return 10;
            }
        };
        const byKind = score(a.kind) - score(b.kind);
        if (byKind !== 0) {
            return byKind;
        }
        return a.relativePath.localeCompare(b.relativePath);
    }

    protected async readPackageJson(packageRoot: URI): Promise<PackageJsonShape> {
        try {
            const content = await this.fileService.read(packageRoot.resolve('package.json'));
            return JSON.parse(content.value || '{}') as PackageJsonShape;
        } catch {
            return {};
        }
    }

    /**
     * Returns the monorepo flavor (workspaces / turbo / nx / pnpm-workspace / …) and the runnable
     * sub-apps. Apps are filtered to ones that ship a `dev`-like script so the UI can offer them
     * as one-tap previews. When no marker is found and the workspace contains conventional
     * `apps/*` or `packages/*` folders with `package.json`, we treat it as an implicit monorepo.
     */
    protected async detectMonorepo(
        rootUri: URI,
        pkg: PackageJsonShape,
        pm: QaapPackageManager,
        buildPolicy: QaapPreviewBuildPolicy = 'manual',
    ): Promise<{ flavor: QaapMonorepoFlavor | undefined; apps: QaapMonorepoAppCandidate[] }> {
        const { flavor, patterns } = await this.detectMonorepoLayout(rootUri, pkg);
        if (!flavor && patterns.length === 0) {
            return { flavor: undefined, apps: [] };
        }
        const candidateUris = await this.resolveWorkspacePatterns(rootUri, patterns);
        const workspaceMember = flavor !== undefined && PACKAGE_MANAGER_WORKSPACE_FLAVORS.has(flavor);
        const apps: QaapMonorepoAppCandidate[] = [];
        for (let index = 0; index < candidateUris.length; index++) {
            if (apps.length >= MAX_MONOREPO_APPS) {
                break;
            }
            if (index % FOLDER_LOOKAHEAD === 0) {
                this.lookAheadPackages(candidateUris.slice(index, index + FOLDER_LOOKAHEAD));
            }
            const appUri = candidateUris[index];
            const candidate = await this.toAppCandidate(rootUri, appUri, pm, workspaceMember, buildPolicy);
            if (candidate) {
                apps.push(candidate);
            }
        }
        if (workspaceMember) {
            // Manifests are memoized for this detection only, so a later detection (after an install
            // or an edit) always reads fresh files. The workspace-wide bin scan (Theia has ~100
            // members) runs only when an app's script bin is not a declared dependency.
            const manifests = new Map<string, Promise<PackageJsonShape | undefined>>();
            const readMember = (uri: URI): Promise<PackageJsonShape | undefined> => {
                const key = uri.toString();
                let manifest = manifests.get(key);
                if (!manifest) {
                    manifest = this.readPackageJson(uri);
                    manifests.set(key, manifest);
                }
                return manifest;
            };
            let workspaceBins: Promise<ReadonlySet<string>> | undefined;
            const scanWorkspaceBins = async (): Promise<ReadonlySet<string>> => {
                const bins = new Set<string>();
                candidateUris.forEach(memberUri => readMember(memberUri));
                for (const memberUri of candidateUris) {
                    const member = await readMember(memberUri);
                    // Workspace packages' bins (a `fixture-serve` tool package) are install output too.
                    declaredPackageBins(member?.name, member?.bin).forEach(bin => bins.add(bin));
                }
                return bins;
            };
            for (let index = 0; index < apps.length; index++) {
                const app = apps[index];
                const manifest = await readMember(app.rootUri) ?? {};
                const script = manifest.scripts?.[this.pickDevScript(manifest.scripts ?? {}) ?? ''];
                if (typeof script !== 'string') {
                    continue;
                }
                let devScriptBinary = this.installedScriptBinary(script, [manifest, pkg]);
                if (!devScriptBinary && extractScriptBinary(script)) {
                    workspaceBins ??= scanWorkspaceBins();
                    devScriptBinary = this.installedScriptBinary(script, [manifest, pkg], await workspaceBins);
                }
                apps[index] = devScriptBinary ? { ...app, devScriptBinary } : app;
            }
        }
        // Keep apps in a stable, predictable order: `apps/*` first, then alphabetically.
        apps.sort((a, b) => {
            const aIsApps = a.relativePath.startsWith('apps/') ? 0 : 1;
            const bIsApps = b.relativePath.startsWith('apps/') ? 0 : 1;
            if (aIsApps !== bIsApps) {
                return aIsApps - bIsApps;
            }
            return a.relativePath.localeCompare(b.relativePath);
        });
        if (apps.length === 0) {
            return { flavor, apps: [] };
        }
        return { flavor: flavor ?? 'implicit', apps };
    }

    /**
     * Resolves the workspace marker (pnpm-workspace.yaml, package.json `workspaces`, turbo.json,
     * nx.json, lerna.json) and returns the glob patterns to enumerate. Falls back to the
     * conventional `apps/*` / `packages/*` set when only a build-graph file (turbo/nx) is found
     * without an explicit packages list.
     */
    protected async detectMonorepoLayout(
        rootUri: URI,
        pkg: PackageJsonShape,
    ): Promise<{ flavor: QaapMonorepoFlavor | undefined; patterns: string[] }> {
        const pnpmWorkspace = rootUri.resolve('pnpm-workspace.yaml');
        if (await this.fileService.exists(pnpmWorkspace)) {
            try {
                const content = await this.fileService.read(pnpmWorkspace);
                let patterns = parsePnpmWorkspaceYaml(content.value || '');
                if (patterns.length === 0) {
                    patterns = this.parseNpmWorkspacesField(pkg.workspaces);
                }
                if (patterns.length === 0) {
                    patterns = await this.implicitMonorepoPatterns(rootUri);
                }
                return { flavor: 'pnpm-workspace', patterns };
            } catch {
                /* fall through */
            }
        }
        if (Array.isArray(pkg.workspaces) || (pkg.workspaces && typeof pkg.workspaces === 'object')) {
            const patterns = this.parseNpmWorkspacesField(pkg.workspaces);
            const flavor = await this.workspacesFlavorFromLockfiles(rootUri);
            return { flavor, patterns };
        }
        const lernaJson = rootUri.resolve('lerna.json');
        if (await this.fileService.exists(lernaJson)) {
            try {
                const content = await this.fileService.read(lernaJson);
                const parsed = JSON.parse(content.value || '{}');
                if (Array.isArray(parsed.packages)) {
                    return { flavor: 'lerna', patterns: this.coercePatternArray(parsed.packages) };
                }
            } catch {
                /* fall through */
            }
            // lerna without explicit `packages` defaults to packages/*.
            return { flavor: 'lerna', patterns: ['packages/*'] };
        }
        const turboJson = rootUri.resolve('turbo.json');
        if (await this.fileService.exists(turboJson)) {
            return { flavor: 'turborepo', patterns: ['apps/*', 'packages/*'] };
        }
        const nxJson = rootUri.resolve('nx.json');
        if (await this.fileService.exists(nxJson)) {
            return { flavor: 'nx', patterns: ['apps/*', 'packages/*', 'libs/*'] };
        }
        const implicitPatterns = await this.implicitMonorepoPatterns(rootUri);
        return { flavor: implicitPatterns.length ? 'implicit' : undefined, patterns: implicitPatterns };
    }

    protected async implicitMonorepoPatterns(rootUri: URI): Promise<string[]> {
        const implicitPatterns: string[] = [];
        for (const dir of IMPLICIT_MONOREPO_DIRS) {
            if (await this.fileService.exists(rootUri.resolve(dir))) {
                implicitPatterns.push(`${dir}/*`);
            }
        }
        return implicitPatterns;
    }

    protected async workspacesFlavorFromLockfiles(rootUri: URI): Promise<QaapMonorepoFlavor> {
        if (await this.fileService.exists(rootUri.resolve('pnpm-lock.yaml'))) {
            return 'pnpm-workspace';
        }
        if (await this.fileService.exists(rootUri.resolve('yarn.lock'))) {
            return 'yarn-workspaces';
        }
        return 'npm-workspaces';
    }

    protected parseNpmWorkspacesField(field: unknown): string[] {
        if (Array.isArray(field)) {
            return this.coercePatternArray(field);
        }
        if (field && typeof field === 'object') {
            const packages = (field as { packages?: unknown }).packages;
            if (Array.isArray(packages)) {
                return this.coercePatternArray(packages);
            }
        }
        return [];
    }

    protected coercePatternArray(items: unknown[]): string[] {
        const out: string[] = [];
        for (const item of items) {
            if (typeof item === 'string' && item.trim().length > 0) {
                out.push(item.trim());
            }
        }
        return out;
    }

    /**
     * Expands the workspace globs into folder URIs. Only the trailing `*` pattern is supported
     * (`apps/*`, `packages/*`, `services/*`, …) — that covers virtually every monorepo we have
     * seen in the wild and avoids pulling in a glob dependency.
     */
    protected async resolveWorkspacePatterns(rootUri: URI, patterns: string[]): Promise<URI[]> {
        const seen = new Set<string>();
        const out: URI[] = [];
        for (const pattern of patterns) {
            const sanitized = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
            if (sanitized.includes('**')) {
                // Skip deep globs; we deliberately keep this scan bounded.
                continue;
            }
            if (sanitized.endsWith('/*')) {
                const parentRel = sanitized.slice(0, -2);
                const parentUri = parentRel.length ? rootUri.resolve(parentRel) : rootUri;
                if (!(await this.fileService.exists(parentUri))) {
                    continue;
                }
                try {
                    const stat = await this.fileService.resolve(parentUri);
                    for (const child of stat.children ?? []) {
                        if (!child.isDirectory) {
                            continue;
                        }
                        if (child.name.startsWith('.') || child.name === 'node_modules') {
                            continue;
                        }
                        const key = child.resource.toString();
                        if (seen.has(key)) {
                            continue;
                        }
                        seen.add(key);
                        out.push(child.resource);
                    }
                } catch {
                    /* directory not readable — skip */
                }
                continue;
            }
            if (sanitized.includes('*')) {
                // Other wildcards aren't supported yet; ignore quietly.
                continue;
            }
            // Plain folder reference (no glob): treat as a single app.
            const direct = rootUri.resolve(sanitized);
            if (await this.fileService.exists(direct)) {
                const key = direct.toString();
                if (!seen.has(key)) {
                    seen.add(key);
                    out.push(direct);
                }
            }
        }
        return out;
    }

    protected async toAppCandidate(
        rootUri: URI,
        appUri: URI,
        rootPm: QaapPackageManager,
        workspaceMember: boolean = false,
        buildPolicy: QaapPreviewBuildPolicy = 'manual',
    ): Promise<QaapMonorepoAppCandidate | undefined> {
        const packageJsonUri = appUri.resolve('package.json');
        if (!(await this.fileService.exists(packageJsonUri))) {
            return undefined;
        }
        let pkg: PackageJsonShape;
        try {
            const content = await this.fileService.read(packageJsonUri);
            pkg = JSON.parse(content.value || '{}') as PackageJsonShape;
        } catch {
            return undefined;
        }
        const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        const devScriptKey = this.pickDevScript(scripts);
        if (!devScriptKey) {
            return undefined;
        }
        // Electron apps cannot run inside a preview iframe, so they are never offered as previewable apps.
        if (this.isElectronAppPackage(pkg, String(scripts[devScriptKey]))) {
            return undefined;
        }
        const { kind, expectedPort: frameworkPort } = this.guessFramework(pkg);
        const expectedPort = await this.resolveConfiguredDevPort(appUri, pkg, kind, frameworkPort);
        const isTheiaApp = this.isTheiaPackage(pkg);
        const pkgName = typeof pkg.name === 'string' && pkg.name.trim().length > 0
            ? pkg.name.trim()
            : appUri.path.base || 'app';
        // Workspace members never build implicitly: only an opted-in project chains `build` first;
        // otherwise a certainly missing build output fails fast as `build-required`.
        const build = workspaceMember && rootPm !== 'native'
            ? await this.resolvePreviewBuildPlan(appUri, devScriptKey, String(scripts[devScriptKey]), scripts, kind, buildPolicy)
            : undefined;
        const devCommand = build?.buildScript && rootPm !== 'native'
            ? buildQaapWorkspaceScriptCommand({ packageManager: rootPm, packageName: pkgName, script: devScriptKey, buildScript: build.buildScript })
            : this.buildMonorepoDevCommand(rootPm, devScriptKey, pkgName);
        const relativePath = this.relativePathFromRoot(rootUri, appUri) ?? pkgName;
        return {
            rootUri: appUri,
            relativePath,
            name: pkgName,
            kind,
            devCommand,
            devCommandLabel: devCommand,
            expectedPort,
            ...(isTheiaApp ? { isTheiaApp } : {}),
            ...(build?.buildScript && rootPm !== 'native' ? {
                buildScript: build.buildScript,
                previewStartCommand: buildQaapWorkspaceScriptCommand({ packageManager: rootPm, packageName: pkgName, script: devScriptKey }),
            } : {}),
            ...(build?.missingOutputDir ? { buildRequired: true, buildOutputUri: appUri.resolve(build.missingOutputDir) } : {}),
            // Not opted in but a build exists: offered as the explicit "Build and start" action.
            ...(workspaceMember && rootPm !== 'native' && !build?.buildScript && typeof scripts.build === 'string' ? {
                buildAndStartCommand: buildQaapWorkspaceScriptCommand({
                    packageManager: rootPm, packageName: pkgName, script: devScriptKey, buildScript: 'build',
                }),
                previewStartCommand: devCommand,
            } : {}),
        };
    }

    /**
     * True when the app is an Electron app: it depends on `electron`, declares `theia.target` `electron`,
     * or its chosen dev script invokes electron.
     */
    protected isElectronAppPackage(pkg: PackageJsonShape, devScript: string): boolean {
        const dependsOnElectron = [pkg.dependencies, pkg.devDependencies]
            .some(deps => !!deps && typeof deps === 'object' && 'electron' in deps);
        const theiaTarget = pkg.theia && typeof pkg.theia === 'object' ? (pkg.theia as { target?: unknown }).target : undefined;
        return dependsOnElectron || theiaTarget === 'electron' || /electron/i.test(devScript);
    }

    protected relativePathFromRoot(rootUri: URI, appUri: URI): string | undefined {
        const rel = rootUri.relative(appUri);
        if (!rel) {
            return undefined;
        }
        return rel.toString().replace(/\\/g, '/');
    }

    protected async detectPackageManager(rootUri: URI, pkg: PackageJsonShape): Promise<QaapPackageManager> {
        if (typeof pkg.packageManager === 'string') {
            const fromField = parseDeclaredPackageManager(pkg.packageManager);
            if (fromField) {
                return fromField;
            }
        }
        const npmrcUri = rootUri.resolve('.npmrc');
        if (await this.fileService.exists(npmrcUri)) {
            try {
                const npmrc = await this.fileService.read(npmrcUri);
                const fromNpmrc = parseNpmrcPackageManager(npmrc.value || '');
                if (fromNpmrc) {
                    return fromNpmrc;
                }
            } catch {
                /* ignore unreadable .npmrc */
            }
        }
        for (const [lockfile, pm] of LOCKFILE_TO_PM) {
            if (await this.fileService.exists(rootUri.resolve(lockfile))) {
                return pm;
            }
        }
        return 'npm';
    }

    /** Whether `npm ci` can install from a lockfile at `rootUri` (see buildBootstrapInstallCommand). */
    protected async hasNpmLockfile(rootUri: URI): Promise<boolean> {
        return await this.fileService.exists(rootUri.resolve('package-lock.json'))
            || await this.fileService.exists(rootUri.resolve('npm-shrinkwrap.json'));
    }

    protected hasDeclaredDependencies(pkg: PackageJsonShape): boolean {
        const groups = [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies];
        return groups.some(group => !!group && typeof group === 'object' && Object.keys(group).length > 0);
    }

    protected async resolveNodeModulesPresent(
        rootUri: URI,
        kind: QaapProjectKind,
        pm: QaapPackageManager,
        apps: QaapMonorepoAppCandidate[],
        workspaceRootUri?: URI,
        rootRunnable: boolean = true,
        rootBinary?: string,
    ): Promise<boolean> {
        // Workspace dependencies live at the workspace root; a member's own node_modules only
        // holds version conflicts and says nothing about whether install ran.
        const hoistRoot = workspaceRootUri ?? rootUri;
        if (apps.length > 0) {
            for (const app of apps) {
                if (await this.fileService.exists(app.rootUri.resolve('node_modules'))
                    && await this.isAppToolingPresent(app, hoistRoot)) {
                    return true;
                }
            }
        }
        const hasRootModules = await this.fileService.exists(hoistRoot.resolve('node_modules'));
        if (!hasRootModules) {
            return false;
        }
        // pnpm's store proves an install started, not that it finished: verify bins when known.
        if (pm === 'pnpm' && !rootBinary && !apps.some(app => app.devScriptBinary)
            && await this.fileService.exists(hoistRoot.resolve('node_modules/.pnpm'))) {
            return true;
        }
        if (apps.length > 0) {
            for (const app of apps) {
                if (await this.isAppToolingPresent(app, hoistRoot)) {
                    return true;
                }
            }
        }
        if (workspaceRootUri && apps.length > 0 && !rootRunnable) {
            // Only members can be previewed and none has its tooling: install has not completed.
            return false;
        }
        if (rootBinary && !await this.isBinaryReachable(rootUri, rootBinary, hoistRoot)) {
            return false;
        }
        return this.isDevToolingPresent(rootUri, kind, hoistRoot);
    }

    /**
     * A partial or interrupted install leaves `node_modules` without the bin the script runs
     * (`sh: theia: not found`). Members of a workspace therefore also need their script's own bin,
     * in the member's or any ancestor's `node_modules/.bin` up to the workspace root.
     */
    protected async isAppToolingPresent(app: QaapMonorepoAppCandidate, workspaceRootUri: URI): Promise<boolean> {
        if (!await this.isDevToolingPresent(app.rootUri, app.kind, workspaceRootUri)) {
            return false;
        }
        return !app.devScriptBinary || this.isBinaryReachable(app.rootUri, app.devScriptBinary, workspaceRootUri);
    }

    protected async isBinaryReachable(packageRootUri: URI, binary: string, workspaceRootUri: URI): Promise<boolean> {
        const stop = workspaceRootUri.toString();
        let dir: URI | undefined = packageRootUri;
        for (let depth = 0; dir && depth < 8; depth++) {
            if (await this.fileService.exists(dir.resolve(`node_modules/.bin/${binary}`))) {
                return true;
            }
            if (dir.toString() === stop || dir.path.isRoot) {
                return false;
            }
            dir = dir.parent;
        }
        return false;
    }

    /**
     * `node_modules` alone is not enough on Docker (NODE_ENV=production installs omit devDependencies).
     * Require the CLI shim the dev script needs when we can infer it.
     * Monorepo apps often hoist binaries to the workspace root (pnpm/npm workspaces).
     */
    protected async isDevToolingPresent(
        packageRootUri: URI,
        kind: QaapProjectKind,
        workspaceRootUri?: URI,
    ): Promise<boolean> {
        const bin = this.devToolBinaryForKind(kind);
        if (!bin) {
            return true;
        }
        if (await this.fileService.exists(packageRootUri.resolve(`node_modules/.bin/${bin}`))) {
            return true;
        }
        const workspaceRoot = workspaceRootUri ?? packageRootUri;
        if (workspaceRoot.toString() !== packageRootUri.toString()) {
            return this.fileService.exists(workspaceRoot.resolve(`node_modules/.bin/${bin}`));
        }
        return false;
    }

    protected devToolBinaryForKind(kind: QaapProjectKind): string | undefined {
        switch (kind) {
            case 'node-vite':
            case 'node-svelte':
                return 'vite';
            case 'node-next':
                return 'next';
            case 'node-nuxt':
                return 'nuxt';
            case 'node-astro':
                return 'astro';
            case 'node-remix':
                return 'remix';
            case 'node-cra':
                return 'react-scripts';
            default:
                return undefined;
        }
    }

    protected buildRunCommand(pm: QaapPackageManager, script: string): string {
        switch (pm) {
            case 'pnpm': return `pnpm run ${script}`;
            case 'yarn': return `yarn ${script}`;
            case 'bun': return `bun run ${script}`;
            default: return `npm run ${script}`;
        }
    }

    /**
     * Development wrappers are not always portable to the Qaap host. For example, a project can
     * use `portless` to provision HTTPS certificates before delegating to Next, but the preview
     * already provides its own proxied origin and may not have OpenSSL installed. Run the detected
     * framework CLI directly in that case, preserving the project's framework flags.
     */
    protected buildDirectFrameworkCommand(
        kind: QaapProjectKind,
        script: string,
    ): string | undefined {
        if (!/\bportless\b/i.test(script)) {
            return undefined;
        }
        const framework = (() => {
            switch (kind) {
                case 'node-next': return { binary: 'next', command: 'dev' };
                case 'node-vite': return { binary: 'vite', command: '' };
                case 'node-astro': return { binary: 'astro', command: 'dev' };
                case 'node-svelte': return { binary: 'svelte-kit', command: 'dev' };
                case 'node-cra': return { binary: 'react-scripts', command: 'start' };
                default: return undefined;
            }
        })();
        if (!framework) {
            return undefined;
        }
        const escapedBinary = framework.binary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = new RegExp(`\\b${escapedBinary}\\b(?:\\s+${framework.command})?([^"';&|]*)`, 'i').exec(script);
        const frameworkArgs = match?.[1]?.trim() ?? '';
        const command = framework.command.length > 0
            ? `${framework.binary} ${framework.command}`
            : framework.binary;
        // Use npm's built-in local-bin resolver for the fallback. The detected package manager is
        // still used for installation and ordinary scripts, but `pnpm exec`/`yarn exec`/`bun x`
        // are not guaranteed to be available in the terminal service's non-interactive PATH. A
        // framework CLI is already installed in node_modules at this point, so npm exec is the
        // portable launcher across Windows, Linux containers, and remote VPS workspaces.
        const executor = 'npm exec --';
        return frameworkArgs.length > 0 ? `${executor} ${command} ${frameworkArgs}` : `${executor} ${command}`;
    }

    /**
     * pnpm workspaces must run from the repo root via `--filter`, not `pnpm run dev` inside the
     * package folder (Docker/VPS often only has pnpm via Corepack at the workspace root).
     */
    protected buildMonorepoDevCommand(pm: QaapPackageManager, script: string, packageName: string): string {
        if (pm === 'pnpm') {
            const quoted = packageName.replace(/'/g, '\'\\\'\'');
            return `pnpm --filter '${quoted}' ${script}`;
        }
        return this.buildRunCommand(pm, script);
    }

    protected pickDevScript(scripts: Record<string, unknown>): string | undefined {
        const available = Object.keys(scripts).filter(k => typeof scripts[k] === 'string');
        for (const key of DEV_SCRIPT_PRIORITY) {
            if (available.includes(key)) {
                return key;
            }
        }
        return undefined;
    }

    /**
     * Root entry point: the plain dev script, else the first prefixed dev-style script
     * (`dev:*`, then `start:*`, then `serve:*`) that does not name a non-server task.
     */
    protected pickRootDevScript(scripts: Record<string, unknown>): string | undefined {
        const direct = this.pickDevScript(scripts);
        if (direct) {
            return direct;
        }
        const available = Object.keys(scripts).filter(k => typeof scripts[k] === 'string');
        for (const prefix of FALLBACK_DEV_SCRIPT_PREFIXES) {
            const match = available.find(key => key.startsWith(prefix)
                && !NON_SERVER_SCRIPT_SUFFIX_RE.test(key.slice(prefix.length)));
            if (match) {
                return match;
            }
        }
        return undefined;
    }

    /** True for a Theia application: depends on `@theia/core` or `@theia/cli`, or its start script runs `theia start`. */
    protected isTheiaPackage(pkg: PackageJsonShape): boolean {
        const allDeps: Record<string, unknown> = {
            ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
            ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
        };
        if ('@theia/core' in allDeps || '@theia/cli' in allDeps) {
            return true;
        }
        const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        const start = scripts.start;
        return typeof start === 'string' && /\btheia\s+start\b/.test(start);
    }

    protected guessFramework(pkg: PackageJsonShape): { kind: QaapProjectKind; expectedPort?: number } {
        const allDeps: Record<string, unknown> = {
            ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
            ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
        };
        const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        const runnableScripts = DEV_SCRIPT_PRIORITY
            .map(name => scripts[name])
            .filter((value): value is string => typeof value === 'string');
        const scriptText = runnableScripts.join('\n');
        const explicitPortMatch = EXPLICIT_SCRIPT_PORT_REGEX.exec(scriptText);
        const explicitPort = explicitPortMatch ? Number(explicitPortMatch[1]) : undefined;
        const validExplicitPort = explicitPort !== undefined && explicitPort > 0 && explicitPort < 65536
            ? explicitPort
            : undefined;
        for (const [dep, kind, port] of FRAMEWORK_BY_DEP) {
            if (dep in allDeps) {
                return { kind, expectedPort: validExplicitPort ?? port };
            }
        }
        for (const [pattern, kind, port] of FRAMEWORK_BY_SCRIPT) {
            if (pattern.test(scriptText)) {
                return { kind, expectedPort: validExplicitPort ?? port };
            }
        }
        if (isQaapStaticBootstrapCommand(scriptText)) {
            return { kind: 'static', expectedPort: validExplicitPort ?? QAAP_STATIC_DEV_PORT };
        }
        if (this.isJsonServerPackage(pkg, allDeps, scriptText)) {
            return { kind: 'node-generic', expectedPort: QAAP_THEIA_DEV_PORT };
        }
        if ('@theia/core' in allDeps || '@theia/cli' in allDeps) {
            return { kind: 'node-generic', expectedPort: QAAP_THEIA_DEV_PORT };
        }
        const start = scripts.start;
        if (typeof start === 'string' && /\btheia\s+start\b/.test(start)) {
            return { kind: 'node-generic', expectedPort: QAAP_THEIA_DEV_PORT };
        }
        return { kind: 'node-generic' };
    }

    /**
     * A Vite project's `server.port` in its config wins over the framework default, unless the dev
     * scripts already pin a port (`--port`, `PORT=`, `-p`), which `guessFramework` has honoured.
     */
    protected async resolveConfiguredDevPort(
        rootUri: URI,
        pkg: PackageJsonShape,
        kind: QaapProjectKind,
        expectedPort: number | undefined,
    ): Promise<number | undefined> {
        if (!qaapKindReadsViteConfigPort(kind)) {
            return expectedPort;
        }
        const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
        const scriptText = DEV_SCRIPT_PRIORITY
            .map(name => scripts[name])
            .filter((value): value is string => typeof value === 'string')
            .join('\n');
        if (EXPLICIT_SCRIPT_PORT_REGEX.test(scriptText)) {
            return expectedPort;
        }
        const configText = await this.readFirstText(rootUri, QAAP_VITE_CONFIG_FILE_NAMES);
        return (configText === undefined ? undefined : parseQaapViteConfigServerPort(configText)) ?? expectedPort;
    }

    protected isJsonServerPackage(
        pkg: PackageJsonShape,
        allDeps: Record<string, unknown>,
        scriptText: string,
    ): boolean {
        if (typeof pkg.name === 'string' && pkg.name.trim().toLowerCase() === 'json-server') {
            return true;
        }
        if ('json-server' in allDeps) {
            return true;
        }
        if (pkg.bin && typeof pkg.bin === 'object' && pkg.bin !== null && 'json-server' in pkg.bin) {
            return true;
        }
        return /\bjson-server\b/i.test(scriptText);
    }
}
