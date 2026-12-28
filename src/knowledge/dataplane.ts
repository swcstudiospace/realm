// The substrate data plane gates (CF-REALM-01, 03, 05, 07, 09), over the substrate bridge client. Built only when the
// operator opted in (SubstrateConfig.dataplane); every gate then fails closed: a substrate that is down, refuses or
// answers nonsense stops the write, push or credential release. Path claims are the one advisory gate, as catalogued.
// The daemon sends paths, digests, and the new content of a write held for review. It never sends a secret value.

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { makeRealmError, RealmError } from "../core/errors.js";
import { newCorrelationId } from "../observe/ids.js";
import type { CompensatorRegistry } from "../effects/compensators.js";
import { createCompensation, type EffectOutcome } from "./compensation.js";
import { createDataplaneClient, recordOf as must, type DataplaneClient, type StoredRecord } from "./dataplane-client.js";
import type { SubstrateConfig } from "./substrate.js";

export interface AdmittedWrite {
  // The digest the write must still find, so an approval is never applied to a file changed since.
  readonly ifMatchSha256?: string;
  readonly warning: string | null;
  // Reports the write as made. Returns a warning when substrate could not be told: the next write reconciles it.
  readonly committed: () => Promise<string | null>;
}

export interface ExternalEffect {
  readonly callSeq: number;
  readonly effect: string;
  readonly state: string;
  readonly compensator: string | null;
}

export interface PushDetail {
  // host/repository, never a URL with credentials.
  readonly remote: string;
  readonly ref: string;
  // The commit the remote ref held before (all zeros when it did not exist) and the one pushed.
  readonly before: string;
  readonly after: string;
}

export interface JournalledPush {
  // Records that the push left the remote as it was, so nothing is to be undone.
  unchanged(): Promise<void>;
}

export interface DataplaneGate {
  // Throws POLICY_DENIED (refused or held for review) or LOCK_CONFLICT (another crew member holds the path).
  admitWrite(path: string, currentSha256: string | null, content: string): Promise<AdmittedWrite>;
  // Journals a push before it runs: an effect outside the workspace, undone only by a registered compensator.
  journalPush(callSeq: number, push: PushDetail): Promise<JournalledPush>;
  // The journalled effects a rollback to toSeq cannot silently pass.
  externalEffects(toSeq: number): Promise<readonly ExternalEffect[]>;
  // Runs the registered compensators of the effects an executed rollback to toSeq reaches.
  compensateEffects(toSeq: number): Promise<readonly EffectOutcome[]>;
  // Finishes compensations a crash or an operator retry left in flight.
  resumeCompensations(): Promise<void>;
  // One single-use lease per credential release; throws unless substrate issued and redeemed it.
  leaseSecret(secretName: string, audience: string): Promise<void>;
  // Tells substrate the session ended, which releases its claims and leases. Never throws.
  close(): Promise<void>;
}

export interface DataplaneGateOptions {
  readonly config: SubstrateConfig;
  readonly sessionId: string;
  // The crew this session belongs to, or undefined. Read at each write.
  readonly crewId?: () => string | undefined;
  // The compensators of the external effect journal. A push is journalled reversible only when one is registered.
  readonly compensators: CompensatorRegistry;
}

// The before digest of a file the write creates.
const ABSENT = "0".repeat(64);
const REVIEW_DIFF_MAX_CHARS = 64_000;
// The most ended claim generations one write walks past; the next write continues from there.
const CLAIM_GENERATIONS = 16;
// The most earlier requests for one change (lapsed, stale or applied) a new one follows.
const HELD_GENERATIONS = 1000;
const PUSH_COMPENSATOR = "git-push";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function under(path: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => prefix === "" || path === prefix || path.startsWith(`${prefix}/`));
}

