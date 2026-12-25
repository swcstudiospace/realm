<!-- openwiki:v1 {"module":"src/capability","sourcesHash":"771b5142ae15f5d16ded7ac64633029f6b19c0f297f5d509b05ea785ee8b0bf8","sourceSha":"58247bcf2a2bcfb4386a1b17a9251a3778df4522","sources":["src/capability/admit.ts","src/capability/did-key.ts","src/capability/gate.ts","src/capability/host-identity.ts","src/capability/identity-registry.ts","src/capability/keyring.ts","src/capability/limiter.ts","src/capability/session.ts","src/capability/siws.ts","src/capability/token-v2.ts","src/capability/token.ts"]} -->
# src/capability

> Written by a model from the files listed below. Whoever can change those files can influence this text: check a claim in the code before relying on it.

`src/capability` maps tool calls to required capabilities, mints and verifies session capability tokens in two wire formats, and holds the daemon-side gate, key storage, host-identity pins, verified-session records, and audit rate limiting.

## Interface

- `src/capability/admit.ts` exports `RequiredCapability`, `DEFAULT_CAPABILITY_POLICY`, `requiredCapability`, `capabilityPolicyOf`, and `profileFor`; `src/capability/gate.ts` imports the last three.
- `src/capability/token.ts` exports `TOKEN_PREFIX`, `TOKEN_CAPABILITIES`, `TokenCapability`, `TokenClaims`, `MintClaims`, `RefusalClass`, `TokenPrincipal`, `VerifyResult`, `KeyLookup`, `KEY_BYTES`, `mintToken`, and `verifyToken`.
- `src/capability/token-v2.ts` exports `UCAN_TOKEN_PREFIX`, `MAX_UCAN_CHAIN_DEPTH`, `MAX_UCAN_TOKEN_CHARS`, `UcanSigner`, `UcanClaims`, `UcanPrincipal`, `UcanVerifyResult`, `IssuerKeyLookup`, `signerFromSeed`, `issuerSignerFromKeyringKey`, `issuerPublicKeyFromKeyringKey`, `mintRootToken`, `delegateToken`, `verifyUcanToken`, and `ucanTokenExpiry`.
- `src/capability/did-key.ts` exports `base58Encode`, `base58Decode`, `solanaAddressOf`, `publicKeyOfSolanaAddress`, `didKeyOf`, `publicKeyOfDidKey`, `isDidKey`, and `verifyEd25519Signature`.
- `src/capability/siws.ts` exports `SIWS_DOMAIN`, `SIWS_URI`, `SIWS_STATEMENT`, `SIWS_CLUSTER`, `SiwsFields`, `nonceFromBytes`, `buildSiwsMessage`, `parseSiwsMessage`, and `verifySiwsSignature`.
- `src/capability/gate.ts` exports `TOOL_NAMES`, `CapabilityGateOptions`, `CapabilityPrincipal`, `CapabilityVerdict`, `SiwsAttachStep`, `CapabilityAttachResult`, `CapabilityGate`, and `createCapabilityGate`, whose returned object exposes `attach`, `check`, and `close`.
- `src/capability/keyring.ts` exports `KeyringOptions`, `KeyringIdentity`, `RetiredKey`, `KeyringSnapshot`, `KeyringRead`, `RotationResult`, `keyringPathOf`, `readKeyring`, `keyringIdentity`, `ensureKeyring`, and `rotateKeyring`.
- `src/capability/host-identity.ts` exports `HostIdentity`, `HostIdentityOptions`, `defaultHostIdentityPath`, `loadHostIdentityFile`, `createHostIdentityFile`, `loadOrCreateHostIdentityFile`, and `ephemeralHostIdentity`.
- `src/capability/identity-registry.ts` exports `HostIdentityRegistryOptions`, `HostIdentityPin`, `HostIdentityPinRequest`, `HostIdentityRegistryRead`, `hostIdentityRegistryPathOf`, `readHostIdentityRegistry`, `pinHostIdentity`, and `resetHostIdentity`.
- `src/capability/session.ts` exports `VerifiedSessionRecord`, `SessionConsult`, `VerifiedSessionRegistry`, `fingerprintOfToken`, `createVerifiedSessionRegistry`, and `lineageFingerprintOfToken`; `src/capability/limiter.ts` exports `Limiter` and `createLimiter`.

