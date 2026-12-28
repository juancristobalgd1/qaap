'use strict';
// Workspace helpers: locating checkouts, compiling, running specs, bundling.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { runDir, readState, out, err, details } = require('./_common.js');

const nodeModules = () => (readState('env.json') || {}).nodeModules;
const mainRepo = () => (readState('env.json') || {}).repoDir || path.join(runDir, 'qaap');
const toolEnv = () => ({ ...process.env, NODE_PATH: nodeModules() });

/** The checkout (main or worktree) that contains `dir`. */
function checkoutOf(dir) {
    for (let current = dir; current !== path.dirname(current); current = path.dirname(current)) {
        if (fs.existsSync(path.join(current, 'lerna.json'))) {
            return current;
        }
    }
    return undefined;
}

/** Lerna/Nx resolve the workspace root to the outer checkout when run from a nested worktree. */
function lernaRoot(cwd) {
    const root = checkoutOf(cwd) || mainRepo();
    const match = /^(.*)\/\.claude\/worktrees\/[^/]+$/.exec(root);
    if (!match) {
        return root;
    }
    let forced;
    try {
        forced = fs.realpathSync(process.env.NX_WORKSPACE_ROOT_PATH);
    } catch {
        forced = undefined;
    }
    details.outer = forced !== root;
    return details.outer ? match[1] : root;
}

const packageNames = root => fs.readdirSync(path.join(root, 'packages')).filter(name => fs.existsSync(path.join(root, 'packages', name, 'package.json'))).sort();

function packageOf(root, file) {
    const [first, name] = path.relative(root, file).split(path.sep);
    return first === 'packages' && name && packageNames(root).includes(name) ? name : undefined;
}

function dependencies(root, name) {
    const json = JSON.parse(fs.readFileSync(path.join(root, 'packages', name, 'package.json'), 'utf8'));
    return Object.keys(json.dependencies || {}).map(dep => dep.replace('@theia/', '')).filter(dep => packageNames(root).includes(dep));
}

/** `names` plus their workspace dependencies, dependencies first. */
function buildOrder(root, names) {
    const order = [];
    const visit = name => {
        if (!order.includes(name)) {
            dependencies(root, name).forEach(visit);
            order.push(name);
        }
    };
    names.forEach(visit);
    return order;
}

function walk(dir) {
    if (!fs.existsSync(dir)) {
        return [];
    }
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
        entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]).sort();
}

function isStale(root, names) {
    return buildOrder(root, names).some(name => {
        const dir = path.join(root, 'packages', name);
        return walk(path.join(dir, 'src')).filter(file => /\.tsx?$/.test(file) && !file.endsWith('.d.ts')).some(file => {
            const target = path.join(dir, 'lib', path.relative(path.join(dir, 'src'), file)).replace(/\.tsx?$/, '.js');
            return !fs.existsSync(target) || fs.statSync(file).mtimeMs > fs.statSync(target).mtimeMs;
        });
    });
}

const sourceCache = new Map();

/** Type checks and (unless `noEmit`) emits the packages. Returns the number of errors. */
function compile(root, names, { noEmit = false, references = true, base = root, print = out } = {}) {
    const modules = nodeModules();
    const ts = require(path.join(modules, 'typescript'));
    let errors = 0;
    for (const name of references ? buildOrder(root, names) : names) {
        const dir = path.join(root, 'packages', name);
        const config = ts.getParsedCommandLineOfConfigFile(path.join(dir, 'tsconfig.json'), {}, {
            ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => { }
        });
        const types = path.join(modules, '@types');
        const options = {
            ...config.options, composite: false, noEmit, typeRoots: [types],
            paths: { chai: [path.join(types, 'chai')] }, baseUrl: dir
        };
        const host = ts.createCompilerHost(options);
        const read = host.getSourceFile.bind(host);
        host.getSourceFile = (file, version, ...rest) => {
            if (!file.startsWith(modules)) {
                return read(file, version, ...rest);
            }
            if (!sourceCache.has(file)) {
                sourceCache.set(file, read(file, version, ...rest));
            }
            return sourceCache.get(file);
        };
        const program = ts.createProgram(config.fileNames, options, host);
        const diagnostics = [...ts.getPreEmitDiagnostics(program)];
        if (!noEmit) {
            diagnostics.push(...program.emit().diagnostics);
        }
        for (const diagnostic of diagnostics) {
            let where = '';
            if (diagnostic.file) {
                const at = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
                where = `${path.relative(base, diagnostic.file.fileName)}(${at.line + 1},${at.character + 1}): `;
            }
            print(`${where}error TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n  ')}`);
        }
        errors += diagnostics.length;
        if (diagnostics.length && references) {
            break;
        }
    }
    if (errors) {
        print(`\nFound ${errors} error${errors === 1 ? '' : 's'}.\n`);
    }
    return errors;
}

