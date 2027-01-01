// *****************************************************************************
// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// Loads a plugin through the plugin host as the image ships it. Production runs the unbundled `lib/` output while
// the Playwright suites run the bundled one, so a failure that only exists unbundled (Theia 1.78: every VS Code
// plugin, Git included) reached production with CI green. Fed to `node` inside the candidate by qaap-image-smoke.sh.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const app = process.env.QAAP_IMAGE_APP_DIR || '/app';
const load = file => import(pathToFileURL(path.join(app, 'packages', file)).href);

async function main() {
    const pluginFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-plugin-host-check-'));
    try {
        const pluginPath = path.join(pluginFolder, 'extension.js');
        fs.writeFileSync(pluginPath, 'exports.activate = () => "activated";\n');
        await load('core/shared/reflect-metadata/index.js');
        const { PluginHostRPC } = await load('plugin-ext/lib/hosted/node/plugin-host-rpc.js');
        const host = new PluginHostRPC().createPluginHost();
        const plugin = await host.loadPlugin({ pluginPath, pluginFolder, rawModel: {} });
        if (plugin?.activate?.() !== 'activated') {
            throw new Error('the plugin host returned no usable plugin');
        }
        console.log('PASS: the plugin host loads plugins');
    } finally {
        fs.rmSync(pluginFolder, { recursive: true, force: true });
    }
}

main().then(() => process.exit(0), error => {
    console.error('FAIL: the plugin host cannot load plugins:', error);
    process.exit(1);
});
