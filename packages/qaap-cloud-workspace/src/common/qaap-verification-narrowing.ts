// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isRerunnableVerificationScript } from './qaap-verification-scope';

/** A package of an npm-workspaces repository. */
export interface QaapVerificationWorkspace {
    /** Repo-relative folder, forward slashes, no trailing slash. */
    readonly directory: string;
    readonly name: string;
    readonly scripts: Readonly<Record<string, string>>;
    readonly dependencies: readonly string[];
}

export interface QaapVerificationNarrowingInput {
    readonly rootScripts: Readonly<Record<string, string>>;
    readonly workspaces: readonly QaapVerificationWorkspace[];
    /** Repo-relative files the task changed. */
    readonly changedPaths: readonly string[];
    /** The task's pre-turn commit. */
    readonly baselineHead?: string;
    readonly fileExists: (relativePath: string) => boolean;
}

/** How to run one script over the part of the repository the task can have broken. */
export interface QaapNarrowedVerificationScript {
    /** Appended to `npm run <script>`; safe to hand to a shell. */
    readonly suffix: string;
    /** The packages it covers; `undefined` when it covers the tests related to the changed files. */
    readonly packages?: readonly string[];
    /** Set once it ran instead of the whole script, so the result can say what was checked. */
    used?: boolean;
}

