#!/usr/bin/env node
/**
 * Syncs generated frontend static files into lib/frontend (Qaap login gate + index.html)
 * and creates .gz companion files for large JS/CSS assets so the Express server can serve
 * pre-compressed content (37 MB bundle.js → ~9 MB gzipped).
 * Run after `theia build` — lib/ is not updated automatically otherwise.
 */
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants as zlibConstants, createBrotliCompress, createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import resolvePackagePath from 'resolve-package-path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const qaapRoot = path.dirname(resolvePackagePath('@theia/qaap-product', root));
const requireFromBrowserScript = createRequire(import.meta.url);
const { injectBootPreloads, injectBootStylesheets, patchIndexForFreshAssets: patchFreshAssets } = requireFromBrowserScript(
    path.join(qaapRoot, 'resources', 'qaap-frontend-asset-policy.cjs'),
);
const libFrontend = path.join(root, 'lib', 'frontend');
const srcFrontend = path.join(root, 'src-gen', 'frontend');
const srcIndex = path.join(srcFrontend, 'index.html');
const srcManifest = path.join(srcFrontend, 'manifest.webmanifest');
const srcServiceWorker = path.join(srcFrontend, 'service-worker.js');

function copyIfExists(from, to) {
    if (fs.existsSync(from)) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
        return true;
    }
    return false;
}

fs.mkdirSync(libFrontend, { recursive: true });

// A build killed mid-compression leaves `<file>.gz.tmp` / `<file>.br.tmp` behind (see writeCompressedAtomically).
for (const orphan of fs.readdirSync(libFrontend).filter(f => /\.(gz|br)\.tmp$/.test(f))) {
    fs.rmSync(path.join(libFrontend, orphan), { force: true });
}

const libIndex = path.join(libFrontend, 'index.html');
if (!copyIfExists(srcIndex, libIndex)) {
    console.warn('[qaap] src-gen/frontend/index.html missing — run: npx theia generate');
}

const BUNDLE_SCRIPT = '<script type="text/javascript" src="./bundle.js" charset="utf-8"></script>';
const GATE_SCRIPT = '<script type="text/javascript" src="./qaap-login-gate.js" charset="utf-8"></script>';
const BUILD_VERSION = Date.now().toString(36);

function patchIndexForLoginGate(indexPath) {
    if (!fs.existsSync(indexPath) || !fs.existsSync(path.join(libFrontend, 'qaap-login-gate.js'))) {
        return;
    }
    let html = fs.readFileSync(indexPath, 'utf8');
    if (html.includes('qaap-login-gate.js')) {
        return;
    }
    if (html.includes(BUNDLE_SCRIPT)) {
        html = html.replace(BUNDLE_SCRIPT, GATE_SCRIPT);
    } else {
        html = html.replace('</body>', `    ${GATE_SCRIPT}\n</body>`);
    }
    fs.writeFileSync(indexPath, html, 'utf8');
}

function patchIndexForFreshAssets(indexPath) {
    const bundleCss = path.join(libFrontend, 'bundle.css');
    const bundleJs = path.join(libFrontend, 'bundle.js');
    if (!fs.existsSync(indexPath) || !fs.existsSync(bundleCss) || !fs.existsSync(bundleJs)) {
        return;
    }
    const html = patchFreshAssets(fs.readFileSync(indexPath, 'utf8'), BUILD_VERSION);
    fs.writeFileSync(indexPath, html, 'utf8');
}

/** Lazy stylesheets the Work Hub landing needs at first paint (written by esbuild.mjs). */
function patchIndexForBootStylesheets(indexPath) {
    const listPath = path.join(root, 'lib', '.qaap-boot-stylesheets.json');
    if (!fs.existsSync(indexPath) || !fs.existsSync(listPath)) {
        return;
    }
    const files = JSON.parse(fs.readFileSync(listPath, 'utf8'))
        .filter(file => fs.existsSync(path.join(libFrontend, file)));
    fs.writeFileSync(indexPath, injectBootStylesheets(fs.readFileSync(indexPath, 'utf8'), files), 'utf8');
}

