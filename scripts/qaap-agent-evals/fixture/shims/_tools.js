'use strict';
const { out, err } = require('./_common.js');
const ws = require('./_workspace.js');

module.exports = function runTool(args, context) {
    const [tool, ...rest] = args;
    const here = () => ws.packageOf(ws.checkoutOf(context.cwd), `${context.cwd}/x`);
    switch (tool) {
        case 'tsc': return ws.tsc(rest, context);
        case 'mocha': return ws.mocha(rest, context);
        case 'nyc': {
            const at = rest.indexOf('mocha');
            return at < 0 ? 0 : ws.mocha(rest.slice(at + 1), context);
        }
        case 'lerna': return ws.lerna(rest, context);
        case 'eslint': return 0;
        case 'theiaext': {
            const root = ws.checkoutOf(context.cwd);
            const name = here();
            if (name && rest[0] === 'compile') {
                return ws.compile(root, [name], { base: context.cwd }) ? 1 : 0;
            }
            if (name && rest[0] === 'test') {
                return ws.packageTest(root, name, rest.slice(1), context);
            }
            if (name && rest[0] === 'lint') {
                return 0;
            }
        }
    }
    err('npm error could not determine executable to run');
    return 1;
};
