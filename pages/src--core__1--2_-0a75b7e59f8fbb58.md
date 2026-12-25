<!-- openwiki:v1 {"module":"src/core (1/2)","sourcesHash":"9e0ac0b4e90e6835da442f62a7dc83b4f88bb14cec1c47274dee0fb59d2cadfc","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/core/backoff.ts","src/core/binding-receipt.ts","src/core/break-glass.ts","src/core/broker-registry.ts","src/core/budgets.ts","src/core/canonical-json.ts","src/core/clean-room-receipt.ts","src/core/confinement-derive.ts","src/core/confinement-graph.ts","src/core/confinement-parity.ts","src/core/confinement-proof.ts"]} -->
# src/core (1/2)

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This `src/core` subtree holds pure validation, derivation, and receipt-verification logic for backoff, binding and clean-room receipts, broker capabilities, budgets, break-glass grants, and confinement.

## Interface

No external call sites are shown in the given source; only the internal cross-file calls under Connections are visible.

- `src/core/backoff.ts`: `RandomSource`, `computeBackoffDelayMs(attempt, baseMs, capMs, random)`.
- `src/core/binding-receipt.ts`: `BINDING_RECEIPT_CONTRACT_ID`, `BINDING_RECEIPT_VERSION`, `BINDING_RECEIPT_PURPOSE`, `BINDING_RECEIPT_SUPPORTED_HOST`, TTL and skew constants, `BindingCheck`, `BindingInstance`, `ReceiptSigner`, `IssuanceReading`, `IssuanceLookup`, `ReceiptAuthority`, `BindingReceipt`, `bindingChecksDigest`, `bindingReceiptDigest`, `isBindingReceipt`, `BindingReceiptInput`, `issueBindingReceipt`, `ReceiptRefusal`, `ReceiptVerdict`, `ReceiptPresentation`, `BoundaryPresentation`, `verifyBindingReceipt`, `verifyBindingReceiptAtBoundary`.
- `src/core/break-glass.ts`: `BreakGlassKind`, `BreakGlassGrant`, `BreakGlassStatus`, `BreakGlassRecord`, `BreakGlassConfig`, `parseBreakGlassGrant`, `breakGlassConfigOf`, `ceilingAllows`, `parseTtlSeconds`, `grantedTtlSeconds`, `parseReason`, `isBreakGlassRequestId`, `statusAt`, `liveGrants`, `breakGlassRecordDigest`, `widenEgress`, `widenPolicy`.
- `src/core/broker-registry.ts`: `LEGACY_GIT_CAPABILITY_ID`, `CAPABILITY_ID_PATTERN`, `HOST_PATTERN`, `BrokerSource`, `BrokeredCapability`, `isGenericRequestPath`, `normalizeRequestPath`, `pathAllowed`, `capabilityOfGitCredentials`, `compileBrokerRegistry`.
- `src/core/budgets.ts`: `BudgetDimension`, `BudgetLevel`, `BUDGET_RANGES`, `DEFAULT_SOFT_RATIO`, `SessionBudgets`, `BudgetBreach`, `BudgetExceededError`, `breachOf`, `resolveSessionBudgets`, `breachFor`.
- `src/core/canonical-json.ts`: `canonicalDigest(domain, payload)`.
- `src/core/clean-room-receipt.ts`: `CleanRoomIsolation`, `CLEAN_ROOM_ISOLATION`, `AppliedRoomFacts`, `deriveCleanRoomIsolation`, `CleanRoomSourceEvidence`, `CleanRoomBuilderClaim`, `CleanRoomComparison`, `CleanRoomOutcome`, `CleanRoomReceipt`, `issueCleanRoomReceipt`, `isCleanRoomReceiptShape`, `CleanRoomReceiptRefusal`, `CleanRoomReceiptVerdict`, `verifyCleanRoomReceipt`.
- `src/core/confinement-graph.ts`: `CONFINEMENT_OVERLAY_VERSION`, `CONFINEMENT_OVERLAY_KIND`, `CONFINEMENT_MAX_BYTES`, `CONFINEMENT_TOOLS`, `ConfinementTool`, `GraphPhase`, `GraphEdge`, `ConfinementGraph`, `OverlayPhase`, `ConfinementOverlay`, `egressKey`, `parseConfinementGraph`, `confinementGraphDigest`, `confinementDigest`, `parseConfinementOverlay`, `renderConfinementOverlay`, `isPathInside`.
- `src/core/confinement-derive.ts`: `GrantKind`, `Grant`, `GrantInventory`, `GrantStatus`, `GrantComparison`, `ComparisonReport`, `TraceEntry`, `DerivationResult`, `inventoryOf`, `inventoryDigest`, `compare`, `derive`, `applyConfinementOverlay`.
- `src/core/confinement-parity.ts`: `ParityInventory`, `parseParityInventory`.
- `src/core/confinement-proof.ts`: `ConfinementProofStatus`, `ConfinementProofVerdict`, `ConfinementProofCheckId`, `ConfinementProofCheck`, `ProofComparison`, `ProofEgress`, `ProofGrant`, `ProofBreakGlass`, `ConfinementProof`, `ComparisonEvidence`, `SandboxEvidence`, `ConfinementProofInput`, `issueConfinementProof`, `ConfinementProofRefusal`, `ConfinementProofVerification`, `verifyConfinementProof`.