/** Heaviest static boot JS chunks for speculative modulepreload (written by esbuild.mjs). */
function patchIndexForBootPreloads(indexPath) {
    const preloadsPath = path.join(root, 'lib', '.qaap-boot-preloads.json');
    if (!fs.existsSync(indexPath) || !fs.existsSync(preloadsPath)) {
        return;
    }
    const raw = JSON.parse(fs.readFileSync(preloadsPath, 'utf8'));
    const filterExisting = list => (Array.isArray(list) ? list : [])
        .filter(file => typeof file === 'string' && fs.existsSync(path.join(libFrontend, file)));
    fs.writeFileSync(indexPath, injectBootPreloads(fs.readFileSync(indexPath, 'utf8'), {
        full: filterExisting(raw?.full),
        mobile: filterExisting(raw?.mobile),
    }), 'utf8');
}

/**
 * Code-split chunks are content-addressed (`chunk-<hash>.js`) and served `immutable`, so their
 * bytes must never change after esbuild hashed them and their imports must stay bare. Never
 * query-stamp chunk imports: a stamp written after hashing leaves one URL with different bytes
 * per build, a cached chunk then imports an older build's chunk URLs and the module graph is
 * evaluated twice (duplicate `@injectable`, missing bindings, "took too long to start").
 *
 * Walk the chunk graph from the ES module entry points and fail the build when it is not coherent
 * (a referenced chunk is missing, or an import carries a query), e.g. after a partial esbuild write.
 */
