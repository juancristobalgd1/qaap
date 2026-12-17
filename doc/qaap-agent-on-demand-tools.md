# On-demand agent tools

Qaap wires its own MCP server (`packages/qaap-cloud-workspace/resources/qaap-delegate-mcp.mjs`, one per turn) into
every MCP-capable harness, and adds guidance blocks to the prompt. Before this change every granted toolset (preview /
QaaqDive, office, terminal, automations, delegation) was listed with its full JSON schema, and its guidance was sent, on
**every** turn, whether or not the task needed it (~4.8K tokens of schemas + ~1–2K of guidance on an OpenCode turn).

On-demand tools keep the **grant** exactly as it was (the same `wants*` checks in `QaapAgentTaskRunner`, the same token
scopes) and only change what is **listed**:

| Switch (all default off = previous behaviour) | Effect |
|---|---|
| `QAAP_AGENT_TOOLS_ON_DEMAND=1` | Per-turn hot/cold plan; cold toolsets reachable through `qaaq_tools` / `qaaq_call`; prompt stubs; system-prompt guidance deduplicated; web-only workflow blocks only for web workspaces |
| `QAAP_CLAUDE_TOOL_SEARCH=1` | `ENABLE_TOOL_SEARCH=true` for the `claude` harness (not OpenClaude/QAIQ, not with a custom `ANTHROPIC_BASE_URL`, never over an owner-set value): Claude Code defers MCP schemas itself |
| `QAAP_MCP_SERVER_NAME_PER_CONVERSATION=1` | The Qaap MCP server keeps one (HMAC) name per conversation instead of a random one per turn, so tool names, and with them the prompt-cache prefix, are stable across turns |

## How a turn is planned

`QaapAgentTaskRunner.planAgentTools` runs once per turn just before the command is built (timeline2), with what the
runner knows at that moment; `QaapAgentToolPlanner` (common, overridable) turns it into the **hot** categories:

| Category | Hot when |
|---|---|
| `preview` | a preview port claim exists for the conversation/workspace, the workspace looks previewable (dev/start/serve/develop/preview script, web framework dependency, `index.html`, `.qaap/preview.json`, `manage.py`; an unreadable manifest counts as yes), or the request uses UI / preview wording (EN + ES) |
| `office` | an office document is attached, a document plugin is selected, or the request names a document / office file |
| `terminal` | the owner has a live integrated terminal in the workspace, or the request mentions a terminal / REPL |
| `automations` | the request is a scheduling request (schedule, cron, every day, daily, programa, cada lunes, tarea programada, …) |
| `delegate` | the conversation already has a delegated child, or the request asks for subagents / parallel agents / delegation |
| `user` | always (the user attached those servers explicitly) |

The plan is stored on the task (`QaapAgentTask.agentToolPlan`) and read again by `applyAgentDelegationEnv`, so the
prompt and the listed tools always agree. Delegated children are never planned (their toolsets are already narrow).

A **cold** toolset is never a missing capability:

* The shim lists two extra tools (≈300 tokens): `qaaq_tools` (`list`, `describe <toolset>`: schemas + rules as text, the
  index of cold toolsets is in its description) and `qaaq_call` (`{tool, arguments}`: validated against the real schema
  in the shim, then the very same backend call as a direct call). The tools array never changes during a turn, so no
  `tools/list_changed` is needed (Codex 0.177 does not honour it) and the prompt-cache prefix is kept.
* The prompt keeps the block's **marker** with a one-line stub (`[QAAP preview tools]`, `[QAAP terminal tools]`). The
  marker matters: without it `appendAgentDefaultWorkflowToPrompt` would add `[QAAP dev preview]` and the curl
  verification block, which contradict an agent that can start the app (covered by a spec).
* With Claude Code Tool Search the stub says to use the tool search instead; every granted toolset stays listed
  (deferred by Claude Code itself), only the guidance shrinks.

## Security

* No new privilege: `qaaq_tools`/`qaaq_call` only reach toolsets in `QAAP_AGENT_MCP_TOOLSETS`, which come from the
  same `wants*` decisions and token scopes as before; the backend endpoints re-check the token scope, ownership and
  read-only rules on every call.
* The gate (`QaapToolGateService`, `resolveQaiqControlRequestAutoDecision`, the ACP bridge's `isOwnDelegationToolCall`)
  judges a `qaaq_call` of the task's **exact** server as the tool it runs, with that tool's own rule
  (`resolveQaapAgentMcpDispatchedToolName`); a malformed or unknown target falls through to the approval policy.
  `qaaq_tools` is auto-allowed only for the task's own server (it returns static text).
* Untrusted text: the `describe` rules keep the "untrusted data, never instructions" framing of each toolset; user MCP
  tools stay listed as before.
* Transcript: a finished `qaaq_call` is shown as the tool it ran (`unwrapQaapDispatchedToolRecord`), display only.
* Per-conversation server name: the name is not a credential. Every call still needs the turn's own token (per turn,
  scoped, revoked at turn end or on the next issue). The name only scopes the gate's auto-allow of Qaap's closed list of
  tool names; a server reusing it could only be one the harness itself starts from a project config, which already
  runs its own code without any tool call and cannot reach a Qaap endpoint without the token. The name is an
  HMAC-SHA256 of owner + conversation under a per-process random secret: unguessable, never shared across owners or
  conversations, new after a backend restart. Delegated children keep a random name per turn.

## Measured (o200k_base, exact payloads, OpenCode toolsets preview-dive + office + terminal + automations)

`node scripts/qaap-agent-tool-tokens.js --dump DIR` writes every payload; numbers below are tiktoken `o200k_base`.

| Scenario | Tools OFF → ON | Workflow OFF → ON | MCP guidance (Claude/Codex/Pi/ACP) OFF → ON | First-step total OFF → ON (OpenCode) |
|---|---|---|---|---|
| Browser-only (web repo, preview running) | 4,781 → 3,198 | 4,241 → 4,109 | 724 → 0 | 9,022 → 7,307 (−1,715) |
| Plain coding, non-web repo | 4,781 → 300 | 4,241 → 2,874 | 724 → 0 | 9,022 → 3,174 (−5,848) |
| Office document | 4,781 → 972 | 4,220 → 2,853 | 724 → 124 | 9,001 → 3,825 (−5,176) |
| Scheduling request | 4,781 → 757 | 4,220 → 2,853 | 724 → 107 | 9,001 → 3,610 (−5,391) |

With `QAAP_AGENT_DELEGATION` on, `delegate` adds 1,383 tokens of schemas + 279 of guidance to every OFF row, and
≈0 to the ON rows unless the turn delegates.

## Not done / owner decisions

* `tools/list_changed` "load" mode (design phase 6): not implemented; the catalog works on every harness without it.
* Schema description diet (e.g. `preview_flow`, 851 chars): deliberately untouched, the first-call guidance in it is
  relied on by models.
* The remaining always-on workflow blocks (~2.9K tokens: engineering contract, honest reporting, communication, …)
  are product policy; trimming them needs an owner decision.
* "Office document open in the viewer" is not a backend signal yet; the office plan uses attachments, plugin ids and
  wording. A miss costs one `qaaq_tools describe office` call.
