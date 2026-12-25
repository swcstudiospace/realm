<!-- openwiki:v1 {"module":"src/mcp","sourcesHash":"ff374dd941783398485bb1e458cf139a94f4645a9069817a06549001f8dd198d","sourceSha":"21168a1ef876ead69cce7ae8c64d695986cf5461","sources":["src/mcp/present.ts","src/mcp/protocol.ts","src/mcp/roots.ts","src/mcp/server.ts"]} -->
# src/mcp

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements the MCP stdio surface that exposes Realm tools to MCP clients in modern and legacy protocol eras.

## Interface

- `src/mcp/server.ts` exports `createMcpServer(dispatcher, input, output, diagnostics, options)`, returning `McpServer` with `closed: Promise<​void>` and `close()`, plus `McpDispatcher` (only `call` from `ToolDispatcher`) and `MCP_TOOL_DESCRIPTORS`. Within the given source, no external caller of `createMcpServer` is shown.
- `src/mcp/server.ts` internally calls `discoverResult`, `initializeResult`, `toolListResult`, `toolCallResult`, `toolErrorResult`, `negotiateLegacyVersion`, and `unsupportedVersionError` from `src/mcp/protocol.ts`.
- `src/mcp/protocol.ts` exports `MCP_MODERN_VERSION` (`"2026-07-28"`), `MCP_SUPPORTED_VERSIONS`, `META_PROTOCOL_VERSION`, `META_SERVER_INFO`, `UNSUPPORTED_PROTOCOL_VERSION` (`-32022`), types `McpEra`, `McpToolAnnotations`, `McpToolDescriptor`, and the result builders above. `toolCallResult` calls `presentOutcome` from `src/mcp/present.ts`.
- `src/mcp/present.ts` exports `presentOutcome(outcome)` and type `PresentedOutcome`.
- `src/mcp/roots.ts` exports `workspaceFromRoots(cwd, uris)`, consumed via the `onWorkspaceRoots` option in `src/mcp/server.ts`.

## Contracts

- `presentOutcome` returns the outcome unchanged unless it is `done`/`read`/`found`; then `content` becomes a string with `encoding: "utf8"` if strict UTF-8 decoding succeeds, else `"base64"`. `sha256` and `truncated` are preserved.
- In `src/mcp/present.ts`, byte content must be a `Uint8Array` or `{type: "Buffer", data: number[]}` with every element an integer 0–255; any other shape throws a `SCHEMA_INVALID` realm error. UTF-8 decoding uses `fatal: true`, `ignoreBOM: true`, and `stream: truncated`; a `TypeError` yields base64, other errors propagate.
- `negotiateLegacyVersion` returns the requested string only if it is `"2025-11-25"` or `"2025-06-18"`, otherwise `"2025-11-25"`. Modern-era results get `resultType: "complete"`; legacy results do not.
- `toolCallResult` sets `isError` exactly when the presented outcome is `refused`, duplicating the JSON in a text `content` block and `structuredContent`. `toolErrorResult` always sets `isError: true` and includes `code`, `message`, `retryable`, and `causeCode` only when defined.
- In `src/mcp/server.ts`, requests must be records with `jsonrpc: "2.0"`, a string `method`, and an `id` that is string, number, or null when present. Malformed JSON gets error `-32700` with id `null`; invalid requests with a valid id get `-32600`; otherwise only a diagnostic is written.
- Era selection: a `_meta` protocol version must be a string (`-32602` otherwise); equal to `MCP_MODERN_VERSION` selects modern, any other string returns `unsupportedVersionError`. Without `_meta`, the handshake-selected legacy version applies, or modern if no handshake occurred.
- `handshake` requires record params with a string `protocolVersion`, else `-32602`. `ping` succeeds only in legacy era; unknown methods return `-32601`.
- `tools/call` requires a known tool name and record `arguments` (default `{}`), else `-32602`. The dispatcher receives `{[name]​: args}` as `ToolCall` plus a separate `correlationId`: the `_meta` value when `isCorrelationId` accepts it, else a fresh id. A `RealmError` becomes a tool error result; any other throw logs to diagnostics and returns `-32603`.
- Concurrency is bounded at 64 in-flight `tools/call` dispatches; `initialize` waits for pending work first. `notifications/cancelled` only suppresses the reply; the dispatch continues. `closed` resolves after stdin ends and pending calls settle, and rejects with `MCP_INPUT_FAILED` on input-stream failure.
- `workspaceFromRoots` keeps `cwd` when it lies inside any resolvable root directory, else uses the first resolvable root directory, else `cwd`.

## Connections

- `src/mcp/present.ts` depends on `../core/errors.js` and the `ToolOutcome` type from `../tools/dispatch.js`.
- `src/mcp/protocol.ts` depends on `../core/errors.js`, `../core/package-version.js`, `../tools/dispatch.js`, and `src/mcp/present.ts`.
- `src/mcp/server.ts` depends on `../contract/validate.js` (`ToolCall`, `ToolName`), `../core/errors.js`, `../observe/ids.js`, `../tools/dispatch.js`, and `src/mcp/protocol.ts`, plus Node `readline` and stream types.
- `src/mcp/roots.ts` depends only on Node `fs`, `path`, and `url`.

## Review notes

- Check that `TOOL_NAMES`, `TOOL_INPUT_SCHEMAS`, `TOOL_DESCRIPTIONS`, and `TOOL_ANNOTATIONS` in `src/mcp/server.ts` stay aligned for every `ToolName`, and that no root input schema gains a combinator or enum that changes what hosts accept versus what the dispatcher receives.
- Check era handling in both directions: modern `_meta` present/absent, non-string version, unsupported version, legacy handshake, and `ping`.
- Check `src/mcp/present.ts` against all byte shapes: `Uint8Array`, JSON Buffer form, invalid shapes, truncated multi-byte UTF-8, and non-UTF-8 content.
- Check `src/mcp/roots.ts` for non-file URIs, missing paths, files instead of directories, and `..` boundary cases.
- Check cancellation, the 64-frame bound, output-stream failure, and that replies remain one JSON object per line on `output` while diagnostics stay off that stream.

<!-- openwiki:generated -->

## Files

- `src/mcp/present.ts`
- `src/mcp/protocol.ts`
- `src/mcp/roots.ts`
- `src/mcp/server.ts`
