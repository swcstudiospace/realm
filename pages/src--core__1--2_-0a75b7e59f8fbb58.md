<!-- openwiki:v1 {"module":"src/core (1/2)","sourcesHash":"dd342112337aeb59a703a3b40283a1246f8c5a9ed4431ad3017861975ae1c7c9","sourceSha":"59b9bd6d8ff248c81b5011e28e43e12ddb18480b","sources":["src/core/backoff.ts","src/core/binding-receipt.ts","src/core/break-glass.ts","src/core/broker-registry.ts","src/core/budgets.ts","src/core/canonical-json.ts","src/core/clean-room-receipt.ts","src/core/confinement-derive.ts","src/core/confinement-graph.ts","src/core/confinement-parity.ts","src/core/confinement-proof.ts"]} -->
# src/core (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This part of the codebase holds the pure, versioned contracts and policy rules for backoff, credentials, confinement, budgets, and verification receipts.

## Interface

- `src/core/backoff.ts` exports `RandomSource` and `computeBackoffDelayMs(attempt, baseMs, capMs, random)`.
- `src/core/binding-receipt.ts` exports the receipt identifiers, TTL and skew bounds, `bindingCheckIdsFor`, `bindingChecksDigest`, `bindingReceiptDigest`, `isBindingReceipt`, `issueBindingReceipt`, `verifyBindingReceipt`, and `verifyBindingReceiptAtBoundary`, with types including `BindingReceipt`, `ReceiptSigner`, `ReceiptAuthority`, `ReceiptPresentation`, `BoundaryPresentation`, and `ReceiptVerdict`.
- `src/core/break-glass.ts` exports grant, TTL, and reason parsers, `breakGlassConfigOf`, `ceilingAllows`, `statusAt`, `liveGrants`, `breakGlassRecordDigest`, `widenEgress`, and `widenPolicy`.
- `src/core/broker-registry.ts` exports `LEGACY_GIT_CAPABILITY_ID`, `CAPABILITY_ID_PATTERN`, `HOST_PATTERN`, `isGenericRequestPath`, `normalizeRequestPath`, `pathAllowed`, `capabilityOfGitCredentials`, and `compileBrokerRegistry`.
- `src/core/budgets.ts` exports `BUDGET_RANGES`, `DEFAULT_SOFT_RATIO`, `BudgetExceededError`, `breachOf`, `resolveSessionBudgets`, and `breachFor`.
- `src/core/canonical-json.ts` exports `canonicalJson` and `canonicalDigest`. `src/core/clean-room-receipt.ts` exports `CLEAN_ROOM_ISOLATION`, `deriveCleanRoomIsolation`, `issueCleanRoomReceipt`, `isCleanRoomReceiptShape`, and `verifyCleanRoomReceipt`.
- `src/core/confinement-graph.ts` exports graph and overlay parsers, `confinementGraphDigest`, `confinementDigest`, `renderConfinementOverlay`, `egressKey`, and `isPathInside`. `src/core/confinement-parity.ts` exports `parseParityInventory`; `src/core/confinement-derive.ts` exports `inventoryOf`, `inventoryDigest`, `compare`, `derive`, and `applyConfinementOverlay`; `src/core/confinement-proof.ts` exports `issueConfinementProof` and `verifyConfinementProof`.

## Contracts

`computeBackoffDelayMs` in `src/core/backoff.ts` throws `RangeError` for a negative or non-safe-integer attempt, non-finite or negative base or cap, or a random draw outside `[0, 1]`; it returns the draw multiplied by `min(capMs, baseMs * 2 ** attempt)`, with an explicit zero result for a zero base. `issueBindingReceipt` in `src/core/binding-receipt.ts` throws `Error` for malformed workspace, session, host, checks, TTL, date, binding instance, or signer, and requires every check to pass. `verifyBindingReceipt` returns frozen verdicts in code order: `malformed`, `digest-mismatch`, `unauthenticated`, `binding-mismatch`, `binding-superseded`, `not-yet-valid`, `expired`, `binding-not-live`, then `accepted`; `verifyBindingReceiptAtBoundary` omits the instance and liveness steps. Parsers in `src/core/break-glass.ts`, `src/core/broker-registry.ts`, `src/core/confinement-graph.ts`, and `src/core/confinement-parity.ts` throw `SCHEMA_INVALID` for malformed values, duplicate or reserved capability ids, oversized documents, cycles, dangling edges, or digest mismatches. `statusAt` derives `expired` and `lapsed` from stored status and time at call time. In `src/core/budgets.ts`, unknown session dimensions or out-of-range values throw `SCHEMA_INVALID`, and a session value above the policy value throws `BudgetExceededError`. In `src/core/confinement-derive.ts`, any `WIDENED` comparison makes `applyConfinementOverlay` throw `POLICY_DENIED`. `verifyCleanRoomReceipt` and `verifyConfinementProof` return verdict objects distinguishing malformed shape from digest mismatch; the latter also returns `inconsistent` when verdict or details disagree with the checks.

## Connections

These files depend on `node:buffer`, `node:crypto`, and `node:path`, on `Policy`, `EgressRule`, and related types from `src/contract/validate.js`, on `validateEgressAllow` from `src/runtime/egress.js`, and on `makeRealmError` or `RealmError` from `src/core/errors.js`. Within this set, `src/core/confinement-proof.ts` calls into `src/core/break-glass.ts`, `src/core/canonical-json.ts`, and `src/core/confinement-graph.ts`; `src/core/confinement-derive.ts` calls `compileBrokerRegistry` and the confinement graph helpers; `src/core/break-glass.ts` uses `canonicalDigest` and `isPathInside`.

## Review notes

Check exact key sets, literal contract ids and versions, pattern bounds, and TTL, skew, count, and size limits whenever a receipt, graph, overlay, parity, or proof shape changes, because verifiers compare literals and recompute digests over fixed bodies. Preserve the verdict step order in `src/core/binding-receipt.ts` and the shared canonicalisation rule (sorted keys, no whitespace, `undefined` as `null`) where copies appear in `src/core/binding-receipt.ts` and `src/core/clean-room-receipt.ts`. For confinement changes, check both directions: derivation leaves refused grants out of overlays, and `compare` still marks phase paths, tools, and brokers outside the session-wide lists as `WIDENED`.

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
