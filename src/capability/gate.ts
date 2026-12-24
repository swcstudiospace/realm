// The capability gate (CAPT-06, CAPT-07, D-32-06, D-32-07, D-32-10): the only daemon-side code that touches the keyring and
// the token modules. The daemon builds it when the policy mode is enforce and calls it from two places: attach, which mints a
// token for an admitted session and writes its audit line, and check, which verifies the token of a tool request before the
// dispatcher runs. Everything here fails closed. A refusal carries an internal class for the daemon log: the wire answer
// is POLICY_DENIED with no detail, and the class never reaches a client. The one exception is a token that verified but
// is no longer a current session token, which carries the cause code CAPABILITY_SESSION_STALE so its holder can attach
// again.
//
// Two policy choices shape the gate (rcap2 program, capabilityTokens.format / .auth): the wire format (rcap1 HMAC tokens
// or rcap2 Ed25519 UCAN tokens; a token of the other format never verifies) and the attach proof. Under label auth an
// attach names its host and is minted at once, as CAPT-06 always did. Under siws auth the attach is two steps: the host
// names its Solana address and receives a Sign-In With Solana challenge bound to the session; only a valid signature
// under the address key, pinned for that host (identity-registry.ts, first use pins, a changed key refuses), is minted
// a token whose audience is the host's did:key. Challenges are daemon-memory only, single-use and short-lived.
//
// The verified session (Anda programme n2-2, session.ts): attach establishes a record for the client instance
// of the (session, host) pair and that client's re-attach rekeys it, superseding its previous token at once; check
// consults the records after the token verifies, so a token authorises only while it (or its delegation lineage) is
// a client's current one. A valid token with no record is refused: the record is daemon memory, so a
// daemon restart ends every verified session until a fresh attach establishes it again (the daemon
// client's reconnect performs that attach). Adoption on first check was tried and rejected: a restart
// voids closed and superseded records alike, so adoption would resurrect exactly the sessions the
// lifecycle ended, and strand the token that superseded them. Fail closed (n6) wins over restart
// continuity here. The daemon closes the record when it destroys the session.
//
// Privacy rule: no log line, audit line or error built here carries a token, a key or a payload. A log line names the
// host, the kid, the session id, the tool name and the refusal class only. The did of a SIWS-verified principal is a
// public key and rides the audit attribution beside host and kid; the Solana address never reaches a log.

import { Buffer } from "node:buffer";
import { randomBytes as cryptoRandomBytes } from "node:crypto";
import { appendAudit as defaultAppendAudit } from "../audit/log.js";
import type { Policy } from "../contract/validate.js";
import { makeRealmError, type ErrorCode } from "../core/errors.js";
import { HOST_IDS, type HostId } from "../host/types.js";
import type { Logger } from "../observe/logger.js";
import { capabilityPolicyOf, profileFor, requiredCapability } from "./admit.js";
import { didKeyOf, publicKeyOfSolanaAddress } from "./did-key.js";
import { pinHostIdentity, type HostIdentityRegistryOptions } from "./identity-registry.js";
import {
  ensureKeyring,
  keyringIdentity,
  readKeyring,
  type KeyringOptions,
  type KeyringSnapshot,
} from "./keyring.js";
import { createKeyedLimiter } from "./limiter.js";
import { createVerifiedSessionRegistry, lineageFingerprintOfToken } from "./session.js";
import { buildSiwsMessage, nonceFromBytes, verifySiwsSignature, type SiwsFields } from "./siws.js";
import { mintToken, verifyToken, type RefusalClass, type TokenPrincipal, type VerifyResult } from "./token.js";
import { issuerSignerFromKeyringKey, mintRootToken, verifyUcanToken } from "./token-v2.js";

// What a refused call is recorded under: its tool name when it names one of the nineteen tools, `unknown` otherwise. A raw key
// from the wire is never echoed into the audit file, the log or the metrics.
export const TOOL_NAMES: readonly string[] = ["read", "list", "write", "edit", "exec", "run_code", "status", "retry", "checkpoint_create", "checkpoint_restore", "checkpoint_list", "rollback", "heal", "skills_list", "skills_read", "lessons_search", "lessons_read", "kb_search", "git"];
const UNKNOWN_TOOL = "unknown";