## Contracts

`computeBackoffDelayMs` in `src/core/backoff.ts` throws `RangeError` for a non-safe-integer or negative `attempt`, non-finite or negative `baseMs`/`capMs`, or a `random()` result outside `[0, 1]`; otherwise it returns `draw * ceiling`, with `ceiling` as `0` for zero base and otherwise `Math.min(capMs, baseMs * 2 ** attempt)`.

`isBindingReceipt` in `src/core/binding-receipt.ts` requires the exact exported key set, the published literals, bounded identifier and timestamp shapes, `expiresAt - issuedAt === ttlSeconds * 1000` with TTL in `[30, 3600]`, 1–16 checks all with outcome `pass`, and 64-hex digest, epoch, signer, and checks-digest fields with a 128-hex signature. `issueBindingReceipt` throws `Error` on a non-canonical workspace, bad session id, non-supported host, empty/oversized/malformed or non-pass check set, out-of-bounds TTL, invalid `issuedAt`, malformed instance, or non-Ed25519-shaped signer key, and freezes the returned receipt and checks. `verifyBindingReceipt` applies refusals in the order `malformed`, `digest-mismatch`, `unauthenticated`, `binding-mismatch`, `binding-superseded`, `not-yet-valid`, `expired`, `binding-not-live`; `judgeCommon` recomputes both digests, requires `receipt.signer` to equal the trusted key and `signatureHolds` to pass, treats an unregistered issuance lookup as `unauthenticated`, and requires the exact expected check ids, supported host, and matching workspace/session. `judgeWindow` widens both window ends by `skewMs`, which returns `0` for undefined, non-finite, or non-positive skew and otherwise clamps to `BINDING_RECEIPT_MAX_SKEW_SECONDS`, and also returns `expired` when monotonic `elapsedMs` reaches `ttlSeconds * 1000 + leewayMs`. `verifyBindingReceiptAtBoundary` runs only the common and window steps.

In `src/core/break-glass.ts`, `parseBreakGlassGrant`, `parseTtlSeconds`, and `parseReason` throw `SCHEMA_INVALID` via `makeRealmError`; `breakGlassConfigOf` parses every ceiling entry even when disabled and returns an empty ceiling when disabled or absent. `statusAt` derives `expired` for an active record at or past `expiresAt` and `lapsed` for a pending record older than `REQUEST_VALID_MS`. `widenPolicy` returns the input unchanged for no live records and otherwise returns a new object; `widenEgress` deduplicates by lowercased `host:port`.

In `src/core/broker-registry.ts`, `compileBrokerRegistry` throws `SCHEMA_INVALID` for more than 16 declared capabilities, duplicate ids, or any `compileOne` failure, including the reserved id `git`, out-of-range TTL/rate integers, bad hosts/paths, or a source shape mismatched to kind. `capabilityOfGitCredentials` returns `undefined` when disabled.

In `src/core/budgets.ts`, `resolveSessionBudgets` throws `SCHEMA_INVALID` for unknown keys or out-of-range values and `BudgetExceededError` when a session value exceeds the policy value; it returns `undefined` only when both inputs yield no dimensions. `breachFor` returns `undefined` without a limit or level, `hard` when observed exceeds the limit, and `soft` at or past `limit * softRatio` when `softRatio <​ 1`.

