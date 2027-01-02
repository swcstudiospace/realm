# Phase 124: Public MCP gateway — Summary

## Status

Implemented hermetically in the v19.0 multi-agent Realm fabric phase PR; public exposure was initially owner-gated by HITL decision card `bebe7ec961c4f427` (`owner-gated`). The owner later approved and enabled public exposure on the Dedicated Server, and the public MCP gateway end-to-end proof passed 18/18 checks on 2027-01-02 (see `125-SUMMARY.md` and `v19-live-2027-01-02/evidence/public-e2e-20270102/SUMMARY.md`).

## Requirements

- **FAB-15** — `createGatewayServer` (`src/gateway/server.ts`) is an HTTPS/HTTP streamable-HTTP MCP endpoint (`/mcp`, JSON or SSE) serving `initialize`, `tools/list`, `tools/call`, plus `server/discover` and `ping`; every request needs a per-bot bearer token compared in constant time; missing/unknown token is HTTP 401 with a fixed body and no tool detail; per-bot rate limit is 429.
- **FAB-16** — bot token records are scoped to a set of workspaces; `tools/list` returns the Realm surface; a `tools/call` naming another project's workspace is a structured `POLICY_DENIED` refusal, audited, with no daemon call; `initialize` issues short-lived Ed25519-signed binding receipts (existing `src/core/binding-receipt.ts` contract, daemon anchor authority) scoped to one workspace and session, returned per allowed workspace — never the daemon admin token; expiry and tampered digests/signatures are refused by the existing seam verifier.
- **FAB-17** — every issuance and refusal is audited on session `gateway` (`gateway.auth.refuse`, `gateway.rate.refuse`, `gateway.session.refuse`, `gateway.request.refuse`, `gateway.receipt.issue`, `gateway.receipt.refuse`, `gateway.call`) without token or receipt content; deterministic per-bot token-bucket rate limits (`src/gateway/rate-limit.ts`); daemon unreachable fails closed with a structured catalogue error and no tool output.

## What landed

- `src/gateway/config.ts` (strict closed config loader), `rate-limit.ts`, `audit.ts`, `receipts.ts`, `server.ts`.
- `src/cli/gateway.ts` (`runGatewayCli` for `realm gateway serve --config <absolute path>`), wired in `src/cli/argv.ts` and `src/cli/main.ts`.
- Tests: `test/gateway/gateway.test.ts`, `test/gateway/cli.test.ts`, `test/gateway/loopback-tls.ts`.

## Verification

- Local targeted run: gateway suite passed (401 no tool detail, tools/list, receipt verifies and expires, cross-workspace `POLICY_DENIED` + audit, no token/receipt content in audit, rate limit + refill, daemon unreachable fail-closed, SSE, HTTPS listener, CLI).
- Live public E2E (2027-01-02): 18/18 checks over Cloudflare edge and origin with trusted TLS: 401 missing/invalid bearer, 404 unknown session, public initialize (protocol 2025-11-25, binding receipt digest `8459ad39…` accepted at seam), 19 tools, tools/call status/write/read, workspace-scoping `POLICY_DENIED`, 160-request rate-limit burst (122×200 / 38×429), and audit secrecy.

## Known limits

- Under `capabilityTokens.mode = enforce` the default daemon client factory in the CLI does not attach a labelled host; an operator deployment supplies an injectable client/host attach. The 2027-01-02 public proof deployment ran with proof policy `capabilityTokens.mode=off`; production default remains `enforce`. The public listener is exposed only through the owner-managed Nginx vhost for `/mcp` and `/healthz`.
