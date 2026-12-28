/** Transpiles TypeScript sources on load and points `@theia/<pkg>/lib/*` imports at `src/*`. */
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ts = require(require.resolve('typescript', { paths: [ROOT] }));

const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    const match = /^@theia\/([^/]+)\/lib\/(.+)$/.exec(request);
    const source = match && path.join(ROOT, 'packages', match[1], 'src', `${match[2]}.ts`);
    return source && fs.existsSync(source) ? source : resolve.call(this, request, ...rest);
};

Module._extensions['.ts'] = (module, filename) => {
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }
    });
    module._compile(output.outputText, filename);
};
