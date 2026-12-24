# MCP integration note

Status: gate note (FOUND-03). No MCP code exists in this phase.
Blocks: MCP **transport code only**. The shared contract types (`src/contract/`, `src/core/`) proceed without this note, per D-18. The tool schema is not transport-specific.

## Official sources read

Read date: 2026-10-21 (ISO 8601).

| Source | URL |
| --- | --- |
| Specification index (the `latest` alias rendered revision 2026-07-28) | https://modelcontextprotocol.io/specification/2026-07-28 |
| Transports overview (revision 2026-07-28) | https://modelcontextprotocol.io/specification/2026-07-28/basic/transports |
| stdio transport (revision 2026-07-28) | https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio |
| Backward-compatibility section, linked from the stdio page | https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning#backward-compatibility-with-initialization-based-versions (linked, not fetched directly) |
| Documentation index | https://modelcontextprotocol.io/llms.txt |

Not read directly in this phase: the Streamable HTTP binding page (`/basic/transports/streamable-http`). Its details are not stated below beyond the overview's one-line description.

## Questions and answers

### Q1. Spec version

Sourced answer: **revision 2026-07-28** is the revision the official `latest` specification page renders (https://modelcontextprotocol.io/specification/2026-07-28, read 2026-10-21). Earlier revisions use an `initialize` handshake and allow servers to initiate requests (transports page, "Backward Compatibility").

Legacy revision 2024-11-05 (HTTP+SSE): the revision name appears only in the upstream Omp documentation (`mcp-protocol-transports.md`, read 2026-10-21). It was not verified against the MCP specification pages in this phase.

### Q2. Transport

Sourced answer. The 2026-07-28 transports overview defines two standard bindings (https://modelcontextprotocol.io/specification/2026-07-28/basic/transports):

1. **stdio**: the client launches the server as a subprocess. Newline-delimited JSON-RPC over stdin/stdout. Messages MUST NOT contain embedded newlines. The server MUST NOT write non-MCP content to stdout. Stderr is for logs. Shutdown is by closing stdin, then signals per the stdio page (https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio).
2. **Streamable HTTP**: each message is an HTTP POST to a single MCP endpoint; replies arrive as a JSON object or a request-scoped SSE stream. Named in the overview; detail not read in this phase.

Custom transports are permitted. Custom transports over a byte stream SHOULD reuse the stdio framing (transports overview and stdio page).

Revision 2026-07-28 is stateless per request: protocol version and client capabilities travel in each request's `_meta.io.modelcontextprotocol/*` fields. Clients that support both modern and `initialize`-based revisions SHOULD probe with `server/discover` first and fall back to `initialize` only when the server returns an error other than a recognised modern error, or does not answer in time (stdio page, "Backward Compatibility").

### Q3. Security statements that bind any MCP host or client

Sourced answer (specification index, "Security and Trust & Safety", read 2026-10-21):

- Hosts MUST obtain explicit user consent before invoking any tool.
- Tool descriptions and annotations are untrusted unless obtained from a trusted server.
- How Realm sets annotations, and why that grants no trust, is Q9.
- Hosts MUST NOT transmit resource data elsewhere without user consent.

### Q4. Host-side transport support observed in Omp (informational)

Upstream Omp documentation (`mcp-protocol-transports.md`) states that its MCP client implements `StdioTransport`, `HttpTransport` (Streamable HTTP), and `LegacySseTransport` (revision 2024-11-05), selected by config `type` (`stdio` default, `http`, `sse`). This is the Omp host's behaviour, not the MCP specification. Omp reads configs from root `mcp.json` and `.mcp.json`, and from plugin manifests (upstream `mcp-config.md`).

### Q5. Which transport Realm uses

Decided in Phase 5 (P5-D9). Realm serves MCP over stdio with revision 2026-07-28 semantics: stateless per-request handling where protocol version and client capabilities travel in each request; answers the `server/discover` probe for modern clients; answers the `initialize` handshake for `initialize`-based clients (the probe-then-fallback rule is cited in Q1-Q2, "Backward Compatibility"). Stdio framing follows Q2 by reference: newline-delimited JSON-RPC, no embedded newlines, nothing but MCP messages on stdout, stderr for logs, shutdown by closing stdin.

Only one spec-verified revision string was used when Q5 was decided: `2026-07-28`. The upstream-only string named in Q1 remains upstream-only and unverified. Q6 (2026-10-29) supersedes the single-revision part: the same server also answers the legacy revisions 2025-11-25 and 2025-06-18 through `initialize`, because a legacy client fails against a modern-only server.

### Q6. Protocol eras and result shapes

Read date: 2026-10-29. Sources:

| Source | URL |
| --- | --- |
| Versioning and compatibility, revision 2026-07-28 (terminology, version negotiation, the client and server era matrix, "Dual-era") | https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning |
| Tools, revision 2026-07-28 (the `tools/call` result and structured content) | https://modelcontextprotocol.io/specification/2026-07-28/server/tools |
| Schema reference, revision 2026-07-28 (`Result`, `DiscoverResult`, `ListToolsResult`, `CallToolResult`, `UnsupportedProtocolVersionError`) | https://modelcontextprotocol.io/specification/2026-07-28/schema |
| Lifecycle, revision 2025-11-25 (the `initialize` handshake and "Version Negotiation") | https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle |

Finding that prompted this answer. Q5 decided that Realm answers both `server/discover` and `initialize`, but release 0.2.0 answered `initialize` with `protocolVersion: "2026-07-28"` and returned bare tool outcomes, so it matched neither era. Checked on 2026-10-29 with the real hosts on this machine, each in an isolated home, against the released 0.2.0 build attached to the realm account's stack:

- Claude Code 2.1.308, `claude mcp list`: failed to connect, "Server's protocol version is not supported: 2026-07-28". A client that does not support the version in the server's answer disconnects (lifecycle page, "Version Negotiation"), so 0.2.0 was unusable from Claude Code.
- Grok Build 1.0.46, `grok mcp doctor`: handshake accepted and 6 tools discovered. It accepted the modern revision string, but the tool results had no `content` for the model to read.

Sourced answers:

- A legacy client (`initialize`-based, 2025-11-25 and earlier) fails against a modern-only server and works against a dual-era one. A dual-era server selects its behaviour from how the client opens: a request carrying modern per-request `_meta` is served statelessly under the modern revision, and an `initialize` request selects the legacy revision for the stdio process (versioning page, matrix and "Dual-era").
- Modern results: `Result.resultType` is required, and "Servers implementing this protocol version MUST include this field" (schema). `DiscoverResult` requires `resultType`, `supportedVersions`, `capabilities`, `ttlMs` and `cacheScope`, and carries the server identity in `_meta["io.modelcontextprotocol/serverInfo"]`. `ListToolsResult` requires `resultType`, `ttlMs` and `cacheScope`. `CallToolResult` requires `resultType` and `content`, and has optional `structuredContent` and `isError`; "a tool that returns structured content SHOULD also return the serialized JSON in a TextContent block" (tools page). Tool failures are reported inside the result with `isError: true`, not as protocol errors (schema, `CallToolResult.isError`).
- A modern request naming a version the server does not serve gets `UnsupportedProtocolVersionError`, code -32022, with `data.supported` and `data.requested` (versioning page).
- Legacy handshake: "If the server supports the requested protocol version, it MUST respond with the same version. Otherwise, the server MUST respond with another protocol version it supports. This SHOULD be the latest version supported by the server." The `initialize` result carries `protocolVersion`, `capabilities` and `serverInfo` (lifecycle page).
- The modern schema defines no `ping`. The legacy revisions do.

Realm's behaviour (`src/mcp/protocol.ts` holds the constants and every result shape, `src/mcp/server.ts` the routing):

| Method | Modern (`_meta` names 2026-07-28) | Legacy (after `initialize`) |
| --- | --- | --- |
| `server/discover` | `resultType`, `supportedVersions` (2026-07-28, 2025-11-25, 2025-06-18), `capabilities`, `_meta` server identity, `ttlMs`, `cacheScope` | the same (a modern method) |
| `initialize` | not part of the revision | `protocolVersion` (the requested one when it is 2025-11-25 or 2025-06-18, otherwise 2025-11-25), `capabilities`, `serverInfo` |
| `tools/list` | `resultType`, `tools`, `ttlMs`, `cacheScope` | `tools` |
| `tools/call` | `resultType`, `content` (one text block holding the outcome as JSON), `structuredContent` (the dispatcher outcome), `isError` | the same without `resultType` |
| `ping` | method not found | `{}` |
| a version in `_meta` that is not served | error -32022 with `data.supported` and `data.requested` | not applicable |

A request that carries neither a handshake nor `_meta` is served in the server's own (modern) revision, so a bare client still gets an answer. `isError` is true for a refused outcome and for a thrown `RealmError`, so the model sees the failure; the outcome itself is the frozen tool contract, and the ACP surface still returns it as is. The one change to it is additive: the refused variant carries an optional `causeCode` (a catalogue code), present only when the refusing error carried a cause, so every outcome without a cause is byte-for-byte unchanged. In process the cause appears in `structuredContent.causeCode` next to `code` and `retryable`. Behind `realm mcp` the dispatcher is the daemon client, and the daemon answers a refusal as an error reply that the client throws as a `RealmError`; that tool error result carries the same cause as `structuredContent.causeCode` (and omits the key when there is none). The shapes of the two paths still differ; the cause code is the same (`test/surfaces/daemon-equivalence.test.ts`). `serverInfo.version` and the ACP `agentInfo.version` read the package manifest (`src/core/package-version.ts`); 0.2.0 advertised 0.0.0. The tool descriptors state what the frozen tool schema enforces (no unknown keys, the same required keys, types and bounds), and `test/mcp/descriptors.test.ts` pins the two together.

Caller correlation id (Phase 64). A `tools/call` request may carry a caller join key in `params._meta.correlationId`. A valid id (the `observe/ids` shape, 1 to 64 `[A-Za-z0-9_-]` characters) becomes the call's correlation id on both audit lines, including a denial recorded after admission; an absent or malformed one mints a fresh id, and the call is never refused for it. The key travels beside the ToolCall map, never inside it, so the frozen tool schema never sees it, and no placeholder `upId`, host or key label is invented for a call without one. The ACP surface accepts no such key (threat-model X12: ACP framing is unchanged).

No descriptor has a combinator, an enum or a conditional at its root. The Anthropic Messages API rejects such a tool with a 400 (`tools.N.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level`), and one rejected tool fails the whole request, so a host that loads the server would fail every model turn (reported against Claude Code in https://github.com/anthropics/claude-code/issues/65896 and against other Anthropic clients in https://github.com/home-assistant/core/issues/160565; read 2026-10-29). The 0.2.0 `exec` descriptor had a root `oneOf` for "exactly one of argv, or shell with script". It is now prose in the descriptor, and the dispatcher keeps enforcing it through the frozen schema's `if`/`then`/`else`. A connection check cannot show this defect, because it never sends a schema to a model; the descriptor test guards it instead.

Checks. `test/mcp/server.test.ts` covers each era's shapes, the negotiation, the unsupported-version error and `ping`. `npm run check:mcp` drives one session in both eras against the built server (it accepts a fail-closed attach refusal when no daemon can start, so a runner without Podman checks only that refusal). Scenario 6 of the production live suite handshakes as a legacy client and then sends a modern request to the same process. After the change, on 2026-10-29 with a build of this change attached to the realm account's stack: Claude Code `claude mcp list` reports Connected, and Grok Build `grok mcp doctor` reports the handshake accepted (protocol 2025-11-25) and 6 tools discovered. Muse Code and Omp have no connectivity command, and the Hermes Agent install on this machine is not usable, so they were not checked. No model-driven tool call through any host was run, because it needs a model.

### Q7. Boot sequence under `realm mcp`

Since Phase 33 `realm mcp [--workspace <absolute path>] [--host <id>] [--reattach]` serves at once and boots behind the not-active gate. It still runs the six numbered steps: resolve (flags, the host's manifest and bounds, a boot id), ensure (probe the control socket, spawn the detached daemon at most once, poll to the `up` bound), up (the idempotent `up` for the workspace), readback (one `status` read, checked against the workspace's root and session id), settle, expose. The order changed: the MCP server is created right after step 1 (resolve), and steps 2 to 5 (ensure, up, readback, settle) run in the background behind it. This is the serve-early order of owner decision D-v5-2 (2026-11-18); it addresses GAP-31-04, which stays narrowed until a live cold run has proved it (`docs/integration/host-plugin-gaps.md`). The protocol claims in Q1 to Q6 do not change.

A reply to `initialize` is therefore no longer a readiness signal. The handshake, `server/discover` and `tools/list` are answered at once, with the same content as when the session is ready: the answers are static (the six tools, their schemas and annotations, the cache hints). The server advertises no `listChanged`, and nothing is sent to the host when the session becomes ready.

The not-active window. Until the boot driver has adopted a client whose readback confirmed this root and session id, every `tools/call` (all six tools, `status` and `retry` included) returns an error tool result whose structured content is the refused outcome with the tool name, the code `REALM_NOT_ACTIVE` and `retryable` true. The call is refused locally: it makes no daemon request, writes no audit line, counts in no daemon metric and is never queued. The `retry` tool called in the window starts no second attempt. The daemon-side view in the same window is the existing status vocabulary: label `realm disconnected` with reason `no workspace` until the session is created, `connecting` while it is created, then `realm active` (`realm status` shows it).

What ends the window. The window ends when the client is adopted: the presence marker (labelled sessions) and the attached boot report are written at that moment, and the next `tools/call` on the same connection is forwarded. There is no reconnect and no restart. A scripted client waits by polling `status` until the result is not the refused `REALM_NOT_ACTIVE` outcome, or by waiting for the marker. A script that pipes all its frames and closes stdin at once has its tool calls refused and must wait before it sends them.

A host that leaves before the window ends (stdin end or a signal) closes its client and exits 0. No `down` is sent: the daemon completes the `up` it was asked for, so the session becomes active without the host (`test/daemon/up-disconnect.test.ts`).

Flags. `--workspace`, `--host` and `--reattach` may come in any order, each at most once; any other shape is the usage error (exit 2) and nothing is started. `--host` names an `mcp-config` host by its canonical id (`claude`, `codex`, `kimi`, ...: not an alias, not `omp`), so the session's marker, log line and report name the host. A session with no `--host` runs the same boot and is reported as `unlabelled`. `--reattach` turns on bounded boot retry and link re-attach (off by default); there is no environment variable.

Failure after the handshake and exit codes. The host is already connected when the background boot settles, so a failed boot is no longer a failed connect: the server keeps serving, every call is refused with the failure's catalogue code, the failure text is written to stderr once when the boot settles, and the process exits 1 at stdin end only if no client was ever adopted. By outcome:

| Outcome | What the host sees | stderr, once | Exit at stdin end |
| --- | --- | --- | --- |
| ready | calls forwarded | nothing at the default level | 0 |
| `up` refused, the readback confirms this root and session | calls forwarded; the daemon answers each with its refusal | the attach-failure text, when the boot settles | 0 |
| failed, the daemon answered but the readback did not confirm this workspace | every call refused locally with the code, never forwarded | the attach-failure text | 0 |
| failed, no daemon answered, re-attach off or a terminal code | every call refused locally with the failure's catalogue code (for example `DAEMON_START_TIMEOUT` or `STARTUP_BUDGET_EXCEEDED`); the Realm `retry` tool performs exactly one more attach | the code text with the daemon-log hint | 1 if still no client |
| failed, no daemon answered, `--reattach` on and the code retryable (`DAEMON_START_TIMEOUT`, `REALM_NOT_ACTIVE`, `TOOL_TIMEOUT`, `STARTUP_BUDGET_EXCEEDED`) | every call refused with the last code until a re-attach links; the Realm `retry` tool re-attaches once | nothing | 0 |

The three rows that served before keep their stderr text and exit code; only the moment the text is written moves, to when the boot settles. Only the fourth row is new: a boot that failed with no daemon answering and re-attach off or a terminal code no longer exits 1 before any frame. The connection now succeeds and the calls are refused with the real code. The exit code is computed from the outcome at stdin end, so a `retry` that later links gives exit 0. Failures before the server exists are unchanged: the usage error (exit 2), and a workspace that does not resolve or a driver that cannot be built (exit 1 before any frame, nothing on stdout). Stdin ending exits 0; a failed input stream exits 1 with `MCP_INPUT_FAILED`.

Teardown and logging. Stdin EOF, `SIGTERM`, `SIGINT` and `SIGHUP` close the client, remove the marker and exit (`128 + signal` for a signal); a second signal exits at once. The marker and the reports exist only after adoption, so a session that ends in the window leaves no marker and sends a `closed` report. Nothing in the boot sends `down`: the sandbox lasts until `realm down`. Stdout carries protocol frames only. At the default level the session writes nothing to stderr on success; `REALM_LOG_LEVEL=debug` shows one `host.boot.<phase>` JSON line per step, all sharing the boot id as `correlationId`, and a failed boot still prints its catalogue code. The full contract and what is proven against what are in `docs/integration/host-plugin-contract.md`, "Boot integration".

Evidence. The contract above is proven by `test/cli/stdio-cold-attach.test.ts` (the window, the refusal and the transition on one connection), `test/daemon/cold-attach-e2e.test.ts` (a real daemon), `test/daemon/up-disconnect.test.ts` (a host that leaves mid-boot) and `test/cli/stdio-settle.test.ts` (the outcome table). It was shown live on 2026-11-18 on the production stack, with no warm-up: `test/integration/cold-attach-live.test.ts` started `realm mcp --host claude` on a new project and saw the handshake answered at 500 ms while `realm status` was not active, 5 calls refused `REALM_NOT_ACTIVE` with `retryable` true, and the same process serving a call at 8982 ms; the claude 2.1.322, opencode 1.19.5 and codex-cli 0.154.0 health-check tiers then connected cold within 2438 ms, 2155 ms and 896 ms and saw the six tools, and left before the realm was ready, by design (see the [Wave 1 boot matrix](wave1-boot-matrix.md)). No real host made a tool call through the window, so a host's own retry of a refused call is not shown.

### Q8. Registering Realm in a host

`realm host install <host>` is the supported way to register `realm mcp --host <host>` in the user-level MCP configuration of `claude`, `opencode`, `codex`, `kimi` and `kimi-code` (Phase 24) and of `cursor`, `copilot`, `qwen`, `augment`, `pi`, `cline`, `antigravity`, `kilo`, `codebuddy` and `hermes` (Phase 25) and of `muse-code`, `prime-agent` and `grok-build` (Phase 40); `windsurf`, `trae` and `zcode` are owner-approved deferrals and refuse as `recipe-pending`. It edits only the host's own user-level file, with an ownership receipt, and `realm host uninstall <host>` removes exactly what it wrote. The manual route stays valid (`claude mcp add --scope user realm -- realm mcp --host claude`, `codex mcp add realm -- realm mcp --host codex`, `qwen mcp add realm -s user realm mcp --host qwen`, `copilot mcp add realm -- realm mcp --host copilot`, `pi mcp add realm -- realm mcp --host pi`, or the JSON entry for OpenCode, Kimi, Cursor, Kilo and Antigravity); an identical manual entry makes the installer a no-op, and a different `realm` entry is refused. Each host has a snippet with the file, the entry, the override variable, the host's validator command, the shadowing warning for project-level configuration and the evidence tier reached: [Claude Code](../hosts/snippets/claude-code.md), [OpenCode](../hosts/snippets/opencode.md), [Codex](../hosts/snippets/codex.md), [Kimi CLI and Kimi Code](../hosts/snippets/kimi.md), [Cursor](../hosts/snippets/cursor.md), [Copilot](../hosts/snippets/copilot.md), [Qwen Code](../hosts/snippets/qwen.md), [Augment](../hosts/snippets/augment.md), [Pi](../hosts/snippets/pi.md), [Cline](../hosts/snippets/cline.md), [Antigravity](../hosts/snippets/antigravity.md), [Kilo](../hosts/snippets/kilo.md), [CodeBuddy](../hosts/snippets/codebuddy.md), [Hermes Agent](../hosts/snippets/hermes-agent.md) and the [deferred hosts](../hosts/snippets/deferred-hosts.md). The per-host live rehearsal is gated and has no recorded result yet. The protocol claims in Q1 to Q6 do not change.

### Q9. Tool annotations

Since Phase 29 every tool `realm mcp` lists carries a `title` and an `annotations` object with the four hints, in both protocol eras. The hints are for a host that chooses to use them. Realm never reads them and they are never a security control.

Read date: 2026-11-17.

| Source | URL |
| --- | --- |
| Schema reference, revision 2026-07-28 | https://modelcontextprotocol.io/specification/2026-07-28/schema |
| Schema reference, revision 2025-11-25 | https://modelcontextprotocol.io/specification/2025-11-25/schema |
| Schema reference, revision 2025-06-18 | https://modelcontextprotocol.io/specification/2025-06-18/schema |
| Tools page, revision 2026-07-28 | https://modelcontextprotocol.io/specification/2026-07-28/server/tools |
| Tools page, revision 2025-11-25 | https://modelcontextprotocol.io/specification/2025-11-25/server/tools |
| Tools page, revision 2025-06-18 | https://modelcontextprotocol.io/specification/2025-06-18/server/tools |
| MCP blog, "Tool Annotations as Risk Vocabulary: What Hints Can and Can't Do", 2026-03-16 (the maintainers' blog, not normative) | https://blog.modelcontextprotocol.io/posts/2026-03-16-tool-annotations/ |

Sourced answers.

- Shape. A `Tool` has `name`, optional `title`, optional `description`, `inputSchema`, optional `annotations` and optional `_meta`. `ToolAnnotations` has five optional fields: `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`. The `ToolAnnotations` interface and the four hint descriptions are word for word the same in 2026-07-28, 2025-11-25 and 2025-06-18, the three revisions Realm serves, so one object shape serves both eras. The only per-revision differences in `Tool` are fields Realm does not emit (`icons` and `execution` in 2025-11-25, `icons` in 2026-07-28). Annotations first appeared in 2025-03-26, a revision Realm does not serve.
- Hint meanings and defaults. `readOnlyHint`: "If true, the tool does not modify its environment. Default: false". `destructiveHint`: "If true, the tool may perform destructive updates to its environment. If false, the tool performs only additive updates. (This property is meaningful only when readOnlyHint == false) Default: true". `idempotentHint`: "If true, calling the tool repeatedly with the same arguments will have no additional effect on its environment. (This property is meaningful only when readOnlyHint == false) Default: false". `openWorldHint`: "If true, this tool may interact with an 'open world' of external entities. If false, the tool's domain of interaction is closed. For example, the world of a web search tool is open, whereas that of a memory tool is not. Default: true". The defaults are pessimistic, so Realm states all four explicitly for every tool, including the read-only ones.
- Display name. Revision 2026-07-28: "Display name precedence order is: title, annotations.title, then name." Realm sets `title` and `annotations.title` to the same fixed ASCII literal, so a client built on either field shows the same name.
- Trust. Schema reference: "all properties in ToolAnnotations are hints. They are not guaranteed to provide a faithful description of tool behavior (including descriptive properties like title). Clients should never make tool use decisions based on ToolAnnotations received from untrusted servers." Tools page, all three revisions: "For trust & safety and security, clients MUST consider tool annotations to be untrusted unless they come from trusted servers." and "there SHOULD always be a human in the loop with the ability to deny tool invocations".
- What clients typically do. The maintainers' blog describes typical client behaviour, not a requirement: a read-only tool from a trusted server may skip the confirmation dialog, a destructive tool may get a warning and an idempotent tool may be retried safely. Servers should set read-only on read-only tools, destructive false on additive operations and open-world false on closed-domain tools.

Realm's behaviour. Each tool lists these values, in this order:

<!-- mcp-tool-annotations:begin -->
| Tool | Title | readOnlyHint | destructiveHint | idempotentHint | openWorldHint | Basis |
| --- | --- | --- | --- | --- | --- | --- |
| `exec` | Run command | false | true | false | true | Runs an arbitrary workload with the workspace mounted read-write: it can delete or overwrite any workspace file, so destructive. Two identical runs can have different effects (appending, counters): not idempotent. Egress is closed by default but policy can open it, and the descriptor cannot see the policy: open world (D-29-05). |
| `run_code` | Run code | false | true | false | true | Runs a caller-supplied program in one of six languages (typescript, python, rust, elixir, php, csharp) with the workspace mounted read-write through the same exec path as `exec`, so it can delete or overwrite any workspace file: destructive. Two identical runs can differ (appending, counters): not idempotent. Egress is closed by default but policy can open it, as for `exec`: open world. The toolchains are baked into the image and run offline; Rust is compile-checked only because every writable mount is noexec. |
| `read` | Read file | true | false | true | false | Returns file content, changes nothing in the workspace. Reads a closed domain (the bound workspace). |
| `write` | Write file | false | true | true | false | Replaces the whole content of the target file (and creates it if absent); an existing file's old content is overwritten, so destructive. The same path and content again leaves the same file, so idempotent (with `ifMatchSha256` a repeat is refused rather than applied; still no additional effect). Closed domain: only the bound workspace, and the credential check and path lock refuse the rest. |
| `edit` | Edit file | false | true | false | false | Replaces the single occurrence of `find` in a workspace file through the write path, so the overwrite is destructive. A repeat finds nothing to replace, so not idempotent. Closed domain: only the bound workspace. |
| `list` | List directory | true | false | true | false | As `read`. |
| `status` | Realm status | true | false | true | false | Returns the controller snapshot, no effect. Closed domain. |
| `retry` | Retry session start | false | false | true | false | Not read-only: from `error` it starts the session's sandbox. Not destructive in the sense a user means: it acts only on Realm's own session container (including destroying one failed container it started) and never on workspace content (D-29-04). Idempotent: once the session is up a repeat returns the snapshot and does nothing; a failed attempt leaves state `error`. Closed domain: the local container runtime. |
| `checkpoint_create` | Create checkpoint | false | false | false | false | Copies the workspace into Realm state under the given id without changing the workspace, so not destructive. The id is reserved once: a repeat refuses rather than re-stating the same state, so not idempotent. Closed domain: Realm state for the bound session. |
| `checkpoint_restore` | Restore checkpoint | false | true | true | false | Replaces the whole workspace tree from the checkpoint, so destructive. Restoring the same checkpoint again leaves the same tree, so idempotent. Closed domain: the bound workspace and its checkpoints. |
| `checkpoint_list` | List checkpoints | true | false | true | false | Lists the bound session's checkpoints and changes nothing. As `read`. |
| `rollback` | Roll back writes | false | true | false | false | Restores or deletes workspace files by reverse-order replay towards a seq or past a correlation id, so destructive. A repeat re-plans against a new head, so not idempotent; the `dryRun` form only plans, but the broader value asks once for both. Closed domain: the bound workspace and its audit chain. |
| `heal` | Heal realm | false | true | true | false | Diagnoses the realm and applies the typed repair of each failing check, so it mutates Realm state (directory modes, private roots, daemon/session seams) and is destructive. A repeat on a healthy realm changes nothing, so idempotent; the `dryRun` form only plans, but the broader value asks once for both. Closed domain: Realm state for the bound session. |
| `skills_list` | List skills | true | false | true | false | Lists the host-local skills the daemon is configured to serve and changes nothing. As `read`. |
| `skills_read` | Read skill | true | false | true | false | Returns one named host-local skill's capped content and changes nothing. As `read`. |
| `lessons_search` | Search lessons | true | false | true | true | Searches lessons for a literal query and changes nothing. The local source searches host-local lessons; the `substrate` source performs authenticated network I/O, so open world. |
| `lessons_read` | Read lesson | true | false | true | false | Returns one named host-local lesson's capped content and changes nothing. As `read`. |
| `kb_search` | Search workspace knowledge | true | false | true | false | Searches the bound workspace's markdown files for a literal query and changes nothing. As `read`. |
| `git` | Git operation | false | true | false | true | Runs one git operation on the bound workspace, daemon-side. The op set spans read-only queries (status, diff, log, branch_list) and ops that rewrite the workspace's git state or reach the network (push), so the broader values: destructive and open world. A repeat can have a different effect (a second identical commit finds nothing to commit): not idempotent. |
<!-- mcp-tool-annotations:end -->

Both eras emit the same `title` and `annotations` objects: the legacy `tools/list` result has only `tools`, the modern one adds `resultType`, `ttlMs` and `cacheScope`, and nothing else differs. The table is static for the life of the process, so a description or an annotation cannot change after a host approved the server.

Rules.

- (a) Annotations are hints and never a security control. Realm never reads them. Enforcement is the schema validation, the shell gate, the policy mode, the mutation gate, the path locks and the sandbox, and a read-only-hinted tool still refuses a hostile argument (`test/mcp/server.test.ts`, "MCPA-01: a read-only hint relaxes nothing": a path outside the workspace is refused as `SCHEMA_INVALID` for `read` and `list`).
- (b) What environment means. The hints describe the workspace files, the sandbox and the running session. Realm's own audit chain and metric rows are excluded, because every call, including `read`, `list` and `status`, appends to the audit log; without that exclusion no tool could be read-only.
- (c) Why `exec` is open world. The default policy has no egress, so `exec` is offline in practice. The policy can open named host and port pairs, and the descriptor cannot see the policy, so the hint states what the policy may allow.
- (d) Why `retry` is not destructive and `write` is both destructive and idempotent. `retry` can destroy one container, Realm's own disposable runtime object for the session, which it recreates in the same call, and it never touches workspace content, the thing a destructive prompt protects. `write` overwrites the whole content of the target, so it is destructive, and writing the same content to the same path again leaves the same file, so it is idempotent. The descriptor cannot tell creating a file from overwriting one, so a host that prompts on destructive tools will prompt on every `write`.
- (e) The mistake direction. When a value depends on a case the descriptor cannot see, Realm states the broader one, which at worst causes an extra prompt and never skips a needed one.

Host dependence. What a host does with the hints (auto-approve, prompt, use in a plan mode, or ignore them) is the host's choice and is host-dependent. It was not observed for Claude Code, Grok Build, Omp or any other host in this phase. Annotations never replace the host's duty of consent or Realm's containment. A hostile sibling server steering calls to `exec` or `write` is not addressed by annotations, because a host decides per server.

Checks. `test/mcp/annotations.test.ts` (the pins against the frozen contract, the behaviour and 258 mutants), `test/mcp/server.test.ts` (both eras on the wire and the hostile-argument test), `scripts/check/mcp-smoke.test.mjs` (255 seeded faults of the gate), `test/docs/tool-annotations-doc.test.ts` (this table equals the pins) and `npm run check:mcp`, which checks the title and annotations of the built server in both eras and, when no daemon can start, accepts only the fail-closed attach refusal; in that case the annotation checks are proven by the script tests alone. The research record's observation "no tool annotations" (`docs/integration/anda-replacement-research.md`) is closed by Phase 29.

### Q10. Capability tokens

With capability tokens on, a process of the same user that can read the token or the key file is not stopped. For the same reason a model with a native shell in its host is such a process (the Bash tool of Claude Code is one), so for that model the token changes nothing. The token is a signed label that is verified on every call, not an authentication of the host: the daemon cannot tell the real host from a process that says it is that host, so a same-user process can attach as any host and read the key file to mint any token. The default is `enforce`, and `off` is the documented opt-out (decision D34-1 in `docs/integration/runtime-decision.md`).

**What the token gives.** Three things, each with its scope.

- Per-host least privilege. A host whose profile is read-only has `write`, `exec` and `retry` refused before the dispatcher runs, for every caller that reaches the daemon with that host's token. Without the token every host has the same six capabilities and policy cannot tell hosts apart.
- Verified attribution. Every call made with a token records the verified `host` and the key id (`kid`) on its audit lines, and the audit chain covers both fields. Two hosts on one workspace share one session and one audit file; the token is what tells a read from one and a write from the other.
- Resistance to a caller that can only speak through the host's MCP tools, such as a prompt-injected model with no shell. The token lives only in the memory of the `realm mcp` process that attached; it is in no recipe, host config, environment variable, argument vector or file, so such a caller cannot read it and cannot obtain the profile of a host it is not.

It gives no defence against a same-user reader of the token, the process environment, process memory or `keys.json`; no identity of the model or the prompt (a token names a host install); no protection of the sandbox (the workload never receives the token, the key or the socket, and containment stays with the sandbox and the dispatcher); and nothing for an in-process host.

**Delivery decision.** The daemon mints the token when the host process attaches (the `capability-attach` control request), and the host process keeps it in memory only. Two other channels were rejected. D1, writing the token into the host recipe as an environment member at install time, cannot be per session (the session id derives from a workspace path and a host config names none), puts a standing secret in a file the host's own tools and any same-user process can read, and would add an `env` member to the manifest, change every recipe writer and receipt, and need a host config format that takes an environment block (not checked per host). D2, a 0600 token file under the state directory read at start, leaves a standing secret at rest that a same-user process reads (measured in the spike, E3 and E4). The recipes stay unchanged: the 18 default manifests and the 15 install recipes carry no token, and `test/host/recipes-bare.test.ts` fails if one ever does. An existing host works the day the daemon enforces, with no install step.

**The policy key.** `capabilityTokens` in the policy file has five members and the default is `enforce`: the daemon creates the keyring when it starts and turns the feature on for every host and every session of the daemon (the policy is one document per daemon, so there is no per-workspace opt-in). A policy file with no `capabilityTokens` key, a missing policy file and an object with only some members all enforce. `off` is the opt-out and the 0.4.x behaviour: no token is minted or checked, no audit line changes, and a caller that reaches the control socket is admitted without a token; `realm doctor` warns while it is set. `ttlSeconds` is the life of one token; the client renews a token 120 seconds before it expires.

| Member | Values | Default |
| --- | --- | --- |
| `mode` | `off`, `enforce` | `enforce` |
| `format` | `rcap1`, `rcap2` | `rcap1` |
| `auth` | `label`, `siws` | `label` |
| `ttlSeconds` | `60` to `86400` | `3600` |
| `profiles` | an object from host id to a list of capabilities | `{}` |
| `profiles` keys | `omp`, `claude`, `opencode`, `kilo`, `codex`, `copilot`, `antigravity`, `cursor`, `windsurf`, `augment`, `trae`, `qwen`, `hermes`, `codebuddy`, `cline`, `kimi`, `kimi-code`, `zcode`, `pi`, `muse-code`, `muse-ssh`, `prime-agent`, `grok-build` | none |
| `profiles` values | `daemon.attach`, `fs.read`, `fs.write`, `fs.destructive`, `fs.list`, `exec.argv`, `exec.shell`, `knowledge.read`, `realm.heal` | none |

**Format and attach auth.** `format` chooses the token wire format: `rcap1`, the HMAC token this section has described, or `rcap2`, an Ed25519 UCAN-class token whose principals are `did:key`s and which supports attenuation-only delegation chains; a token of the other format is refused at the gate. `auth` chooses how an attach proves its host label: `label`, the naming this section describes, or `siws`, a Sign-In With Solana challenge that the host signs with the Ed25519 key pinned for it on first use (a changed key is refused). Under `siws` the minted token's audience is the host's `did:key` and the verified `did` is recorded on the audit lines beside `host` and `kid`, so attribution names a key, not only a claimed label; the Solana address itself is never written to a log or an audit line. The same-user limit above stands unchanged: a same-user process that can read the host's key file can still attach as that host.

**Token AND policy.** A call is admitted only if the token verifies for this session and grants the capability the call needs, and then the unchanged dispatcher runs its own gates. The token can only narrow what the policy grants: a token that carries `exec.shell` under `shellEnabled: false` still gets `SHELL_NOT_ALLOWED` for a shell-form `exec`, and a token without `fs.write` is refused `write` under a policy that allows it. Every token refusal is `POLICY_DENIED`; the class of the refusal goes to the daemon log only. The one cause code on the wire is `CAPABILITY_SESSION_STALE`, for a token that verifies but is no longer a current session token; the client then attaches again and resends the call once.

| Tool call | Capability needed |
| --- | --- |
| `read` | `fs.read` |
| `list` | `fs.list` |
| `write` | `fs.write` |
| `edit` | `fs.write` |
| `exec`, argv form | `exec.argv` |
| `exec`, shell form (`shell` is `true`) | `exec.shell` |
| `run_code` | `exec.argv` |
| `retry` | `daemon.attach` |
| `status` | none (a valid token for the session is enough) |
| `checkpoint_create` | `fs.destructive` |
| `checkpoint_restore` | `fs.destructive` |
| `checkpoint_list` | `fs.list` |
| `rollback` | `fs.destructive` |
| `heal` | `realm.heal` |
| `skills_list` | `knowledge.read` |
| `skills_read` | `knowledge.read` |
| `lessons_search` | `knowledge.read` |
| `lessons_read` | `knowledge.read` |
| `kb_search` | `fs.read` |
| `git`, read ops (`status`, `diff`, `log`) | `fs.read` |
| `git`, `branch_list` | `fs.list` |
| `git`, local write ops (`branch_create`, `checkout`, `add`, `commit`) | `fs.write` |
| `git`, network ops (`fetch`, `pull`, `push`) | `fs.destructive` |

**Profiles.** A host with no entry in `profiles` gets all nine capabilities. A host whose entry is the empty list gets a token that can only call `status`. A capability listed for a host that the policy cannot grant stays in the token, and the policy gates still apply after it. `retry` maps to `daemon.attach` because it can re-create the sandbox, so no read-only profile holds it. `checkpoint_create`, `checkpoint_restore` and `rollback` map to `fs.destructive` because each can replace or delete workspace content wholesale, so a read-only profile cannot accidentally carry them. The host-local knowledge tools (`skills_list`, `skills_read`, `lessons_search`, `lessons_read`) map to `knowledge.read` because they read outside the bound workspace (skill dirs under `HOME` or `REALM_SKILL_DIRS`, the knowledge/lessons directory under the state directory, and for substrate an authenticated network search), so `fs.read`/`fs.list` alone does not grant them; `kb_search` stays `fs.read` as a bound-workspace search. `heal` maps to `realm.heal` because it provisions and chmods host private roots and can ensure the daemon and attach the workspace, so `fs.destructive` alone does not grant it. `git` maps by op, like `exec` maps by form: its read ops take `fs.read` and `branch_list` takes `fs.list`, its local write ops take `fs.write`, and its network ops take `fs.destructive` because they mutate the workspace's git state and reach outside it, so a profile without `fs.destructive` cannot push.

**Unlabelled hosts.** In `enforce`, a stdio host started without the host flag has no host to attach as, and every call it makes is refused with `POLICY_DENIED`. The operator adds the host flag (`realm mcp --host ID`, or `realm acp --host ID`). With `off` nothing changes. A stale client that sends no token to a daemon in `enforce` is refused, not admitted (the refusal reason of `POLICY_DENIED` names capability tokens and `realm doctor`, and the doctor item says what to do); a client that meets an older daemon that does not know `capability-attach` sends no token, which is right for a daemon that enforces nothing. The next paragraph is the migration path for the new default.

**Migrating to the enforced default.** What changed in 0.5: the default of `capabilityTokens.mode` is `enforce`. A policy file with no `capabilityTokens` key, a policy file whose `capabilityTokens` object has no `mode`, and a missing policy file all enforce, and the daemon creates its keyring when it starts.

- Who is affected: a client that does not attach, that is, a `realm mcp` or `realm acp` from before capability tokens, a custom process that speaks the control socket and sends a tool request without a token, and a launcher with no host flag. Each is refused `POLICY_DENIED`, with no dispatcher admission and no effect on the workspace.
- Who is not affected: every client launched by the 22 default manifests and the 19 install recipes (they launch `realm mcp --host ID`), Omp (it attaches as `omp`), and the CLI commands that call status, up, down, metrics or the doctor (`realm status`, `realm up`, `realm down`, `realm metrics`, `realm doctor`, `realm checkpoint`), which are not token-gated. No CLI command issues a tool call: the only senders of a tool request are `realm mcp`, `realm acp` and Omp's attach.
- The opt-out is the policy value `capabilityTokens.mode` set to `off`, for example the one-line object `{ "capabilityTokens": { "mode": "off" } }` in the policy file. It costs the 0.4.x posture: no token is minted or checked, a caller that reaches the control socket is admitted without one, and `realm doctor` warns while it is set. Use it when a client cannot be labelled or upgraded yet, and remove it when every client is.
- The steps, in order:
  1. Upgrade `realm`.
  2. Add the host flag to every hand-written launcher (`realm mcp --host ID`; `realm host list` names the ids). Launchers written by `realm host install` already carry it.
  3. Run `realm doctor` and read the `capability-tokens` item: it passes with a valid keyring and says what to do for a client that is refused with no other cause.
  4. Stop the daemon so that it loads the new default. A running daemon keeps the policy it loaded at start, so the default takes effect when the daemon next starts. Stopping it (a TERM signal to the daemon process, the method `docs/integration/omp-lifecycle-runbook.md` documents, or `realm down` for each project) removes the sandbox container within about thirty seconds and leaves workspace files unchanged; save work first. The next attach starts a new daemon and a new sandbox.
  5. Reconnect the hosts, so that each `realm mcp` process attaches to the new daemon.
- The stale-daemon note: a new client against a still-running daemon from the old release works, because the old daemon does not know the attach request and the client reads that as `off`. An old client against the new daemon is refused.
- Where the explanation appears: the reason text of `POLICY_DENIED`, one stderr line from `realm mcp` and `realm acp` on the first `POLICY_DENIED` of a process (one text for a session with no host id, one for a labelled session; it carries no token, key, path or policy value), the detail of the doctor item, and the `capability.refused` line of the daemon log. The limit: a stale binary prints only its own old text, because the wire carries no reason.
- Muse Code, Prime Agent and Grok Build now have host ids (`muse-code`, `prime-agent`, `grok-build`) and their shipped launchers carry the label, so the default admits them (GAP-34-01 is closed in `docs/integration/host-plugin-gaps.md`). A launcher that is still bare is refused as before. The migration table below gives, for each way an existing install was made, what changes and the one command to run. The residual is GAP-40-01: a Grok Build session that loads the shared plugin bundle, or the entry the `claude` recipe wrote into the shared Claude file, is attributed `claude`. The label is a self-declared attribution, not an identity.

| Existing install | What changes | What to do |
| --- | --- | --- |
| Muse Code, with the Phase 36 snippet merged by hand (`mcp_servers.realm`, no host flag) | The session is refused under the default. The snippet and the recipe now use the spelling `mcpServers`, which is the one `muse mcp add` writes. | Remove the old `mcp_servers` realm entry from the Muse user `settings.json`, then run `realm host install muse-code`, or merge the new snippet by hand. Never keep both spellings: Muse reports the fault `ambiguous_user_key` for every `muse mcp` command while both are present, and the installer refuses with `foreign-content` while `mcp_servers` exists. |
| Muse Code, with the entry added by `muse mcp add realm -- realm mcp` (no host flag) | The session is refused under the default. | Run `muse mcp remove realm`, then `realm host install muse-code`; or edit the entry's arguments to `mcp`, `--host`, `muse-code`. |
| Muse Code, with the policy opt-out (`capabilityTokens.mode` set to `off`) or a borrowed label such as `--host claude` | Nothing breaks. | Optional: switch to `--host muse-code` so that the audit names the host, then remove the opt-out. |
| Prime Agent, with `prime-agent mcp add realm -- realm mcp` (no host flag) | The session is refused under the default. | Run `prime-agent mcp remove realm`, then `realm host install prime-agent`; or run `prime-agent mcp add realm -- realm mcp --host prime-agent`. |
| Grok Build, reading the Claude plugin bundle or the entry the `claude` recipe wrote | The session keeps working and is attributed `claude`. | To be attributed `grok-build`, run `realm host install grok-build`: its entry in the Grok user `config.toml` shadows the Claude one of the same name. |
| A `profiles` entry for `claude` that was meant for Grok Build | Nothing changes. | Add `profiles` entries for `muse-code`, `prime-agent` or `grok-build` when the profile should differ; the schema accepts them. |

`realm host uninstall` removes only what the install wrote: the table or the key it owns, and a settings file that holds nothing but the seed it created. An entry written by the host's own command, or by hand, is not touched.

**Release note text.** enforce capability tokens by default; set capabilityTokens.mode to off to opt out

**Audit.** Admission and result lines of a tokened call carry `host` and `kid`. An attach writes one line (`capability.attach`, outcome `ok`, with `host` and `kid`, and no phase, so the reconciler ignores it); this is the detection trail for a process that attaches as a host it is not. A refused call in `enforce` writes one line with outcome `POLICY_DENIED`, carrying `host` and `kid` only when the token verified as far as its signature, so a recorded host is always authentic. Each kind of line has its own bound per session and host, a burst of 60 and a refill of one per second; a line over the bound is not written and a log line counts the drops, the refusal itself is never bounded, and an attach over its bound is refused (fail closed). Lines of a call made without a token (mode `off`) are unchanged.

**Rotation and revocation.** `realm host token rotate` adds a new active key. The previous key keeps verifying until no token it signed can be alive (86400 plus 60 seconds after it was retired) and is then pruned, so a planned rotation disturbs no connected host, and a running daemon notices the changed key file on its next request. `realm host token rotate --revoke-previous` removes every non-active key at once: tokens they signed fail immediately, and the affected hosts' calls are refused until each `realm mcp` process re-attaches (a host reconnect or restart; the client does not guess a revocation, because it cannot tell an expired token from a real denial without a new error code). This is the emergency path. `realm host token status` prints the mode, the active key id, the retired key ids with their ages in seconds and the key file mode, never a key or a token; `realm doctor` has a `capability-tokens` item for the same state. The key lives in `keys.json` under `STATE_DIR/capability` (directory mode 0700, file mode 0600, owned by the current user, no symlink); it is outside every default sandbox mount, and the doctor item fails if the configured sandbox state root contains it. A same-user reader of that file mints any token.

**Omp.** Omp loads Realm in its own process and attaches with the host id `omp`, so it keeps working when enforcement is on and its calls are attributed. The token protects nothing there beyond the profile: the one process holds everything.

**Owner override.** The Phase 30 spike ran its frozen decision rule. Criterion M1 was not demonstrated: a same-user process reads a token at rest and from the process environment (experiments E3 and E4), and no experiment found an attacker that is admitted without a token and refused with one, other than attackers the 0600 control socket already stops (E5). The rule's outcome is DROP and it stands as measured. On 2026-11-17 the owner overrode that outcome and directed a build, for the value that does not depend on M1: per-host least privilege and audit attribution. The override is recorded as D32-1 in `docs/integration/runtime-decision.md` and in section 9 of `docs/integration/capability-token-spike.md`. On 2026-11-18 the owner decided, as D34-1 in the same file, that the default of `capabilityTokens.mode` is `enforce`; that closes the open question of D32-1 and changes no claim above.

**Evidence limits.** Observed in this phase: the refusal matrix over a real socket (every token defect is `POLICY_DENIED`, with no dispatcher admission and no effect on the workspace) and the no-leak scan (the token and the key text appear in no log, audit file, metrics snapshot, doctor or CLI output, environment variable, argument vector or file). Measured in the spike and not re-measured here: token sizes (194, 209 and 264 bytes), mint and verify cost (about 21 and 24 microseconds), and the same-user reads E3 and E4. Measured on 2026-11-18 (Linux 6.8, Yama `ptrace_scope` 1, Node 24.18.0; verdict settled; see the [capability token evidence](capability-token-evidence.md) page): a non-root process of the same uid that was not a descendant of the holder was denied at the open of `/proc/PID/mem` (EACCES) and read nothing, while a descendant control and a root control opened the memory and found the token. The result holds for that kernel and that setting only. It does not protect the key file at rest, which the same uid can read, or the attach step, which is unauthenticated, so a same-user reader can mint a token whatever the memory result is. [Observed] Live enforce proof, recorded on 2026-11-18 on the production stack with claude 2.1.322 and the effective default (no policy edit), with its tier named: a script drove the registered command `realm mcp --host claude` cold (active after 8088 ms), an unlabelled session was refused `POLICY_DENIED` with no tool work, and the audit file held one attach line and host `claude` with the active key id on every call line, its chain verifying and an edit of the host or of the key id detected; separately claude itself issued a tool call against a scripted loopback provider with no credential and no real model, so no model decided to use Realm, and its audit lines carried the same host and key id. No token and no key text appeared in any of 71 sinks. The attach step is unauthenticated, so the lines attribute a call to the host label the client named. See the [capability token evidence](capability-token-evidence.md) page. [Observed] Observed when the default flipped (tests against a real daemon over a real socket, on a policy file with no `capabilityTokens` key): each of the 18 `mcp-config` hosts, an ACP host and Omp's attach complete a tool call with their id and a key id on the audit lines; the commands that call status, metrics or the doctor work without a token; an unlabelled `realm mcp` and the tokenless frame of a client from before capability tokens are refused `POLICY_DENIED` with no admission and no effect on the workspace; an explicit `off` admits both, creates no keyring and writes no capability line; a daemon with no policy file enforces (its keyring exists before any attach). A daemon with no policy file names no workspace root, so it admits no project, and a working session is shown only against a policy file with roots. Two real client binaries from before capability tokens were observed on the live stack on 2026-11-18 (production stack, one account, one machine, main commit 04ca807): clients built from clean checkouts of the tags v0.4.3 and v0.4.9 (the newest tag before `capability-attach`, which first shipped in v0.4.10), run as `realm mcp --host claude`, against a new daemon on a policy with no `capabilityTokens` key (the doctor item passed with the enforced default, the keyring file was mode 600 in a directory of mode 700, and `capability.keyring_ready` was logged once). Each stale client's status call was refused with outcome `refused`, code `POLICY_DENIED` and `retryable` false; its stderr was empty, because the wire carries no reason and a stale binary has only its own old catalogue sentence; the daemon logged one `capability.refused` line of class `format` per call and wrote no admission line, only a refusal line. The new build labelled `claude` was admitted (state `active`, one `capability.attach` line with host `claude`); the new build with no host flag was refused `POLICY_DENIED` on both calls and wrote the one-time stderr line exactly once. With `capabilityTokens.mode` set to `off` and the daemon restarted, both stale clients were admitted, no capability line was written and the attach created no keyring. The passing run was the sixth: five earlier runs were invalid or partly invalid because of mistakes in the window script, not in the product, and one run showed a daemon teardown that failed (`daemon.stopped` with code `REALM_STOPPING`, one failed teardown) after about 30 seconds, so the restarted daemon reaped the sandbox; that is not capability behaviour and did not recur. The observation is a status call only, on two stale builds: no model turn ran, and other stale builds and hosts were not run. [Observed]

**Git credential broker (opt-in, off by default).** With the policy key `gitCredentials` enabled, a process in the session's sandbox can obtain a credential for an allowlisted host and repository for as long as the session is active, without a capability token: the request comes from inside the sandbox over the relay's pipes, and the daemon decides on the policy key, the session state, the host and repository allowlists and a rate window (`docs/policy-reference.md`, `gitCredentials`). So with the broker on, a model with a shell in the sandbox holds a token it can send to any host `egressAllow` permits, and the token stays valid on GitHub for its own lifetime, which the broker's `ttlSeconds` does not shorten. The credential is released through a single-use, repository-bound ticket that expires in seconds (`docs/policy-reference.md`, `brokers`, "What a grant is"), which stops replay of a grant but not a sandbox process issuing and redeeming its own: the credential is still handed to the sandbox, and there is no host-side proxy. No MCP, ACP or Omp tool returns a credential and no control-socket method does, so the token boundary above is neither widened nor narrowed; a same-user process that can run `openshell sandbox exec` can run the helper in the sandbox, and one that can read the host's credential store needs no broker. This is a stated widening of the "no host secrets in the sandbox" default, taken per policy file; keep the host credential scoped to the listed repositories.

**Daemon-side git tool (P-SPE-26, ruling B).** The `git` tool runs git host-side in the daemon against the bound workspace — the file tools' authority — so branch, add, commit and push work in root-owned checkouts where the sandbox uid can write nothing. Its op set is fixed (status, diff, log, branch_list, branch_create, checkout, add, commit, fetch, pull, push); argv is constructed daemon-side from structured params, with no shell form and no flag passthrough, so merge, rebase, reset and force-push are unrepresentable. Network ops act on `origin`'s current branch only and require the `gitCredentials` policy enabled with that host and repository allowlisted: the lists' meaning widens from "the broker may answer" to "git may talk to this host/repo". Credentials come only from the host's own credential-helper chain or the host account's SSH keys, under the broker's stripped child environment; no credential enters the sandbox, a tool call, or an audit line (the audit summary carries op, branch, and for network ops host/repo only).

### Q11. Stdin trust boundary

Decided 2026-11-18 (owner decision, OQ-36-01, Phase 36; accepted as proposed). Sources: the Phase 07 security review, item 5.8 (the stdin-writer residual), and the Phase 07 re-verification, row 10 (`.planning/milestones/v1.0-phases/07-policy-reference-and-security-review/07-VERIFICATION.md`).

The stdin of `realm mcp` and `realm acp` is trusted exactly as far as the process that launches the server. Whatever can write to that pipe is the client: Realm adds no authentication on the pipe. Where the capability token is checked, it limits what a labelled stdio host may call, but it is not a defence against another process of the same user that can write to the pipe, read the process environment or read the key file. This is the same-user limit already stated for capability tokens. Mitigation is outside the pipe: the launching host and the file modes of the control socket and state directories.

## Blocked module

MCP transport code (Phase 5). Nothing else is blocked by this note.

## Not in this note

- No transport code, no server, no client, no `mcp.json`.
- No URL guessed. The Streamable HTTP page is marked as not read.