function verifyFrontendChunkGraph() {
    const entryPoints = ['bundle.js', 'bundle-mobile.js', 'secondary-window.js'];
    const chunkImport = /(["'])\.\/(chunk-[A-Z0-9]+\.js)(\?[^"']*)?\1/g;
    const problems = [];
    const visited = new Set();
    const queue = [];
    for (const entry of entryPoints) {
        if (fs.existsSync(path.join(libFrontend, entry))) {
            queue.push(entry);
        } else if (entry === 'bundle.js') {
            problems.push('bundle.js is missing');
        }
    }
    while (queue.length) {
        const file = queue.shift();
        if (visited.has(file)) {
            continue;
        }
        visited.add(file);
        const source = fs.readFileSync(path.join(libFrontend, file), 'utf8');
        for (const [, , chunk, query] of source.matchAll(chunkImport)) {
            if (query) {
                problems.push(`${file} imports ./${chunk}${query} (chunk imports must not carry a query)`);
            }
            if (fs.existsSync(path.join(libFrontend, chunk))) {
                queue.push(chunk);
            } else {
                problems.push(`${file} imports ./${chunk}, which does not exist`);
            }
        }
    }
    if (problems.length) {
        console.error('[qaap] lib/frontend chunk graph is incoherent — the esbuild step likely failed or wrote partially.');
        console.error('[qaap] Stop the dev server (Windows locks served files) and rerun `npm run build:browser`.');
        for (const problem of problems.slice(0, 20)) {
            console.error(`[qaap]   ${problem}`);
        }
        process.exit(1);
    }
    console.log(`[qaap] verified frontend chunk graph: ${visited.size} modules reachable from entry points`);
}

// Fail before stamping index.html: a stamped shell pointing at a broken bundle is what a
// browser would pick up on the next reload.
verifyFrontendChunkGraph();
patchIndexForLoginGate(libIndex);
// The development browser can retain generated assets across reloads. Give the
// non-hashed entry points (CSS, JS bundle, login gate) a build version so the new
// visual contract is fetched as one coherent build. Chunks below the bundle are
// content-hashed and need no stamp (see verifyFrontendChunkGraph).
patchIndexForFreshAssets(libIndex);
patchIndexForBootStylesheets(libIndex);
patchIndexForBootPreloads(libIndex);
// `theia start` serves the generated source index directly in development, while
// the bundled/static server serves lib/frontend/index.html. Keep both entry points
// versioned so a browser cannot bypass the fresh bundle through the dev server.
patchIndexForLoginGate(srcIndex);
patchIndexForFreshAssets(srcIndex);
patchIndexForBootStylesheets(srcIndex);
patchIndexForBootPreloads(srcIndex);
copyIfExists(srcManifest, path.join(libFrontend, 'manifest.webmanifest'));
// Service worker must sit at the same scope as index.html so it can control the whole app.
copyIfExists(srcServiceWorker, path.join(libFrontend, 'service-worker.js'));

try {
    const gate = path.join(qaapRoot, 'resources', 'qaap-login-gate.js');
    copyIfExists(gate, path.join(libFrontend, 'qaap-login-gate.js'));
    // Sign-in screen artwork (the app screenshot shown inside the phone).
    const loginArt = path.join(qaapRoot, 'resources', 'login');
    if (fs.existsSync(loginArt)) {
        fs.cpSync(loginArt, path.join(libFrontend, 'login'), { recursive: true });
    }
    // Public marketing page shown at / to signed-out visitors (see qaap-login-gate.js).
    const landing = path.join(qaapRoot, 'resources', 'landing');
    if (fs.existsSync(landing)) {
        fs.cpSync(landing, path.join(libFrontend, 'landing'), { recursive: true });
    }
    const legal = path.join(qaapRoot, 'resources', 'legal');
    if (fs.existsSync(legal)) {
        fs.cpSync(legal, path.join(libFrontend, 'legal'), { recursive: true });
    }
} catch {
    console.warn('[qaap] @theia/qaap-product not found — skipping qaap-login-gate.js / legal pages');
}

const media = path.join(root, 'media');
if (fs.existsSync(media)) {
    fs.cpSync(media, path.join(libFrontend, 'media'), { recursive: true });
}

// Pre-compress large assets so the Express server (serveGzipped / QaapBrotliStaticContribution)
// can serve .gz / .br directly in production. In local development (`npm run build:browser`),
// loopback serving does not need pre-compressed companions for hundreds of chunks, and both
// middlewares fall back to the uncompressed file when no companion exists. Skip pre-compression
// in development by default (removing stale companions so outdated bytes are never served);
// pass `--compress` or `QAAP_DEV_COMPRESS=1` to force it in development.
const GZIP_EXTS = /\.(js|css|wasm|svg|html|json)$/i;
const GZIP_MIN_BYTES = 1024; // skip tiny files where gzip overhead isn't worth it
const PRODUCTION = process.argv.includes('--production')
    || process.argv.some((arg, i, argv) => arg === '--mode=production' || (arg === '--mode' && argv[i + 1] === 'production'))
    || process.env.NODE_ENV === 'production';
const FORCE_DEV_COMPRESS = process.argv.includes('--compress')
    || /^(1|true|yes)$/i.test(process.env.QAAP_DEV_COMPRESS ?? '');
const SHOULD_COMPRESS = PRODUCTION || FORCE_DEV_COMPRESS;
const GZIP_LEVEL = PRODUCTION ? 9 : 6;
const BROTLI_EXTS = /\.(js|css)$/i;
const BROTLI_QUALITY = PRODUCTION ? 10 : 5;
const parsedConcurrency = Number.parseInt(process.env.QAAP_COMPRESS_CONCURRENCY ?? '', 10);
const COMPRESS_CONCURRENCY = Number.isInteger(parsedConcurrency) && parsedConcurrency >= 1
    ? parsedConcurrency
    : Math.max(1, Math.min(os.cpus().length, 8));

/**
 * Compress into `<target>.tmp` and rename it over `target`: an interrupted build never leaves a
 * truncated companion, which the mtime check above would then treat as up to date and serve.
 */
async function writeCompressedAtomically(filePath, targetPath, compressor) {
    const tmpPath = targetPath + '.tmp';
    try {
        await pipeline(fs.createReadStream(filePath), compressor, fs.createWriteStream(tmpPath));
        fs.renameSync(tmpPath, targetPath);
    } catch (error) {
        fs.rmSync(tmpPath, { force: true });
        throw error;
    }
}

async function gzipFile(filePath) {
    const stat = fs.statSync(filePath);
    if (stat.size < GZIP_MIN_BYTES) { return; }
    const gzPath = filePath + '.gz';
    const srcMtime = stat.mtimeMs;
    if (fs.existsSync(gzPath)) {
        const gzMtime = fs.statSync(gzPath).mtimeMs;
        if (gzMtime >= srcMtime) { return; } // already up-to-date
    }
    await writeCompressedAtomically(filePath, gzPath, createGzip({ level: GZIP_LEVEL }));
}

async function brotliFile(filePath) {
    const stat = fs.statSync(filePath);
    if (stat.size < GZIP_MIN_BYTES) { return; }
    const brPath = filePath + '.br';
    if (fs.existsSync(brPath) && fs.statSync(brPath).mtimeMs >= stat.mtimeMs) { return; }
    await writeCompressedAtomically(filePath, brPath, createBrotliCompress({
        params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: stat.size,
        },
    }));
}

// Bounded pool: both gzip and high-quality Brotli are CPU-bound, and running 550-1600 streams
// concurrently via Promise.allSettled spikes memory, CPU, and file descriptors.
async function runPool(items, worker, concurrency) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
        while (next < items.length) {
            const index = next++;
            try {
                results[index] = { status: 'fulfilled', value: await worker(items[index]) };
            } catch (reason) {
                results[index] = { status: 'rejected', reason };
            }
        }
    }));
    return results;
}

