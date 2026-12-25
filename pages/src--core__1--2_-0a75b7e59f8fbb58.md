<!-- openwiki:v1 {"module":"src/core (1/2)","sourcesHash":"e9405050f1ffa7e4f9f470fecae8198a5931d0768bec40669553db023961ef64","sourceSha":"570e930baf268ec118ae669e0c5dd266141f9aec","sources":["src/core/backoff.ts","src/core/binding-receipt.ts","src/core/break-glass.ts","src/core/broker-registry.ts","src/core/budgets.ts","src/core/canonical-json.ts","src/core/clean-room-receipt.ts","src/core/confinement-derive.ts","src/core/confinement-graph.ts","src/core/confinement-parity.ts","src/core/confinement-proof.ts"]} -->
# src/core (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase provides pure core rules for retries, credentials, confinement, resource budgets, and verifiable receipts, with no filesystem, environment, clock, or I/O access in the modules shown.

## Interface

- `src/core/backoff.ts`: `RandomSource`, `computeBackoffDelayMs(attempt, baseMs, capMs, random)`.
- `src/core/binding-receipt.ts`: constants `BINDING_RECEIPT_CONTRACT_ID`, `BINDING_RECEIPT_VERSION`, `BINDING_RECEIPT_PURPOSE`, `BINDING_RECEIPT_DEFAULT_HOST`, TTL and skew bounds; `bindingCheckIdsFor`, `bindingChecksDigest`, `bindingReceiptDigest`, `isBindingReceipt`, `issueBindingReceipt`, `verifyBindingReceipt`, `verifyBindingReceiptAtBoundary`; types including `BindingCheck`, `BindingInstance`, `ReceiptSigner`, `IssuanceReading`, `IssuanceLookup`, `ReceiptAuthority`, `BindingReceipt`, `BindingReceiptInput`, `ReceiptRefusal`, `ReceiptVerdict`, `ReceiptPresentation`, `BoundaryPresentation`.
- `src/core/break-glass.ts`: `parseBreakGlassGrant`, `breakGlassConfigOf`, `ceilingAllows`, `parseTtlSeconds`, `grantedTtlSeconds`, `parseReason`, `isBreakGlassRequestId`, `statusAt`, `liveGrants`, `breakGlassRecordDigest`, `widenEgress`, `widenPolicy`; types `BreakGlassKind`, `BreakGlassGrant`, `BreakGlassStatus`, `BreakGlassRecord`, `BreakGlassConfig`.
- `src/core/broker-registry.ts`: `LEGACY_GIT_CAPABILITY_ID`, `CAPABILITY_ID_PATTERN`, `HOST_PATTERN`, `isGenericRequestPath`, `normalizeRequestPath`, `pathAllowed`, `capabilityOfGitCredentials`, `compileBrokerRegistry`; types `BrokerSource`, `BrokeredCapability`.
- `src/core/budgets.ts`: `BUDGET_RANGES`, `DEFAULT_SOFT_RATIO`, `BudgetExceededError`, `breachOf`, `resolveSessionBudgets`, `breachFor`; types `BudgetDimension`, `BudgetLevel`, `SessionBudgets`, `BudgetBreach`.
- `src/core/canonical-json.ts`: `canonicalDigest(domain, payload)`.
- `src/core/clean-room-receipt.ts`: `CLEAN_ROOM_ISOLATION`, `deriveCleanRoomIsolation`, `issueCleanRoomReceipt`, `isCleanRoomReceiptShape`, `verifyCleanRoomReceipt`; source, claim, comparison, outcome, receipt, refusal, and verdict types.
- `src/core/confinement-graph.ts`: `CONFINEMENT_OVERLAY_VERSION`, `CONFINEMENT_OVERLAY_KIND`, `CONFINEMENT_MAX_BYTES`, `CONFINEMENT_TOOLS`, `egressKey`, `parseConfinementGraph`, `confinementGraphDigest`, `confinementDigest`, `parseConfinementOverlay`, `renderConfinementOverlay`, `isPathInside`; graph, phase, edge, and overlay types.
- `src/core/confinement-derive.ts`: `inventoryOf`, `inventoryDigest`, `compare`, `derive`, `applyConfinementOverlay`; grant, inventory, comparison, trace, and derivation types.
- `src/core/confinement-parity.ts`: `parseParityInventory`, `ParityInventory`.
- `src/core/confinement-proof.ts`: `issueConfinementProof`, `verifyConfinementProof`; status, verdict, check, proof, evidence, input, refusal, and verification types.

Internal calls shown include `src/core/confinement-proof.ts` calling `src/core/break-glass.ts`, `src/core/canonical-json.ts`, and `src/core/confinement-graph.ts`, and `src/core/confinement-derive.ts` calling `src/core/broker-registry.ts` and `src/core/confinement-graph.ts`. No other call sites are shown.

## Contracts

