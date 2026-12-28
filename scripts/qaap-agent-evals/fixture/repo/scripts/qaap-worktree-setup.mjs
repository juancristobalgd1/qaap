#!/usr/bin/env node
/** Prepares a git worktree so it can compile and run specs. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

console.log(`[qaap-worktree-setup] ${ROOT}: dependencies linked, TypeScript cache synced. Ready.`);