if (!SHOULD_COMPRESS) {
    let removed = 0;
    for (const file of fs.readdirSync(libFrontend)) {
        if (file.endsWith('.gz') || file.endsWith('.br')) {
            fs.rmSync(path.join(libFrontend, file), { force: true });
            removed++;
        }
    }
    console.log(`[qaap] dev mode: skipped gzip/brotli pre-compression${removed ? ` (removed ${removed} stale companion(s))` : ''} — pass --compress or --mode production to enable`);
} else {
    const gzipTargets = fs.readdirSync(libFrontend)
        .filter(f => GZIP_EXTS.test(f) && !f.endsWith('.gz'))
        .map(f => path.join(libFrontend, f));

    const gzipStarted = Date.now();
    const gzipResults = await runPool(gzipTargets, gzipFile, COMPRESS_CONCURRENCY);
    const failed = gzipResults.filter(r => r.status === 'rejected');
    if (failed.length) {
        console.warn('[qaap] gzip failed for some files:', failed.map(r => r.reason).join(', '));
    }

    const compressed = gzipTargets.filter((_, i) => gzipResults[i].status === 'fulfilled');
    if (compressed.length) {
        const totals = compressed.reduce((acc, f) => {
            if (fs.existsSync(f + '.gz')) {
                acc.orig += fs.statSync(f).size;
                acc.gz += fs.statSync(f + '.gz').size;
            }
            return acc;
        }, { orig: 0, gz: 0 });
        console.log(`[qaap] gzip (l${GZIP_LEVEL}, c${COMPRESS_CONCURRENCY}): ${compressed.length} files in ${((Date.now() - gzipStarted) / 1000).toFixed(1)}s (${(totals.orig / 1e6).toFixed(1)} MB → ${(totals.gz / 1e6).toFixed(1)} MB)`);
    }

    const brotliTargets = gzipTargets.filter(f => BROTLI_EXTS.test(f));
    const brotliStarted = Date.now();
    const brotliResults = await runPool(brotliTargets, brotliFile, COMPRESS_CONCURRENCY);
    console.log(`[qaap] brotli q${BROTLI_QUALITY} (c${COMPRESS_CONCURRENCY}): ${brotliTargets.length} files in ${((Date.now() - brotliStarted) / 1000).toFixed(1)}s`);
    const brotliFailed = brotliResults.filter(r => r.status === 'rejected');
    if (brotliFailed.length) {
        console.warn('[qaap] brotli failed for some files:', brotliFailed.map(r => r.reason).join(', '));
    }
    const brotliTotals = brotliTargets.reduce((totals, f) => {
        if (fs.existsSync(f + '.br') && fs.existsSync(f + '.gz')) {
            totals.gz += fs.statSync(f + '.gz').size;
            totals.br += fs.statSync(f + '.br').size;
        }
        return totals;
    }, { gz: 0, br: 0 });
    console.log(`[qaap] brotli (q${BROTLI_QUALITY}): ${(brotliTotals.gz / 1e6).toFixed(1)} MB gzip → ${(brotliTotals.br / 1e6).toFixed(1)} MB br`);
}

// Stale code-split chunks are pruned by esbuild.mjs (qaap-prune-stale-chunks) right after the
// main build, from esbuild's metafile: it keeps this build's chunks plus the previous build's, so
// a tab still on the previous bundle can keep lazy-loading its chunks. Never prune here by
// timestamp: the bundle and its chunks can be written by different build steps.

console.log('[qaap] synced frontend static files → lib/frontend/');