`src/core/backoff.ts` throws `RangeError` for non-safe-integer or negative `attempt`, non-finite or negative `baseMs`/`capMs`, or a `random()` result outside `[0, 1]`; otherwise it returns `draw * min(capMs, baseMs * 2 ** attempt)`, with `baseMs === 0` returning `0`.

`src/core/binding-receipt.ts` throws `Error` from `issueBindingReceipt` for invalid workspace, session, host, check set, non-pass check, TTL, date, instance, or signer key; it freezes the returned receipt and checks. `isBindingReceipt` requires the exact key set, literals, patterns, TTL bounds, `expiresAt - issuedAt === ttlSeconds * 1000`, and only `pass` checks. `verifyBindingReceipt` and `verifyBindingReceiptAtBoundary` return frozen verdicts in this order: `malformed`, `digest-mismatch`, `unauthenticated`, `binding-mismatch`, then, for the full verifier only, `binding-superseded`, window results `not-yet-valid`/`expired`, and `binding-not-live`; the boundary verifier omits instance and liveness checks. Skew is ignored when undefined, non-finite, or non-positive, and otherwise clamped to `BINDING_RECEIPT_MAX_SKEW_SECONDS`.

`src/core/break-glass.ts`, `src/core/broker-registry.ts`, `src/core/confinement-graph.ts`, and `src/core/confinement-parity.ts` throw `SCHEMA_INVALID` via `makeRealmError` for malformed values; `src/core/break-glass.ts` returns a new policy from `widenPolicy` and returns the input unchanged when `live` is empty. `src/core/confinement-derive.ts` throws `POLICY_DENIED` from `applyConfinementOverlay` when `compare` reports widening or `capabilityTokens.mode !== "enforce"`, and `SCHEMA_INVALID` when the initial phase or tokens are missing.

`src/core/budgets.ts` throws `SCHEMA_INVALID` for unknown dimensions or out-of-range values and `BudgetExceededError` with code `BUDGET_EXCEEDED` when a session value exceeds the policy value; `breachFor` returns `undefined` without a limit or breach, `hard` when `observed > limit`, and `soft` when `observed >= limit * softRatio` and `softRatio <​ 1`.

`src/core/clean-room-receipt.ts` and `src/core/confinement-proof.ts` return verdict objects rather than throwing for presented documents: `malformed`/`digest-mismatch`, plus `inconsistent` for `src/core/confinement-proof.ts` when verdict, comparison, or break-glass fields disagree with checks. `issueCleanRoomReceipt` throws `SCHEMA_INVALID` if its constructed receipt fails `isCleanRoomReceiptShape`.

## Connections

`src/core/binding-receipt.ts` depends on `node:buffer` and `node:crypto`. `src/core/canonical-json.ts`, `src/core/clean-room-receipt.ts`, and `src/core/confinement-graph.ts` depend on `node:crypto`; `src/core/confinement-graph.ts` and `src/core/break-glass.ts` also use `node:path`. `src/core/break-glass.ts` imports types and `validateEgressAllow` from `../contract/validate.js` and `../runtime/egress.js`, plus `src/core/canonical-json.ts`, `src/core/confinement-graph.ts`, and `src/core/errors.ts`. `src/core/broker-registry.ts`, `src/core/budgets.ts`, `src/core/clean-room-receipt.ts`, `src/core/confinement-derive.ts`, `src/core/confinement-graph.ts`, and `src/core/confinement-parity.ts` import `src/core/errors.ts` or contract types; `src/core/confinement-derive.ts` imports `src/core/broker-registry.ts`, `src/core/confinement-graph.ts`, and `src/core/confinement-parity.ts` types.

## Review notes

Check version constants and refusal vocabularies together in `src/core/binding-receipt.ts`, `src/core/clean-room-receipt.ts`, and `src/core/confinement-proof.ts`; check that canonical JSON copies in `src/core/binding-receipt.ts`, `src/core/clean-room-receipt.ts`, and `src/core/canonical-json.ts` remain identical in sorting, whitespace, and `undefined` handling. Check any pattern, bound, or list change against its duplicates and callers, especially check IDs per host, TTL and skew bounds, budget ranges, `CONFINEMENT_TOOLS`, grant ID prefixes, and path-containment logic. Preserve verdict ordering, exact-key checks, freezing, and the distinction between throwing issuers/parsers and non-throwing verifiers.

<!-- openwiki:generated -->

## Files

- `src/core/backoff.ts`
- `src/core/binding-receipt.ts`
- `src/core/break-glass.ts`
- `src/core/broker-registry.ts`
- `src/core/budgets.ts`
- `src/core/canonical-json.ts`
- `src/core/clean-room-receipt.ts`
- `src/core/confinement-derive.ts`
- `src/core/confinement-graph.ts`
- `src/core/confinement-parity.ts`
- `src/core/confinement-proof.ts`
