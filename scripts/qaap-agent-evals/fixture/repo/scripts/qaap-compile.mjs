#!/usr/bin/env node
/** Compiles the workspace with a single incremental `tsc -b`. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.exit(spawnSync('npx', ['tsc', '-b'], { cwd: ROOT, stdio: 'inherit' }).status ?? 1);