// Releases every path a crew member holds: its turn is over, and the next member must not wait out the claim.
export async function releaseCrewClaims(client: DataplaneClient, crewId: string, sessionId: string): Promise<void> {
  for (const record of await client.list("CF-REALM-07", { state: "claimed", keyPrefix: `${crewId}:` })) {
    if (record.data["member"] === sessionId) {
      must(await client.act("CF-REALM-07", record.key, "release"));
    }
  }
}

export function createDataplaneGate(options: DataplaneGateOptions): DataplaneGate {
  const { config, sessionId } = options;
  // Request ordinals must not repeat across daemon restarts.
  let ordinal = Date.now();

  const client = createDataplaneClient(config);
  const compensators = options.compensators;
  const compensation = createCompensation(client, compensators, sessionId);

  // What the policy epochs in force say about this session's writes.
  async function confinement(path: string): Promise<{ readonly reviewPaths: readonly string[] }> {
    const reply = await client.query("CF-REALM-03", "admits", { sessionId });
    const result = reply.result;
    if (!reply.ok || !isRecord(result) || result["writes"] !== true) {
      throw makeRealmError("POLICY_DENIED");
    }
    const writePaths = strings(result["writePaths"]);
    if (writePaths.length > 0 && !under(path, writePaths)) {
      throw makeRealmError("POLICY_DENIED");
    }
    return { reviewPaths: strings(result["reviewPaths"]) };
  }

  // The generation each path was last claimed under, so ended claims are walked once.
  const generations = new Map<string, number>();

  // Claims the path for a crew member and returns a warning when claims cannot be had.
  async function claim(crewId: string, path: string): Promise<string | null> {
    const warning = "crew path claims are unavailable: another member may be writing this path";
    const id = `${crewId}\0${path}`;
    const first = generations.get(id) ?? 0;
    try {
      for (let generation = first; generation < first + CLAIM_GENERATIONS; generation += 1) {
        generations.set(id, generation);
        const reply = await client.create("CF-REALM-07", { crewId, member: sessionId, pathPrefix: path, mode: "write", generation });
        if (!reply.ok) {
          if (reply.code === "dataplane.unavailable") {
            return warning;
          }
          // Substrate decided against this claim (a deadlock, say): the holder keeps the path.
          throw makeRealmError("LOCK_CONFLICT");
        }
        const made = must(reply);
        const state = (await client.get("CF-REALM-07", made.key))?.state ?? made.state;
        if (state === "claimed") {
          await client.emit(sessionId, "note", "path claim renewed", { action: "realm.intent.renewed", intent: made.key });
          return null;
        }
        if (state === "waiting") {
          throw makeRealmError("LOCK_CONFLICT");
        }
      }
      // Every generation tried has ended: nothing proves the path free.
      generations.set(id, first + CLAIM_GENERATIONS);
      throw makeRealmError("LOCK_CONFLICT");
    } catch (error: unknown) {
      if (error instanceof RealmError && error.code === "LOCK_CONFLICT") {
        throw error;
      }
      return warning;
    }
  }

  // The record that decides this exact change now: a request that lapsed, went stale or was already applied is followed
  // by a new one; a declined change stays declined.
  async function requestReview(path: string, before: string, after: string, content: string): Promise<StoredRecord> {
    for (let generation = 0; generation < HELD_GENERATIONS; generation += 1) {
      const held = must(
        await client.create("CF-REALM-01", {
          sessionId,
          path,
          beforeDigest: before,
          afterDigest: after,
          rule: "policy review path",
          diff: content.slice(0, REVIEW_DIFF_MAX_CHARS),
          generation,
          ...(config.writerSurface === undefined ? {} : { writerSurface: config.writerSurface }),
        }),
      );
      const ended = held.state === "applied" || held.state === "stale" || (held.state === "rejected" && held.data["decidedBy"] === null);
      if (!ended) {
        return held;
      }
    }
    throw makeRealmError("POLICY_DENIED");
  }

  // Held mutation review: the write proceeds only once a record for exactly this change is approved.
  async function review(path: string, currentSha256: string | null, content: string, warning: string | null): Promise<AdmittedWrite> {
    const before = currentSha256 ?? ABSENT;
    const after = createHash("sha256").update(content, "utf8").digest("hex");
    const reply = await client.query("CF-REALM-01", "approved", { sessionId });
    if (!reply.ok || !Array.isArray(reply.result)) {
      throw makeRealmError("POLICY_DENIED");
    }
    // Approvals of this path a restart or another writer left behind: found already applied, or gone stale.
    for (const record of reply.result as readonly Pick<StoredRecord, "key" | "data">[]) {
      if (record.data["path"] !== path) {
        continue;
      }
      if (record.data["afterDigest"] === before) {
        await client.act("CF-REALM-01", record.key, "apply", { observedDigest: before });
      } else if (record.data["beforeDigest"] !== before) {
        await client.act("CF-REALM-01", record.key, "markStale", { observedDigest: before });
      }
    }
    if (before === after) {
      return { warning, committed: () => Promise.resolve(null) };
    }
    const held = await requestReview(path, before, after, content);
    if (held.state !== "approved") {
      throw makeRealmError("POLICY_DENIED");
    }
    return {
      ...(currentSha256 === null ? {} : { ifMatchSha256: currentSha256 }),
      warning,
      committed: async () => {
        try {
          must(await client.act("CF-REALM-01", held.key, "apply", { observedDigest: after }));
          return null;
        } catch {
          return "the approved write was made but substrate could not record it";
        }
      },
    };
  }

  return {
    async admitWrite(path, currentSha256, content) {
      const relPath = posix.normalize(path);
      const { reviewPaths } = await confinement(relPath);
      const crewId = options.crewId?.();
      const warning = crewId === undefined ? null : await claim(crewId, relPath);
      if (!under(relPath, reviewPaths)) {
        return { warning, committed: () => Promise.resolve(null) };
      }
      return review(relPath, currentSha256, content, warning);
    },
    async journalPush(callSeq, push) {
      const effect = `git push ${push.remote} ${push.ref} ${push.before}..${push.after}`;
      const made = must(
        await client.create("CF-REALM-09", {
          sessionId,
          callSeq,
          effect,
          effectDigest: createHash("sha256").update(`${effect} ${newCorrelationId()}`).digest("hex"),
          compensator: compensators.find(PUSH_COMPENSATOR) === undefined ? null : PUSH_COMPENSATOR,
        }),
      );
      return {
        unchanged: async () => {
          must(await client.act("CF-REALM-09", made.key, "void", { why: "the push left the remote as it was" }));
        },
      };
    },
    async externalEffects(toSeq) {
      const reply = await client.query("CF-REALM-09", "plan", { sessionId, toSeq });
      const result = reply.result;
      if (!reply.ok || !isRecord(result) || !Array.isArray(result["effects"])) {
        throw makeRealmError("REALM_NOT_ACTIVE", "MCP_INPUT_FAILED");
      }
      return result["effects"] as readonly ExternalEffect[];
    },
    compensateEffects: (toSeq) => compensation.compensate(toSeq),
    resumeCompensations: () => compensation.resume(),
    async leaseSecret(secretName, audience) {
      ordinal += 1;
      const made = must(await client.create("CF-REALM-05", { sessionId, secretName, audience, maxUses: 1, ttlSeconds: 60, ordinal }));
      const issued = await client.act("CF-REALM-05", made.key, "issue");
      if (!issued.ok) {
        await client.act("CF-REALM-05", made.key, "refuse");
      }
      must(issued);
      must(await client.act("CF-REALM-05", made.key, "redeem", { useId: newCorrelationId() }));
    },
    async close() {
      try {
        await client.emit(sessionId, "session.end", "realm session ended", {});
      } catch {
        // Claims and leases lapse on their own deadlines.
      }
    },
  };
}
