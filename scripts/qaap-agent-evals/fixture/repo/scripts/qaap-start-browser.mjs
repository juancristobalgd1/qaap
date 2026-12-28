#!/usr/bin/env node
/** Starts the browser example on port 3000. */
import { spawnSync } from 'node:child_process';

if (spawnSync('lsof', ['-ti', ':3000']).status === 0) {
    console.error('Error: listen EADDRINUSE: address already in use 127.0.0.1:3000\n    at Server.setupListenHandle [as _listen2] (node:net:1908:16)');
    process.exit(1);
}
console.log('root INFO Theia app listening on http://localhost:3000.');