/** More packages than this are no longer "a part": the packages that depend on the changed ones are then left out. */
const MAX_AFFECTED_PACKAGES = 6;
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Quoted text and package globs aside, a command with any of these does more than its words say. */
const SHELL_SYNTAX = /[|;<>`$&\n]/;
const NESTED_SCRIPT = /^npm\s+(?:run|run-script)\s+(?:-s\s+|--silent\s+)?([\w:.-]+)$/;
const CHANGE_DIRECTORY = /^cd\s+(?:\.\/)?([\w@./-]+?)\/?$/;
const RUNNER = /^(?:cross-env\s+)?(?:[A-Z_][A-Z0-9_]*=\S+\s+)*(vitest|jest)(?=\s|$)([^&|;<>]*)$/;
/** Files whose importers a test runner can follow. A fixture, a style sheet or a configuration can break a test that never imports it. */
const TRACEABLE_SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const CONFIGURATION = /(?:^|\/)(?:\.[^/]+|[^/]*\.config\.[^/]+|(?:jest|vitest|test)[-.]?setup[^/]*|setup-?tests?\.[^/]+)$|(?:^|\/)__(?:mocks|fixtures)__\//i;

/** The options are not supported, or the packages cannot be selected: the narrowed run says nothing about the task. */
const NARROWED_RUN_UNUSABLE = /Unknown (?:cli )?(?:option|argument)|unrecognized option|No workspaces found|Missing script|not a git repository/i;

export function isUnusableNarrowedRun(output: string): boolean {
    return NARROWED_RUN_UNUSABLE.test(output);
}

/** The script behind `npm run <script> …`, without the options a narrowed run adds. */
export function verificationScriptName(command: string): string | undefined {
    return /^npm run ([\w:.-]+)/.exec(command)?.[1];
}

/** `command` runs `script` in the packages of the repository, and nothing else. */
function isFanOutOf(command: string, script: string): boolean {
    const words = command.replace(/["']/g, '').split(/\s+/);
    const [tool, verb] = words;
    if (tool === 'lerna') {
        return verb === 'run' && words.slice(2).filter((word, index, rest) => !word.startsWith('-') && rest[index - 1] !== '--scope' && rest[index - 1] !== '--ignore').join() === script;
    }
    if (tool === 'turbo') {
        return words.slice(verb === 'run' ? 2 : 1).filter(word => !word.startsWith('-')).join() === script;
    }
    if (tool === 'npm') {
        return (verb === 'run' || verb === 'run-script' || verb === script) && words.some(word => word === '--workspaces' || word === '-ws')
            && words.slice(1).filter(word => !word.startsWith('-') && word !== verb).concat(verb === script ? [script] : []).join() === script;
    }
    return false;
}

/**
 * Whether the root `script` is nothing but the same script of the packages, so running it in some of them is the same work, only
 * less. Every step must be: a fan-out, `cd <package> && npm run <script>`, or another root script made only of those. A step of
 * another kind (a bundle after the compilation) would be lost.
 */
function runsOnlyInPackages(command: string | undefined, script: string, input: QaapVerificationNarrowingInput, seen: ReadonlySet<string>): boolean {
    const steps = command?.trim().split(/\s*&&\s*/) ?? [];
    for (let index = 0; index < steps.length; index++) {
        const step = steps[index];
        if (SHELL_SYNTAX.test(step)) {
            return false;
        }
        const directory = CHANGE_DIRECTORY.exec(step)?.[1];
        if (directory) {
            // Only as the whole command: the steps after it would run in that folder too.
            return index === 0 && steps.length === 2 && NESTED_SCRIPT.exec(steps[1])?.[1] === script
                && input.workspaces.some(workspace => workspace.directory === directory);
        }
        const nested = NESTED_SCRIPT.exec(step)?.[1];
        if (nested ? seen.has(nested) || !runsOnlyInPackages(input.rootScripts[nested], script, input, new Set([...seen, nested])) : !isFanOutOf(step, script)) {
            return false;
        }
    }
    return steps.length > 0;
}

/** The changed packages and, while they are few, every package that depends on them. `undefined` when a change is outside all packages. */
export function resolveAffectedWorkspaces(
    workspaces: readonly QaapVerificationWorkspace[],
    changedPaths: readonly string[],
): readonly QaapVerificationWorkspace[] | undefined {
    const changed = new Set<QaapVerificationWorkspace>();
    for (const changedPath of changedPaths) {
        // Nested packages: the deepest folder owns the file.
        const owner = workspaces.filter(workspace => changedPath.startsWith(`${workspace.directory}/`))
            .sort((a, b) => b.directory.length - a.directory.length)[0];
        if (!owner) {
            return undefined;
        }
        changed.add(owner);
    }
    if (changed.size === 0 || changed.size > MAX_AFFECTED_PACKAGES) {
        return undefined;
    }
    const affected = new Set(changed);
    for (let grew = true; grew;) {
        grew = false;
        for (const workspace of workspaces) {
            if (!affected.has(workspace) && [...affected].some(candidate => workspace.dependencies.includes(candidate.name))) {
                affected.add(workspace);
                grew = true;
            }
        }
    }
    return [...affected.size > MAX_AFFECTED_PACKAGES ? changed : affected];
}

/**
 * The scripts of `scripts` that can run over only what the task touched, for repositories where the whole run takes too long
 * to finish. Two cases, both conservative; everything else is left out and runs whole:
 * - a script that runs in every npm workspace runs in the affected packages;
 * - a plain `vitest` / `jest` script runs the tests that import the changed files, when all of them are source files.
 */
export function narrowVerificationScripts(
    scripts: readonly string[],
    input: QaapVerificationNarrowingInput,
): ReadonlyMap<string, QaapNarrowedVerificationScript> {
    const narrowed = new Map<string, QaapNarrowedVerificationScript>();
    if (input.changedPaths.length === 0) {
        return narrowed;
    }
    const affected = resolveAffectedWorkspaces(input.workspaces, input.changedPaths);
    const traceable = input.baselineHead !== undefined && COMMIT.test(input.baselineHead)
        && input.changedPaths.every(path => TRACEABLE_SOURCE.test(path) && !CONFIGURATION.test(path) && input.fileExists(path));
    for (const script of scripts) {
        if (affected && runsOnlyInPackages(input.rootScripts[script], script, input, new Set([script]))) {
            const packages = affected.filter(workspace => workspace.scripts[script] !== undefined && PACKAGE_NAME.test(workspace.name)).map(workspace => workspace.name);
            if (packages.length > 0) {
                narrowed.set(script, { suffix: packages.map(name => ` -w ${name}`).join(''), packages });
            }
            continue;
        }
        const runner = traceable && isRerunnableVerificationScript(script) ? RUNNER.exec(input.rootScripts[script]?.trim() ?? '') : undefined;
        if (runner && !/\s(?:related|--changed\w*|--watch\w*|--findRelatedTests|-o|--onlyChanged)\b/.test(runner[2])) {
            const base = input.baselineHead!.slice(0, 12);
            const since = runner[1] === 'vitest' ? `--changed ${base}` : `--changedSince=${base}`;
            narrowed.set(script, { suffix: ` -- ${since} --passWithNoTests` });
        }
    }
    return narrowed;
}