## Contracts

- `requiredCapability` in `src/capability/admit.ts` returns `"unmapped"` unless the input is a plain object with exactly one own key. Known keys map to capabilities, `status` maps to `"none"`, `exec` maps to `exec.shell` only when its `shell` own data property is exactly `true`, and `git` maps through `gitClassOf`, with unknown or malformed git shapes reaching `fs.destructive`. `profileFor` sorts granted capabilities, returns all of `TOKEN_CAPABILITIES` for a host with no profile entry, and intersects the result with `ceiling` when present.
- `verifyToken` in `src/capability/token.ts` and `verifyUcanToken` in `src/capability/token-v2.ts` never throw; both run fixed stage orders and return `RefusalClass` values, attaching a principal only at the stages shown in code. `mintToken`, `mintRootToken`, and `delegateToken` throw `SCHEMA_INVALID` for inputs their schema checks reject; `delegateToken` also rejects capability, expiry, session, host, or kid widening.
- `base58Decode`, `publicKeyOfSolanaAddress`, `publicKeyOfDidKey`, and `parseSiwsMessage` return `null` on invalid or non-canonical input; `verifyEd25519Signature` and `verifySiwsSignature` return `false` instead of throwing. `buildSiwsMessage` throws `SCHEMA_INVALID` for field sets its own checks reject.
- `createCapabilityGate` in `src/capability/gate.ts` returns `undefined` unless the capability policy mode is `"enforce"`. Its `check` catches keyring read failures and returns `{ ok: false, tool }`; its `attach` throws `POLICY_DENIED` for an unknown host or failed SIWS step, and `AUDIT_WRITE_FAILED` when the attach audit write throws.
- `src/capability/keyring.ts`, `src/capability/host-identity.ts`, and `src/capability/identity-registry.ts` each re-check directory and file type, mode, owner, symlink status, and size bounds, compare `dev`/`ino` between `lstat` and `fstat`, strictly check stored key order and values, and throw `POLICY_DENIED` on guard or content failures. Absence returns `{ present: false }` in the keyring and registry, but throws `POLICY_DENIED` in `loadHostIdentityFile`.
- `src/capability/session.ts` increments `generation` on every `establish` for a pair, reports `expired` before `closed` before fingerprint comparison in `consult`, and makes `close` replace live fingerprints with `""` and `closed: true`.
- `createLimiter` in `src/capability/limiter.ts` starts at 60 lines of credit, refills one line per 1000 ms of forward clock movement, and returns `false` from `take` below one full line.

## Connections

Code in this module imports from `../contract/validate.js`, `../core/errors.js`, `../host/types.js`, `../host/capabilities.js`, `../tools/git.js`, `../audit/log.js`, `../observe/logger.js`, `../fs/atomic-write.js`, and `../session/paths.js`, plus Node `node:buffer`, `node:crypto`, `node:fs`, and `node:path`. Inside the module, `src/capability/gate.ts` is the only file shown importing the keyring, token, SIWS, identity-registry, session, and limiter modules together.

## Review notes

- When a tool name is added or renamed, check `requiredCapability` in `src/capability/admit.ts` and `TOOL_NAMES` in `src/capability/gate.ts` together, including the `exec` and `git` parameter-shape branches.
- When token fields, key order, capability sets, time windows, or chain-depth limits change, check the mint, canonical-serialization, and verify stages in both `src/capability/token.ts` and `src/capability/token-v2.ts`, and the lineage walk in `src/capability/session.ts`, against the same values.
- When file formats or paths change, compare the duplicated guard, parse, and write logic across `src/capability/keyring.ts`, `src/capability/host-identity.ts`, and `src/capability/identity-registry.ts`, including hash-checked replacement through `atomicWriteFile`.
- When gate behaviour changes, check the audit limiter accounting, SIWS challenge replacement and expiry, session establishment on re-attach, `phaseTools` handling for `"none"` requirements, and which principal fields reach audit writes in `src/capability/gate.ts`.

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