`issueCleanRoomReceipt` in `src/core/clean-room-receipt.ts` builds digests over argv and over both output streams, sets `tornDown: true`, then throws `SCHEMA_INVALID` if the built receipt fails `isCleanRoomReceiptShape`. That shape check requires exact keys, the fixed isolation literals via `isIsolation`, `exited` with a safe-integer exit code or `timeout` with `null`, and `finishedAt >= startedAt`. `verifyCleanRoomReceipt` returns only `malformed`, `digest-mismatch`, or `valid`.

`parseConfinementGraph` and `parseConfinementOverlay` in `src/core/confinement-graph.ts` throw `SCHEMA_INVALID` for oversize or unparseable text, unknown keys, duplicate or unreachable phases, cycles, self or dangling edges, and, for overlays, phase egress/paths/tools outside the session-wide lists. `parseParityInventory` in `src/core/confinement-parity.ts` throws `SCHEMA_INVALID` for duplicate grants or a digest that does not recompute. `compare` in `src/core/confinement-derive.ts` marks any grant not reproduced, tightened, or narrowed inside a base root as `WIDENED` and sets `ok` false; `derive` records refused requests with `POLICY_DENIED` and omits them from the overlay; `applyConfinementOverlay` throws `POLICY_DENIED` when `compare` is not ok or `capabilityTokens.mode` is not `enforce`, and `SCHEMA_INVALID` when the initial phase or tokens are missing.

`issueConfinementProof` in `src/core/confinement-proof.ts` derives its verdict solely from its five checks in order — `FAIL` if any fails, else `UNPROVEN` if any is unproven, else `PASS`. `verifyConfinementProof` returns `malformed`, `digest-mismatch`, `inconsistent` when the verdict disagrees with the checks or the comparison/break-glass fields disagree with their check statuses, or `accepted`.

## Connections

`src/core/binding-receipt.ts` imports `Buffer` from `node:buffer` and `createHash`, `createPublicKey`, `verify` from `node:crypto`. `src/core/canonical-json.ts`, `src/core/clean-room-receipt.ts`, and `src/core/confinement-graph.ts` import `createHash` from `node:crypto`; the latter also imports `node:path` helpers and `validateEgressAllow` from `src/runtime/egress.js`. `src/core/break-glass.ts` imports `node:path`, types from `src/contract/validate.js`, `validateEgressAllow`, `canonicalDigest` from `src/core/canonical-json.ts`, `isPathInside` from `src/core/confinement-graph.ts`, and `makeRealmError` from `src/core/errors.js`. `src/core/broker-registry.ts` and `src/core/budgets.ts` import types from `src/contract/validate.js` and error helpers from `src/core/errors.js`. `src/core/confinement-derive.ts` imports `compileBrokerRegistry`, confinement-graph exports, `ParityInventory`, and `makeRealmError`. `src/core/confinement-parity.ts` imports `CONFINEMENT_MAX_BYTES` and `confinementDigest`. `src/core/confinement-proof.ts` imports break-glass helpers, `canonicalDigest`, `ComparisonReport`, and `egressKey`.

## Review notes

Check any change to receipt key sets, digest bodies, domain strings, or version constants in `src/core/binding-receipt.ts`, `src/core/clean-room-receipt.ts`, and `src/core/confinement-proof.ts` against the corresponding `is*` shape guards and recomputation functions, since shape and digest checks are separate steps. Check refusal ordering in `judgeCommon`, `judgeWindow`, `verifyBindingReceipt`, and `verifyBindingReceiptAtBoundary` together, including the exact expected check-id list and skew clamping. In `src/core/confinement-derive.ts`, check `derivedGrantsOf`, `compare`, and `basisOf` together for root-narrowing, shell, broker, and per-phase scope handling, and check `applyConfinementOverlay` intersections against `compare` widening. In `src/core/broker-registry.ts`, `src/core/budgets.ts`, and `src/core/break-glass.ts`, check every bound, pattern, and default against the `SCHEMA_INVALID`, `POLICY_DENIED`, and `BudgetExceededError` throw sites.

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