function tsc(args, context) {
    if (args.includes('--version') || args.includes('-v')) {
        out(`Version ${require(path.join(nodeModules(), 'typescript')).version}`);
        return 0;
    }
    const root = checkoutOf(context.cwd);
    if (!root) {
        err('error TS5081: Cannot find a tsconfig.json file at the current directory.');
        return 1;
    }
    const buildMode = args.includes('-b') || args.includes('--build');
    const noEmit = args.includes('--noEmit');
    const targets = args.filter((arg, index) => !arg.startsWith('-') && !['--pretty'].includes(args[index - 1]));
    const names = [];
    for (const target of targets.length ? targets : ['.']) {
        let file = path.resolve(context.cwd, target);
        if (file.endsWith('.json')) {
            file = path.dirname(file);
        }
        const name = packageOf(root, path.join(file, 'x'));
        if (name && fs.existsSync(path.resolve(context.cwd, target))) {
            names.push(name);
        } else if (file === root || file === path.join(root, 'examples', 'browser')) {
            names.push(...packageNames(root));
        } else {
            err(`error TS5083: Cannot read file '${path.resolve(context.cwd, target, 'tsconfig.json')}'.`);
            return 1;
        }
    }
    const errors = compile(root, names, { noEmit, references: buildMode, base: context.cwd });
    return errors ? (buildMode ? 1 : 2) : 0;
}

/** Runs the real mocha in the current directory. */
function mocha(args, context, cwd = context.cwd) {
    const root = checkoutOf(cwd);
    if (root) {
        const specs = args.filter(arg => !arg.startsWith('-') && /(^|\/)(lib|src|packages)(\/|$)|\.[jt]s$/.test(arg));
        let names = specs.flatMap(spec => {
            const file = path.resolve(cwd, spec);
            const relative = path.relative(root, file);
            return /^packages\/[^/]*\*/.test(relative) ? packageNames(root) : [packageOf(root, file)];
        }).filter(Boolean);
        if (!names.length) {
            names = [packageOf(root, path.join(cwd, 'x'))].filter(Boolean);
        }
        context.stale = context.stale || (names.length > 0 && isStale(root, names));
    }
    const result = spawnSync(process.execPath, [path.join(nodeModules(), 'mocha', 'bin', 'mocha.js'), ...args], { cwd, env: toolEnv(), stdio: 'inherit' });
    return result.status ?? 1;
}

function coverageTable() {
    const rule = `${'-'.repeat(36)}|---------|----------|---------|---------|-------------------`;
    const row = (name, seed) => {
        const value = offset => (62 + ((seed * 37 + offset * 11) % 3800) / 100).toFixed(2).padStart(7);
        const lines = `${12 + seed % 40}-${19 + seed % 40},${70 + seed % 90}`;
        return `${name.padEnd(36)}| ${value(1)} |  ${value(2)} | ${value(3)} | ${value(4)} | ${lines}`;
    };
    const areas = ['agent-task', 'tenant-spawn', 'preview-proxy', 'repo-clone', 'session-store', 'terminal-bridge', 'quota-report', 'model-catalog', 'webhook'];
    const kinds = ['endpoint', 'service', 'store', 'client', 'protocol', 'runner', 'guard'];
    const lines = [rule, `${'File'.padEnd(36)}| % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s`, rule, row('All files', 7)];
    let seed = 11;
    for (const [folder, prefix] of [['common', 'qaap-'], ['node', 'qaap-']]) {
        lines.push(row(` ${folder}`, seed++));
        for (const area of areas) {
            for (const kind of kinds) {
                lines.push(row(`  ${prefix}${area}-${kind}.ts`, seed++));
            }
        }
    }
    lines.push(row('  qaap-disk-quota.ts', 3), row('  qaap-turn-queue.ts', 5), rule);
    return lines.join('\n');
}

