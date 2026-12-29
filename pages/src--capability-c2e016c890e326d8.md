<!-- openwiki:v1 {"module":"src/capability","sourcesHash":"be468f3916671ce8639b8ec828210d73fa8fcabbb5bfdc455ac505b42151f1d6","sourceSha":"73a621fadeff0ebe5400751212d5de90b78acb94","sources":["src/capability/admit.ts","src/capability/did-key.ts","src/capability/gate.ts","src/capability/host-identity.ts","src/capability/identity-registry.ts","src/capability/keyring.ts","src/capability/limiter.ts","src/capability/session.ts","src/capability/siws.ts","src/capability/token-v2.ts","src/capability/token.ts"]} -->
# src/capability

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

This module implements capability-token admission for tool calls, from mapping a call to a required capability through minting, verifying, and revoking session tokens.

Interface (exported names and what calls them)
- `src/capability/admit.ts`: `requiredCapability(rawTool)` maps a raw tool object to a `TokenCapability`, `"none"`, or `"unmapped"`; `capabilityPolicyOf(policy)` and `profileFor(policy, host)` supply the effective policy and a host's sorted capabilities; `DEFAULT_CAPABILITY_POLICY` is the fallback. `src/capability/gate.ts` calls all three in `check`/`issue`.
- `src/capability/gate.ts`: `createCapabilityGate(options)` returns `undefined` unless the policy mode is `enforce`, otherwise a `CapabilityGate` with `attach`, `check`, and `close`; also exports `TOOL_NAMES`, `CapabilityGateOptions`, `CapabilityPrincipal`, `CapabilityVerdict`, `SiwsAttachStep`, and `CapabilityAttachResult`.
- `src/capability/token.ts`: `mintToken(key, claims)` and `verifyToken(text, lookup, sessionId, needed, nowSeconds)` for `rcap1` tokens; exports `TOKEN_CAPABILITIES`, `TOKEN_PREFIX`, `KEY_BYTES`, `TokenClaims`, `MintClaims`, `RefusalClass`, `TokenPrincipal`, `VerifyResult`, and `KeyLookup`.
- `src/capability/token-v2.ts`: `mintRootToken`, `delegateToken`, `verifyUcanToken`, `ucanTokenExpiry`, `signerFromSeed`, `issuerSignerFromKeyringKey`, and `issuerPublicKeyFromKeyringKey` for `rcap2` chains; exports `UCAN_TOKEN_PREFIX`, `MAX_UCAN_CHAIN_DEPTH`, `MAX_UCAN_TOKEN_CHARS`, `UcanSigner`, `UcanClaims`, `UcanPrincipal`, `UcanVerifyResult`, and `IssuerKeyLookup`.
- `src/capability/did-key.ts`: `base58Encode`, `base58Decode`, `solanaAddressOf`, `publicKeyOfSolanaAddress`, `didKeyOf`, `publicKeyOfDidKey`, `isDidKey`, and `verifyEd25519Signature`.
- `src/capability/keyring.ts`: `keyringPathOf`, `readKeyring`, `keyringIdentity`, `ensureKeyring`, and `rotateKeyring`, plus `KeyringOptions`, `KeyringIdentity`, `RetiredKey`, `KeyringSnapshot`, `KeyringRead`, and `RotationResult`. `src/capability/gate.ts` uses `ensureKeyring`, `keyringIdentity`, and `readKeyring`.
- `src/capability/host-identity.ts`: `defaultHostIdentityPath`, `loadHostIdentityFile`, `createHostIdentityFile`, `loadOrCreateHostIdentityFile`, and `ephemeralHostIdentity`, plus `HostIdentity` and `HostIdentityOptions`.
- `src/capability/identity-registry.ts`: `hostIdentityRegistryPathOf`, `readHostIdentityRegistry`, `pinHostIdentity`, and `resetHostIdentity`, plus `HostIdentityRegistryOptions`, `HostIdentityPin`, `HostIdentityPinRequest`, and `HostIdentityRegistryRead`. `src/capability/gate.ts` calls `pinHostIdentity` during SIWS attach.
- `src/capability/session.ts`: `fingerprintOfToken`, `lineageFingerprintOfToken`, and `createVerifiedSessionRegistry` returning `establish`, `consult`, `close`, and `recordOf`; used by `src/capability/gate.ts`.
- `src/capability/siws.ts`: `buildSiwsMessage`, `parseSiwsMessage`, `nonceFromBytes`, and `verifySiwsSignature`, plus `SIWS_DOMAIN`, `SIWS_URI`, `SIWS_STATEMENT`, `SIWS_CLUSTER`, and `SiwsFields`.
- `src/capability/limiter.ts`: `createKeyedLimiter(nowMs)` returning a keyed `take(key)`; used by `src/capability/gate.ts` for audit-line bounds.

