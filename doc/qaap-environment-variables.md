# Environment variables (Settings → Environment variables)

User-defined variables that Qaap adds to the environment of the processes it starts for that user: agent CLI turns,
integrated terminals and the preview dev server. Work Hub → Settings → **Environment variables**, on desktop and web.

## Scope

A selector at the top: **Applies to: All projects | \<project\>**. A project is its canonical repository identity,
`github:owner/repo` (lower case), the same identity the sessions sidebar uses (`qaapProjectCloneIdentities`), so a
repository is one entry whatever its clone path (desktop clone, per-user or legacy prod clone, task worktree).
Project variables override *All projects* variables of the same name. A folder that is not a clone of a repository only
gets the *All projects* variables.

Limits: 100 variables per scope, value up to 32 KB, names `^[A-Za-z_][A-Za-z0-9_]*$` (max 128 characters).

Refused names (with an inline error): `PATH`, `HOME`, `NODE_OPTIONS` and the other process basics, `LD_*`, `DYLD_*`,
`QAAP_*`, `THEIA_*`, `ELECTRON_*`, `GIT_*`, `SSH_*`, `GH_*`, `GITHUB_TOKEN`, every operator/provider credential the
runner strips from agent environments (`SHARED_PROVIDER_ONLY_ENV`, `AGENT_ENV_PREFS`, the OpenAI compat names), every
backend-only secret (`isQaapBackendOnlyEnvKey`). Case-insensitive. Source: `checkQaapEnvVarName` (shared, what the
browser checks) and `checkQaapEnvVarNameOnBackend` (authoritative).

## Where the processes get them

| Process | Hook | Owner | Project |
|---|---|---|---|
| Agent CLI turn | `spawnProcessExtracted` (`qaap-agent-task-runner-timeline2.ts`), right after `applyQaapHarnessUserEnv` | `task.ownerLogin` | `task.cwd` (a git linked worktree resolves to its source clone through its `.git` file) |
| Integrated terminal | `IShellTerminalServer.create` patch in `qaap-cloud-workspace-backend-module.ts` | websocket login (`QaapWebsocketAuthRegistry`) | terminal `cwd` |
| Preview dev server | `QaapPreviewSupervisor.start`, in the base env given to `buildQaapPreviewProcessEnv` | `identity.ownerLogin` | preview `cwd` |

All three go through `QaapEnvVarInjection`. The owner is always the one the spawner already authenticated, never a value
from a request body, so one user's variables cannot reach another user's process.

Precedence ("runner wins"): a value the spawner already set to something of its own (different from the backend's own
environment) is kept; later runner steps (Tool Gate, Codex overlay, configuration folder) write after the user variables.
The harness variables of Settings → Harness are applied first and also win. For terminals, what the terminal was
explicitly opened with wins. The preview supervisor pins `PORT`, `QAAP_PREVIEW_PORT`, `NODE_ENV`, `NODE_OPTIONS` and
`BROWSER` after the user variables. A failure to read the store never stops a spawn: the process starts without them.

Task sandbox (`qaap-task-sandbox.ts`): the exec deny-list (host-describing variables and backend-only secrets) still
applies to what reaches a sandboxed process. User variables are not on it and pass by name; the reserved names above are
refused when saved, so a user variable cannot shadow a variable the sandbox or the runner owns.

## Storage

The API never returns a value: names, scope, `updatedAt` and `hasValue` only.

- **Desktop app (local)**: the value lives in the OS credential store through `QaapHarnessEnvSecretStore` (Theia
  `KeyStoreService`, service `qaap-harness-environment`, account `envvars:<owner>:<scope>/<NAME>`), with its 0600 file
  fallback `~/.qaap/secrets/harness-environment.json` when the credential store cannot be loaded. SQLite holds only the
  index.
- **Hosted, tenant and SSH-server backends**: the value is sealed with `QaapSecretCipher` (`@theia/qaap-persistence`,
  AES-256-GCM, keys from `QAAP_SECRETS_KEYS`) in the `sealed` column. The AAD is `env:<login>:<scope>:<name>`, so a row
  copied to another user, scope or name no longer opens. Without `QAAP_SECRETS_KEYS` those runtimes refuse to store
  anything (`503`, `env-vars-encryption-unavailable`) instead of writing plain text. A plain local web run (neither
  hosted nor tenant nor remote) without keys stores them like the other Qaap secrets do (pass-through).
- **Index**: `~/.qaap/env-vars.sqlite` (override `QAAP_ENV_VARS_DB_PATH`), table `user_env_vars(owner, scope, name,
  sealed, updated_at)`. A separate file, like the user MCP registry, so no shared migration raises `user_version`.

## API (`/qaap/api/env-vars`)

| Route | Body | Answer |
|---|---|---|
| `GET ?scope=` | | `{ scope, variables: [{ name, scope, hasValue, updatedAt }], limit }` |
| `PUT` | `{ scope, name, value?, renameFrom? }` | the summary. `value` is required for a new variable; an edit without it keeps the stored one (also on rename) |
| `DELETE ?scope=&name=` | | `{ removed: true }` / `404` |
| `POST /import` | `{ scope, content, apply? }` | `{ applied, entries: [{ name, status, line }], skippedLines }`. Without `apply` it is a dry run (`new`, `overwrite`, `invalid`, `reserved`, `too-large`, `over-limit`) |

Guard: session authentication (a personal API token is refused with 403), the owner is the session's login; on the
desktop app also the Electron token and a loopback `Host` (same bar as `QaapLocalHandoffEndpoint`); mutations refuse
`Sec-Fetch-Site` other than `same-origin`/`none` and must be `application/json` (415). Errors carry a localized `error`
and a stable `code` (`env-vars-*`).

`.env` parsing (`parseQaapDotEnv`): `KEY=VALUE`, `export KEY=VALUE`, `#` comments (whole line, and after whitespace for an
unquoted value), blank lines, single quotes (literal) and double quotes (`\n \r \t \" \\`), both possibly multi-line; no
variable expansion; a repeated name keeps the last value.

## Code

- `qaap-shared-core`: `common/qaap-environment-variables-protocol.ts` (DTOs, name check, scope helpers, `.env` parser),
  `common/qaap-environment-variables-client.ts`.
- `qaap-cloud-workspace/src/node/env-vars/`: `qaap-env-var-store.ts`, `qaap-env-var-names.ts`,
  `qaap-env-var-injection.ts`, `qaap-env-var-endpoint.ts`.
- `qaap-work-hub`: `mobile-work-hub-env-vars-section.ts`, `style/qaap-env-vars.css`, wired in
  `mobile-work-hub-preferences-sheet.ts` (`environment-variables`, group Agents, next to MCP).