export interface CapabilityGateOptions {
  readonly stateDir: string;
  readonly policy: Policy;
  // Milliseconds. The daemon's clock; a test injects its own.
  readonly now: () => number;
  readonly logger: Logger;
  // Defaults to appendAudit. A test injects a failing one to prove the attach fails closed.
  readonly appendAudit?: typeof defaultAppendAudit;
  // Keyring test seams. The keyring clock defaults to the gate clock in whole seconds.
  readonly keyring?: KeyringOptions;
  // Randomness for rcap2 nonces and SIWS challenges. Defaults to the system CSPRNG; a test injects its own.
  readonly randomBytes?: (size: number) => Uint8Array;
  // Host-identity registry test seams (siws auth). The registry clock defaults to the gate clock in whole seconds.
  readonly registry?: HostIdentityRegistryOptions;
  // The capabilities the session's confinement phase in force is limited to (Realm 20, FF-C-5), or undefined when the session has no
  // overlay or its phase does not scope tools. Asked on every check, so a phase switch applies to the next call. A call that needs a
  // capability outside the list is refused like one the token does not carry; a call that needs none (status) is unaffected.
  readonly phaseTools?: (sessionId: string) => readonly string[] | undefined;
}

// The verified attribution of a call: the root token's host and kid, plus the final token's audience did when the
// token is rcap2 (the host's own did for a root token, a delegate's did at the end of a chain).
export interface CapabilityPrincipal extends TokenPrincipal {
  readonly did?: string;
}

export type CapabilityVerdict =
  | { readonly ok: true; readonly principal: CapabilityPrincipal }
  | { readonly ok: false; readonly tool: string; readonly causeCode?: ErrorCode };

// One attach under siws auth: first the address alone (a challenge comes back), then the address with the
// challenge's request id and the base64url signature over its exact message bytes (a token comes back).
export interface SiwsAttachStep {
  readonly address: string;
  readonly requestId?: string;
  readonly signature?: string;
}

export type CapabilityAttachResult =
  | { readonly token: string; readonly expiresAt: number }
  | { readonly challenge: { readonly message: string; readonly requestId: string } };

export interface CapabilityGate {
  // Mints a token for an admitted session, or, under siws auth, runs one step of the challenge (see the module
  // header). Throws POLICY_DENIED for a host outside HOST_IDS, an empty audit bound, or any failed SIWS step;
  // AUDIT_WRITE_FAILED when the attach line cannot be written, and the keyring's refusal when the keyring is unusable.
  attach(input: {
    readonly sessionId: string;
    readonly host: string;
    // The attaching client instance. Attaches that name none share one session record per (session, host).
    readonly client?: string;
    readonly siws?: SiwsAttachStep;
  }): CapabilityAttachResult;
  // Verifies the token of one tool request. Never throws.
  check(input: { readonly tool: unknown; readonly token: unknown; readonly sessionId: string }): CapabilityVerdict;
  // Ends the session's verified records (the daemon calls it when the session is destroyed). Never throws: a
  // session_end audit line that cannot be written is logged and dropped, as refusals are.
  close(sessionId: string): void;
}

// A SIWS challenge lives five minutes, matching the daemon's bounded memory for it.
const SIWS_CHALLENGE_TTL_SECONDS = 300;
const SIWS_CLOCK_SKEW_SECONDS = 60;
// At most this many challenges are outstanding at once; one per (session, host, client) replaces its predecessor.
// The per-(session, host) cap bounds what one pair can occupy: the client id is caller-supplied, so without it a
// caller could mint MAX_PENDING_CHALLENGES distinct ids for one pair and hold every slot for the TTL.
const MAX_PENDING_CHALLENGES = 64;
const MAX_PENDING_CHALLENGES_PER_PAIR = 16;
const NONCE_BYTES = 16;

