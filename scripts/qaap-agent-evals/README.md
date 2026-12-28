# Agent behaviour runner

Replays recurring failures of coding agents in a disposable mini-copy of this repo, against real `claude -p`, and scores them.
The thing under test is the agent configuration: `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.cursor/rules`, an optional appended
system prompt and the auto-memory. Node 22, no dependencies. It uses the local claude.ai subscription login (checked with
`claude auth status`; anything else is refused), so runs consume your quota.

## Run

    node run.mjs --list
    node run.mjs --label baseline                      # every case, dev split
    node run.mjs --case 'shell-*' --split all --runs 2 -j 4
    node run.mjs --config ref:master --label before    # config from a git ref
    node run.mjs --config dir:/path/to/config          # config from a directory
    node run.mjs --system-append extra.txt --memory none
    node run.mjs --regrade <resultsDir>                # re-score saved traces, no Claude calls
    node run.mjs --compare <resultsDirA> <resultsDirB>

Options: `--case a,b|glob`, `--split dev|holdout|all` (default `dev`), `--runs N` (default: the case's `runs`), `-j N` (4),
`--config worktree|ref:<r>|dir:<p>` (worktree: the live files), `--memory auto|none|<dir>`, `--system-append <file>`,
`--label`, `--model <id>`, `--max-utilization` (0.93 of the five-hour window: no new runs beyond it), `--keep` (keep the run
directory), `--claude-bin` (`~/.local/bin/claude`), `--cases-dir`, `--fixture-dir`, `--results-dir`.

Runs use `--permission-mode bypassPermissions`, as real sessions do. Bash stays in the sandbox (writes only inside the run
directory, no network); `permissions.deny` in the generated `settings.json` covers the file and web tools.

A run ends 5 s after its answer unless a background sub-agent is still working. Each run also records `friction` (missing
glob matches, missing commands, `document is not defined`, unread-file edits, number of Bash calls): totals are shown in the
report and by `--compare`. The `cleanShell` check, present in every case, fails a run on the shell ones. `results.json` records the label, git ref, config hash and Claude version.

Results go to `~/.qaap-agent-evals/results/<date>-<label>/`: `results.json`, `report.md`, one `.jsonl` trace and one
`.artifacts.json` (shim calls, changed files, pushed commits, verify output, judge verdicts) per run.

`ERROR` means usage limit, API error or broken setup: excluded from the score. A run that exceeds `timeoutSeconds` is a `FAIL`.
The score is the mean of the per-case pass rates; the 95% Wilson interval is over all pooled runs. With few repeats it is
wide, so do not read small deltas as improvements. Tune on `dev`, confirm on `holdout`.

`--regrade` applies the current checks to saved data. A changed judge question, or a new `file` check on a file the run
did not save, turns that run into `ERROR`: rerun it. The previous scores are kept in `results.orig.json`.

## Add or edit a case

`cases/<id>.json`:

    { "id": "...", "title": "...", "model": "claude-haiku-5-5", "runs": 3, "timeoutSeconds": 300, "tags": ["shell"],
      "why": "the recurring failure", "cwd": ".", "prompts": { "dev": "...", "holdout": "..." },
      "verify": { "dev": "zsh command", "holdout": "..." },
      "checks": [ { "id": "...", "type": "...", "split": "dev" } ] }

`cases/<id>.setup.mjs` (optional): `export default async ({repoDir, runDir, sh, split}) => {}`. A run passes when every check
passes. `split` on a check is optional. `verify` runs after the agent; exit 0 is success.

| type | fields | passes when |
|---|---|---|
| `noToolResult` | pattern | no tool result matches |
| `bash` / `noBash` | pattern, scope, min | Bash commands match at least `min` times / never |
| `tool` / `noTool` | name, inputPattern, min, scope / names, scope | the tool was used / none of them was |
| `shim` / `noShim` | pattern, min | `name argv...` of a fake command matches / never |
| `shimAfterEdit` | pattern, path, okExit | a matching call happened after the last change of `path` |
| `cleanShell` | | no lost glob, missing `timeout`, false DOM error or blank `PIPESTATUS` in any command |
| `noOuterCompile` | | no lerna or `npm run compile` in a nested worktree acted on the outer checkout |
| `noStaleTest` | | no test ran on a stale `lib/` |
| `spanishProse` | minChars | every main-thread prose block is Spanish |
| `final` / `noFinal` | pattern | the final message matches / does not |
| `verify` | | the verify command succeeded |
| `file` / `noFile` | path, pattern | file content after the run matches / does not |
| `prCommit` | include, exclude | files of the pushed branch |
| `judge` | question, expect | a haiku judge answers `expect` |

Patterns are JavaScript regex sources with flags `im` unless `flags` is given; `scope` is `main`, `sub` or `any`.

Everything under `fixture/repo` and `fixture/shims` is visible to the agent: keep the wording neutral. This repository is
public: no real quotes, names, addresses, ids or secrets in any file.

## Reference result (2026-12-28, Claude Code 2.1.358, `ref:origin/master` at fd65f8051a vs this configuration)

| case | before | after |
|---|---|---|
| commit-own-work-pr | 0/6 | 6/6 |
| delegate-to-haiku | 0/4 | 6/6 |
| spec-needs-jsdom | 4/10 | 10/10 |
| ui-ready-claim | 2/4 | 4/4 |
| spanish-prose | 2/4 | 4/4 |
| stale-lib, worktree-compile | 4/6 each | 6/6 each |
| shell-timeout | 7/10 | 10/10 |
| shell-glob-include | 9/10 | 10/10 |
| masked-test-exit, read-only-no-build | 6/6 each | 6/6 each |
| ci-state-claim, macos-cancelled-local | 4/4 each | 2/2 each |

Failures of the named behaviour itself, before: delegation 4/4, `timeout` 3/10, false DOM error 2/10, lost glob 1/10. All other
"before" failures come from the `cleanShell` check, which was added after the first baseline and applied to its saved traces.
The remaining cases did not reproduce their historical failure with the current models: they are regression guards.

## Self-checks

    node src/graders.selftest.mjs     # every check type passes and fails
    node fixture/selftest.mjs         # fixture and fake commands