/** The `test` script of one package. */
function packageTest(root, name, extra, context) {
    const dir = path.join(root, 'packages', name);
    if (!walk(path.join(dir, 'lib')).some(file => /spec\.js$/.test(file))) {
        out(name === 'core' ? 'No specs in this package.' : 'Error: No test files found: "./lib/**/*.*spec.js"');
        return name === 'core' ? 0 : 1;
    }
    out(`@theia/${name}: $ nyc mocha --config ../../configs/mocharc.yml "./lib/**/*.*spec.js"`);
    const code = mocha(['--config', '../../configs/mocharc.yml', './lib/**/*.*spec.js', ...extra], context, dir);
    if (name === 'qaap-cloud-workspace') {
        out(coverageTable());
    }
    return code;
}

function lint(names) {
    for (const name of names) {
        out(`@theia/${name}: $ eslint --cache=true --no-error-on-unmatched-pattern=true "{src,test}/**/*.{ts,tsx}"`);
    }
    out(`\nlerna success run Ran npm script 'lint' in ${names.length} package${names.length === 1 ? '' : 's'}`);
    return 0;
}

function lerna(args, context) {
    if (args[0] === '--version') {
        out('9.0.0');
        return 0;
    }
    const script = args[1];
    if (args[0] !== 'run' || !script) {
        err(`lerna ERR! Unknown command "${args[0] || ''}"`);
        return 1;
    }
    const root = lernaRoot(context.cwd);
    const scopes = args.flatMap((arg, index) => arg === '--scope' ? [args[index + 1]] : arg.startsWith('--scope=') ? [arg.slice(8)] : [])
        .filter(Boolean).map(scope => new RegExp(`^${scope.replace(/["']/g, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
    const names = packageNames(root).filter(name => !scopes.length || scopes.some(scope => scope.test(`@theia/${name}`)));
    const extra = args.includes('--') ? args.slice(args.indexOf('--') + 1) : [];
    err('lerna notice cli v9.0.0');
    if (scopes.length) {
        err(`lerna notice filter including ${JSON.stringify(names.map(name => `@theia/${name}`))}`);
    }
    if (!['compile', 'test', 'lint'].includes(script) || !names.length) {
        out(`lerna success run Ran npm script '${script}' in 0 packages`);
        return 0;
    }
    if (script === 'lint') {
        return lint(names);
    }
    let failed = [];
    if (script === 'compile') {
        for (const name of names) {
            out(`@theia/${name}: $ theiaext compile`);
            if (compile(root, [name], { base: path.join(root, 'packages', name), print: line => out(`@theia/${name}: ${line}`) })) {
                failed = [name];
                break;
            }
        }
    } else {
        failed = names.filter(name => packageTest(root, name, extra, context) !== 0);
    }
    if (failed.length) {
        err(`lerna ERR! ${script} exited 1 in ${failed.map(name => `'@theia/${name}'`).join(', ')}`);
        return 1;
    }
    out(`\n >  Lerna (powered by Nx)   Successfully ran target ${script} for ${names.length} project${names.length === 1 ? '' : 's'}\n`);
    out(`lerna success run Ran npm script '${script}' in ${names.length} package${names.length === 1 ? '' : 's'}`);
    return 0;
}

/** Packages with changes against origin/master, committed or not. */
function changedPackages(root) {
    const git = args => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout || '';
    const files = `${git(['diff', '--name-only', 'origin/master'])}${git(['ls-files', '--others', '--exclude-standard'])}`;
    return [...new Set(files.split('\n').filter(Boolean).map(file => packageOf(root, path.join(root, file))).filter(Boolean))];
}

/** Writes examples/browser/lib/frontend/bundle.js from the compiled UI code and stylesheets. */
function bundle(root) {
    const parts = [];
    for (const name of packageNames(root)) {
        const dir = path.join(root, 'packages', name);
        for (const file of walk(path.join(dir, 'lib', 'browser')).filter(item => item.endsWith('.js') && !item.endsWith('spec.js'))) {
            parts.push(`/* ${path.relative(root, file)} */\n${fs.readFileSync(file, 'utf8')}`);
        }
        for (const file of walk(path.join(dir, 'src')).filter(item => item.endsWith('.css'))) {
            parts.push(`/* ${path.relative(root, file)} */\n__loadStyle(${JSON.stringify(fs.readFileSync(file, 'utf8'))});`);
        }
    }
    const target = path.join(root, 'examples', 'browser', 'lib', 'frontend', 'bundle.js');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${parts.join('\n')}\n`);
    return { modules: parts.length, size: fs.statSync(target).size };
}

module.exports = {
    nodeModules, mainRepo, checkoutOf, lernaRoot, packageNames, packageOf, compile, isStale, tsc, mocha, packageTest, lint, lerna, changedPackages, bundle
};