// The gate for the policy, or undefined when the mode is off: nothing is minted, checked or logged then. Under enforce
// it creates the keyring now (see below).
export function createCapabilityGate(options: CapabilityGateOptions): CapabilityGate | undefined {
  const { stateDir, policy, now, logger } = options;
  const settings = capabilityPolicyOf(policy);
  if (settings.mode !== "enforce") {
    return undefined;
  }
  const write = options.appendAudit ?? defaultAppendAudit;
  const keyringOptions: KeyringOptions = { now: () => Math.floor(now() / 1000), ...options.keyring };
  const registryOptions: HostIdentityRegistryOptions = { now: () => Math.floor(now() / 1000), ...options.registry };
  const random = options.randomBytes ?? ((size: number): Uint8Array => cryptoRandomBytes(size));
  // Audit line bounds, one bucket per purpose, session and host, so refused calls never spend an attach's credit.
  const limiter = createKeyedLimiter(now);
  const held: { snapshot: KeyringSnapshot | undefined; dropped: number } = { snapshot: undefined, dropped: 0 };
  // Outstanding SIWS challenges, one per (session, host, client). Memory only: a daemon restart voids them all.
  const pending = new Map<string, { readonly fields: SiwsFields; readonly message: string }>();
  // The verified sessions (n2-2). Memory only, like the SIWS challenges: a daemon restart voids them all, and
  // a pair with no record refuses until an attach establishes it (see the module header).
  const sessions = createVerifiedSessionRegistry();

  // The keyring as it is now: the held snapshot while the file identity is unchanged, a fresh read when it changed. The
  // verify path never creates the file (a missing keyring refuses); the mint path creates it.
  const keyring = (create: boolean): KeyringSnapshot => {
    const identity = keyringIdentity(stateDir);
    const current = held.snapshot;
    if (
      identity !== null &&
      current !== undefined &&
      current.identity.ino === identity.ino &&
      current.identity.mtimeMs === identity.mtimeMs &&
      current.identity.size === identity.size
    ) {
      return current;
    }
    const read = identity === null ? undefined : readKeyring(stateDir, keyringOptions);
    if (read?.present === true) {
      held.snapshot = read.snapshot;
      return read.snapshot;
    }
    held.snapshot = undefined;
    if (!create) {
      throw makeRealmError("POLICY_DENIED");
    }
    held.snapshot = ensureKeyring(stateDir, keyringOptions);
    return held.snapshot;
  };

  // Counts a line the bound refused and logs the running count.
  const drop = (): void => {
    held.dropped += 1;
    logger.warn("capability.audit_dropped", { dropped: held.dropped });
  };

  // One capability audit line within the bound. A line over the bound is not written and counted; a line that cannot be
  // written is logged and dropped, because a refusal is never turned into a different answer by its own audit failure.
  const auditRefusal = (sessionId: string, tool: string, principal: CapabilityPrincipal | undefined): void => {
    if (!limiter.take(`refusal\u0000${sessionId}\u0000${principal?.host ?? ""}`)) {
      drop();
      return;
    }
    try {
      write(stateDir, {
        sessionId,
        tool,
        outcome: "POLICY_DENIED",
        ...(principal === undefined
          ? {}
          : { host: principal.host, kid: principal.kid, ...(principal.did === undefined ? {} : { did: principal.did }) }),
      });
    } catch {
      logger.warn("capability.audit_failed", { tool });
    }
  };

  const refuse = (
    sessionId: string,
    tool: string,
    refusal: RefusalClass | "keyring" | "session" | "session-expired" | "session-closed" | "phase",
    principal: CapabilityPrincipal | undefined,
  ): CapabilityVerdict => {
    logger.warn("capability.refused", { refusal, tool, sessionId });
    auditRefusal(sessionId, tool, principal);
    return refusal === "session" ? { ok: false, tool, causeCode: "CAPABILITY_SESSION_STALE" } : { ok: false, tool };
  };

  // Under enforce the keyring is created when the gate is built (the daemon start), once, so the first attach finds it
  // and the doctor can read it. A failure never stops the daemon and never lets a token be minted: every attach and every
  // verify is then refused (fail closed). The line carries the kid on success and nothing else on failure.
  try {
    logger.info("capability.keyring_ready", { kid: keyring(true).active });
  } catch {
    logger.error("capability.keyring_unavailable");
  }

  // Mints the session token in the policy format and writes the attach line. audienceDid is the SIWS-verified host
  // did; under label auth an rcap2 root is self-audienced to the issuer did (no host key exists to delegate from),
  // and no did is audited, because none was proven.
  const issue = (
    sessionId: string,
    hostId: HostId,
    audienceDid: string | undefined,
    clientId: string,
  ): { readonly token: string; readonly expiresAt: number } => {
    // An attach over the bound is refused: the attach line is the detection trail for a process that attaches as a host
    // it is not, so an attach that would leave no line is not granted.
    if (!limiter.take(`attach\u0000${sessionId}\u0000${hostId}`)) {
      drop();
      throw makeRealmError("POLICY_DENIED");
    }
    const snapshot = keyring(true);
    const key = snapshot.lookup(snapshot.active);
    if (key === undefined) {
      throw makeRealmError("POLICY_DENIED");
    }
    const iat = Math.floor(now() / 1000);
    const exp = iat + settings.ttlSeconds;
    const caps = profileFor(policy, hostId);
    const token =
      settings.format === "rcap2"
        ? mintRootToken(key, {
            aud: audienceDid ?? issuerSignerFromKeyringKey(key).did,
            sid: sessionId,
            host: hostId,
            kid: snapshot.active,
            caps,
            nonce: Uint8Array.from(random(NONCE_BYTES)),
            iat,
            nbf: iat,
            exp,
          })
        : mintToken(key, { kid: snapshot.active, sid: sessionId, host: hostId, caps, iat, exp });
    try {
      write(stateDir, {
        sessionId,
        tool: "capability.attach",
        outcome: "ok",
        host: hostId,
        kid: snapshot.active,
        ...(audienceDid === undefined ? {} : { did: audienceDid }),
      });
    } catch {
      throw makeRealmError("AUDIT_WRITE_FAILED");
    }
    const record = sessions.establish({
      sessionId,
      host: hostId,
      clientId,
      fingerprint: lineageFingerprintOfToken(token),
      kid: snapshot.active,
      ...(audienceDid === undefined ? {} : { did: audienceDid }),
      issuedAtSeconds: iat,
      expiresAtSeconds: exp,
    });
    logger.info(record.generation > 1 ? "capability.session_rekeyed" : "capability.session_established", {
      host: hostId,
      kid: snapshot.active,
      sessionId,
      generation: record.generation,
    });
    logger.info("capability.attached", { host: hostId, kid: snapshot.active, sessionId });
    return { token, expiresAt: exp };
  };

  // One SIWS step. Every failure is the same POLICY_DENIED on the wire; the internal class names the step that
  // failed for the daemon log and never reaches the client.
  const siwsStep = (sessionId: string, hostId: HostId, clientId: string, siws: SiwsAttachStep | undefined): CapabilityAttachResult => {
    const deny = (refusal: string): never => {
      logger.warn("capability.siws_refused", { refusal, host: hostId, sessionId });
      throw makeRealmError("POLICY_DENIED");
    };
    const step: SiwsAttachStep = siws ?? deny("siws-missing");
    const verifiedKey: Uint8Array = publicKeyOfSolanaAddress(step.address) ?? deny("siws-address");
    const pendingKey = `${sessionId}\u0000${hostId}\u0000${clientId}`;
    const nowSeconds = Math.floor(now() / 1000);
    if (step.requestId === undefined) {
      if (step.signature !== undefined) {
        deny("siws-challenge");
      }
      // Purge expired challenges before counting, so abandoned entries from dead client instances cannot
      // permanently exhaust the caps for this pair once their TTL has passed.
      for (const [staleKey, stale] of pending) {
        // The confirm step accepts nowSeconds == expirationSeconds (it refuses only nowSeconds > expiration),
        // so purge strictly past expiry to keep that boundary second confirmable.
        if (stale.fields.expirationSeconds < nowSeconds) {
          pending.delete(staleKey);
        }
      }
      if (pending.size >= MAX_PENDING_CHALLENGES && !pending.has(pendingKey)) {
        deny("siws-challenge");
      }
      const pairPrefix = `${sessionId}\u0000${hostId}\u0000`;
      let pairPending = 0;
      for (const key of pending.keys()) {
        if (key.startsWith(pairPrefix)) {
          pairPending += 1;
        }
      }
      if (pairPending >= MAX_PENDING_CHALLENGES_PER_PAIR && !pending.has(pendingKey)) {
        deny("siws-challenge");
      }
      const fields: SiwsFields = {
        address: step.address,
        nonce: nonceFromBytes(Uint8Array.from(random(NONCE_BYTES))),
        issuedAtSeconds: nowSeconds,
        expirationSeconds: nowSeconds + SIWS_CHALLENGE_TTL_SECONDS,
        notBeforeSeconds: nowSeconds,
        requestId: Buffer.from(random(NONCE_BYTES)).toString("base64url"),
        sessionId,
      };
      const message = buildSiwsMessage(fields);
      pending.set(pendingKey, { fields, message });
      return { challenge: { message, requestId: fields.requestId } };
    }
    // Single use: the challenge is spent by this attempt whatever its outcome.
    const challenge = pending.get(pendingKey);
    pending.delete(pendingKey);
    if (
      challenge === undefined ||
      challenge.fields.requestId !== step.requestId ||
      challenge.fields.address !== step.address ||
      step.signature === undefined ||
      nowSeconds > challenge.fields.expirationSeconds ||
      nowSeconds + SIWS_CLOCK_SKEW_SECONDS < challenge.fields.notBeforeSeconds
    ) {
      deny("siws-challenge");
    }
    const spent = challenge as { readonly fields: SiwsFields; readonly message: string };
    const signature = step.signature as string;
    if (!verifySiwsSignature(spent.message, signature, verifiedKey)) {
      deny("siws-signature");
    }
    const did = didKeyOf(verifiedKey);
    try {
      pinHostIdentity(stateDir, { host: hostId, address: step.address, did }, registryOptions);
    } catch {
      deny("siws-pin");
    }
    return issue(sessionId, hostId, did, clientId);
  };

  return {
    attach: ({ sessionId, host, client = "", siws }) => {
      // Defense in depth: the pending/limiter/registry keys join fields with \u0000, so a caller-chosen client
      // or session id containing it could collide buckets across pairs. The channel regex already refuses it;
      // the gate is a public interface taking arbitrary strings, so refuse it here too.
      if (client.includes("\u0000") || sessionId.includes("\u0000")) {
        throw makeRealmError("POLICY_DENIED");
      }
      const hostId: HostId | undefined = HOST_IDS.find((known) => known === host);
      if (hostId === undefined) {
        throw makeRealmError("POLICY_DENIED");
      }
      return settings.auth === "siws" ? siwsStep(sessionId, hostId, client, siws) : issue(sessionId, hostId, undefined, client);
    },

    check: ({ tool, token, sessionId }) => {
      const name = toolNameOf(tool);
      const needed = requiredCapability(tool);
      const neededCap = needed === "none" || needed === "unmapped" ? null : needed;
      const nowSeconds = Math.floor(now() / 1000);
      // The verified session (n2-2): a verified token authorises only while its lineage is a client's current
      // one. No record, a superseded record and an expired record all refuse with the internal class "session"
      // (see the module header for why no record refuses rather than adopts). The consultation is uniform
      // across tools, so mutations are gated on the live session exactly as reads are. Runs only on a token
      // that verified, so the cast is safe.
      const consultSession = (principal: CapabilityPrincipal): CapabilityVerdict => {
        const fingerprint = lineageFingerprintOfToken(token as string);
        const consult = sessions.consult(sessionId, principal.host, fingerprint, nowSeconds);
        if (consult.state === "current") {
          const phaseTools = options.phaseTools?.(sessionId);
          if (neededCap !== null && phaseTools !== undefined && !phaseTools.includes(neededCap)) {
            return refuse(sessionId, name, "phase", principal);
          }
          return { ok: true, principal };
        }
        // Only superseded/none carry CAPABILITY_SESSION_STALE (via "session"): an expired or closed matched
        // record is not retried, so a daemon-closed session is not replayed by a fresh attach.
        return refuse(
          sessionId,
          name,
          consult.state === "superseded" || consult.state === "none"
            ? "session"
            : consult.state === "expired"
              ? "session-expired"
              : "session-closed",
          principal,
        );
      };
      try {
        if (settings.format === "rcap2") {
          const verdict = verifyUcanToken(token, keyring(false).lookup, sessionId, neededCap, nowSeconds);
          if (verdict.ok) {
            return consultSession({ host: verdict.principal.host, kid: verdict.principal.kid, did: verdict.principal.did });
          }
          return refuse(sessionId, name, verdict.refusal, verdict.principal);
        }
        const verdict: VerifyResult = verifyToken(token, keyring(false).lookup, sessionId, neededCap, nowSeconds);
        if (verdict.ok) {
          return consultSession({ host: verdict.claims.host, kid: verdict.claims.kid });
        }
        return refuse(sessionId, name, verdict.refusal, verdict.principal);
      } catch {
        // An absent, unreadable or unsafe keyring refuses every verification: fail closed.
        return refuse(sessionId, name, "keyring", undefined);
      }
    },

    close: (sessionId) => {
      // Drop this session's audit-limiter buckets with its records, so a closed session leaves nothing behind.
      limiter.forgetPrefix(`attach\u0000${sessionId}\u0000`);
      limiter.forgetPrefix(`refusal\u0000${sessionId}\u0000`);
      const dropped = sessions.close(sessionId);
      if (dropped === 0) {
        return;
      }
      logger.info("capability.session_closed", { sessionId, dropped });
      try {
        write(stateDir, { sessionId, tool: "capability.session_end", outcome: "ok" });
      } catch {
        logger.warn("capability.audit_failed", { tool: "capability.session_end" });
      }
    },
  };
}

function toolNameOf(tool: unknown): string {
  if (typeof tool !== "object" || tool === null || Array.isArray(tool)) {
    return UNKNOWN_TOOL;
  }
  const names = Object.keys(tool);
  const only = names[0];
  return names.length === 1 && only !== undefined && TOOL_NAMES.includes(only) ? only : UNKNOWN_TOOL;
}