Contracts (invariants and failure behaviour the code enforces)
- `requiredCapability` in `src/capability/admit.ts` never throws; non-plain objects, arrays, non-`Object.prototype`/null prototypes, and objects without exactly one key return `"unmapped"`. It reads values via `Reflect.getOwnPropertyDescriptor`. `status` returns `"none"`. For `exec`, only `shell === true` yields `exec.shell`, otherwise `exec.argv`; malformed `exec` also yields `exec.argv`. For `git`, non-object params or an unknown op classify as `fs.destructive`; `branch_list` is `fs.list`, and other ops follow `gitClassOf` as read/write/network mapped to `fs.read`/`fs.write`/`fs.destructive`.
- `profileFor` returns all `TOKEN_CAPABILITIES` when a host has no profile entry, an empty list when its entry is empty, and intersects with `ceiling` when present without adding capabilities. `TOKEN_CAPABILITIES` in `src/capability/token.ts` is derived from `integrationCeiling("mcp-config")`, excluding `net.egress`, `credential.read`, and `host.tools.restrict`, sorted by UTF-16 code unit.
- `verifyToken` in `src/capability/token.ts` never throws and runs stages in fixed order: format, known `kid`, MAC, payload schema, version, time window, session, capability. Payloads must have exactly the keys `v, kid, sid, host, caps, iat, exp` in order, canonical strict base64url, sorted unique caps, `kid` matching `^[a-z0-9]{1,16}$`, and a session id matching the duplicated safe-session pattern. Refusals are `format`, `unknown-kid`, `bad-mac`, `bad-payload`, `bad-version`, `time-window`, `wrong-session`, or `capability-not-granted`; a principal is attached only from `bad-version` onward.
- `verifyUcanToken` in `src/capability/token-v2.ts` never throws, caps chain depth at `MAX_UCAN_CHAIN_DEPTH` (4), requires exactly the payload keys `v, iss, aud, sub, sid, host, kid, cmd, caps, pol, nonce, iat, nbf, exp` in order plus optional final `prf`, requires `cmd` `/realm/tool` and `pol` binding `.sid`/`.host`, and checks delegation only attenuates: subset caps, no later `exp`, and `iat`/`nbf` no earlier than the parent beyond 60 seconds. A principal is returned only after the full chain authenticates.
- In `src/capability/gate.ts`, `attach` throws `POLICY_DENIED` for an unknown host, an exhausted attach audit bound, a missing active key, or any failed SIWS step, and `AUDIT_WRITE_FAILED` when the attach audit line cannot be written. `check` never throws; keyring failures refuse with internal class `keyring`. Only a `session` refusal carries `causeCode: "CAPABILITY_SESSION_STALE"`; other refusals return `{ ok: false, tool }`. A token that verifies but has no current verified-session record is refused, including after `close` tombstones it. When `phaseTools` returns a list, a needed capability outside it is refused; a `"none"` need is unaffected.
- SIWS challenges in `src/capability/gate.ts` are in-memory only, single-use, expire after 300 seconds with 60 seconds of clock skew, and are capped at 64 pending; the second step deletes the challenge before validation. `pinHostIdentity` is attempted only after signature verification.
- `src/capability/did-key.ts` decoding is canonical: `base58Decode` returns `null` unless re-encoding the decoded bytes reproduces the input exactly, and `publicKeyOfDidKey` requires the `0xed 0x01` multicodec prefix and 34 total bytes. `verifyEd25519Signature` never throws and returns `false` for wrong types or lengths.
- `src/capability/keyring.ts`, `src/capability/host-identity.ts`, and `src/capability/identity-registry.ts` guard files by absolute path where applicable, real non-symlink directories at mode `0700`, regular non-symlink files owned by the current uid, size caps, and post-open `dev`/`ino` re-checks; guard or content failures throw `POLICY_DENIED`. The keyring additionally requires file mode `0600`, canonical base64url 32-byte keys, exactly one active key with no `retiredAt`, and retired keys verifying only within their grace. Host identity files must be a 64-integer array whose public half matches the seed-derived key.
- `src/capability/limiter.ts` allows 60 lines per key, refilling one per second in thousandths; a clock that stands still or moves backward adds no credit.

Connections (what it depends on)
- Policy and host types from `src/contract/validate.ts` and `src/host/types.ts`; the capability ceiling from `src/host/capabilities.ts`; error construction from `src/core/errors.ts`.
- `src/capability/admit.ts` depends on `gitClassOf` from `src/tools/git.ts`. `src/capability/gate.ts` depends on `src/audit/log.ts` for `appendAudit`, `src/observe/logger.ts` for logging, and internally on `admit`, `did-key`, `identity-registry`, `keyring`, `limiter`, `session`, `siws`, `token`, and `token-v2`.
- File-writing helpers and directory sync from `src/fs/atomic-write.ts`; environment typing from `src/session/paths.ts` in `src/capability/host-identity.ts`.
- Node built-ins only for cryptography and filesystem access: `node:crypto`, `node:buffer`, `node:fs`, and `node:path`.

Review notes (what to check when it changes)
- Any new tool name must be added consistently to the `requiredCapability` switch in `src/capability/admit.ts` and to `TOOL_NAMES` in `src/capability/gate.ts`; check the git and exec special cases still fail toward the higher capability on malformed input.
- Changing payload key order, canonical JSON construction, strict base64url checks, or cap sorting in `src/capability/token.ts` or `src/capability/token-v2.ts` changes the wire format; verify minted tokens still pass the schema stage of their own verifier.
- Changing `TOKEN_CAPABILITIES` derivation, `DEFAULT_CAPABILITY_POLICY`, or `profileFor` affects what every host is granted by default; check the `ceiling` intersection still only narrows.
- Changing session consultation in `src/capability/gate.ts` or `src/capability/session.ts` affects rekey, supersession, SIWS clearing of all clients for a pair, the 16-client cap, and tombstone behaviour on `close`.
- Changing file guards, modes, size caps, or atomic-write usage in `src/capability/keyring.ts`, `src/capability/host-identity.ts`, or `src/capability/identity-registry.ts` affects refusal behaviour on pre-existing files; check races still converge through the fallback reads.
- Changing refusal staging in either token verifier changes which refusals carry a principal and therefore what `src/capability/gate.ts` writes to audit.

<!-- openwiki:generated -->

## Files

- `src/capability/admit.ts`
- `src/capability/did-key.ts`
- `src/capability/gate.ts`
- `src/capability/host-identity.ts`
- `src/capability/identity-registry.ts`
- `src/capability/keyring.ts`
- `src/capability/limiter.ts`
- `src/capability/session.ts`
- `src/capability/siws.ts`
- `src/capability/token-v2.ts`
- `src/capability/token.ts`
