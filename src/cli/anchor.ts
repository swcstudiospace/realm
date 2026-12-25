// realm anchor (H1; Phase 92 keypair): prints, or with --publish sends, the Merkle root of one
// session's audit log. The default is a dry run that makes no network call. Publishing signs with
// the operator key file when the entry edge names one (REALM_ANCHOR_KEY_FILE), and otherwise
// with the daemon-generated keypair under <stateDir>/anchor (src/audit/anchor-key.ts), whose
// records are pseudonymized v3. `realm anchor key --pubkey` load-or-generates that keypair and
// prints its public key (the devnet airdrop source); key material is never printed. Publishing
// refuses any endpoint whose genesis hash is not devnet's, and sends only the record.

import { Buffer } from "node:buffer";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AnchorError,
  buildAnchorRecord,
  DEVNET_GENESIS_HASH,
  encodeMemo,
  loadAnchorKey,
  publishAnchor,
  splitAuditLines,
  type AnchorRecord,
  type AnchorRpc,
  type Ed25519Signer,
} from "../audit/anchor.js";
import {
  anchorKeypairExists,
  loadDaemonAnchorKey,
  loadOrGenerateAnchorKey,
  pseudonymForSession,
} from "../audit/anchor-key.js";
import { isSessionId } from "../session/paths.js";

const DEFAULT_ANCHOR_RPC_URL = "https://api.devnet.solana.com";

export interface AnchorArgs {
  readonly sessionId: string;
  readonly publish: boolean;
  readonly rpcUrl: string | undefined;
}

export interface AnchorRunDeps {
  readonly stateDir: string;
  readonly keyFile: string | undefined;
  readonly createRpc: (url: string) => AnchorRpc;
  readonly now: () => Date;
  // Reads the audit log's bytes; defaults to readFileSync. A seam so a read failure can be exercised as root.
  readonly readAuditFile?: (path: string) => Uint8Array;
}

export interface AnchorRunResult {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
}

// Accepts --session <id> (required), --publish (flag) and --rpc <url>, each at most once, in any order.
export function parseAnchorArgs(args: readonly string[]): AnchorArgs | undefined {
  let sessionId: string | undefined;
  let publish = false;
  let rpcUrl: string | undefined;
  let index = 0;
  while (index < args.length) {
    const flag = args[index];
    const value = args[index + 1];
    if (flag === "--publish" && !publish) {
      publish = true;
      index += 1;
    } else if (flag === "--session" && sessionId === undefined && value !== undefined) {
      sessionId = value;
      index += 2;
    } else if (flag === "--rpc" && rpcUrl === undefined && value !== undefined) {
      rpcUrl = value;
      index += 2;
    } else {
      return undefined;
    }
  }
  if (sessionId === undefined || !isSessionId(sessionId)) {
    return undefined;
  }
  return { sessionId, publish, rpcUrl };
}

// The graph binding recorded on the session record, when the session is bound. An absent or unreadable record,
// or a record with no graphId, means unbound (v1). A present but non-string graphId is SCHEMA_INVALID; a string
// graphId is shape-checked by buildAnchorRecord, so a bad shape fails before anything is published.
function graphIdOfSession(stateDir: string, sessionId: string): string | undefined {
  const file = join(stateDir, "sessions", `${sessionId}.json`);
  if (!existsSync(file)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const graphId = (parsed as Record<string, unknown>)["graphId"];
  if (graphId === undefined) {
    return undefined;
  }
  if (typeof graphId !== "string") {
    throw new AnchorError(`session record for session ${sessionId} has a non-string graph id`, "SCHEMA_INVALID");
  }
  return graphId;
}

// Reads the session's audit log and builds its anchor record. A missing, unreadable or empty log is an AnchorError;
// a filesystem failure is reported with a fixed message so no host path reaches the CLI output.
function recordOfAuditLog(
  sessionId: string,
  stateDir: string,
  now: Date,
  readAuditFile: (path: string) => Uint8Array,
  // When supplied, the record is v3 (pseudonym, no sessionId/graphId on-chain).
  pseudonym?: string,
): { record: AnchorRecord; memo: string } {
  const file = join(stateDir, "audit", `${sessionId}.jsonl`);
  if (!existsSync(file)) {
    throw new AnchorError(`no audit log exists for session ${sessionId}`, "SCHEMA_INVALID");
  }
  let regular: boolean;
  try {
    regular = lstatSync(file).isFile();
  } catch {
    throw new AnchorError(`audit log for session ${sessionId} could not be inspected`, "SCHEMA_INVALID");
  }
  if (!regular) {
    throw new AnchorError(`audit log for session ${sessionId} is not a regular file`, "PATH_ESCAPE");
  }
  let bytes: Uint8Array;
  try {
    bytes = readAuditFile(file);
  } catch {
    throw new AnchorError(`audit log for session ${sessionId} could not be read`, "SCHEMA_INVALID");
  }
  const lines = splitAuditLines(bytes);
  if (lines.length === 0) {
    throw new AnchorError(`audit log for session ${sessionId} has no lines`, "SCHEMA_INVALID");
  }
  const graphId = pseudonym === undefined ? graphIdOfSession(stateDir, sessionId) : undefined;
  const record = buildAnchorRecord({ sessionId, lines, createdAt: now, graphId, pseudonym });
  return { record, memo: encodeMemo(record) };
}

export async function runAnchor(args: AnchorArgs, deps: AnchorRunDeps): Promise<AnchorRunResult> {
  try {
    // Signer source, decided before the record is built so a dry run previews the exact memo a
    // publish would send: an operator key file (deps.keyFile, the entry edge's
    // REALM_ANCHOR_KEY_FILE) keeps the legacy v1/v2 record; otherwise the daemon keypair under
    // the state directory, when one exists, signs a pseudonymized v3 record.
    const daemonKey = deps.keyFile === undefined && anchorKeypairExists(deps.stateDir);
    const pseudonym = daemonKey ? pseudonymForSession(deps.stateDir, args.sessionId) : undefined;
    const { record, memo } = recordOfAuditLog(
      args.sessionId,
      deps.stateDir,
      deps.now(),
      deps.readAuditFile ?? ((path) => readFileSync(path)),
      pseudonym,
    );
    if (!args.publish) {
      const out = { mode: "dry-run", record, memo, memoBytes: Buffer.byteLength(memo, "utf8") };
      return { exitCode: 0, stdout: `${JSON.stringify(out)}\n`, stderr: "" };
    }
    let signer: Ed25519Signer;
    if (deps.keyFile !== undefined) {
      signer = loadAnchorKey({ keyFile: deps.keyFile, stateDir: deps.stateDir });
    } else if (daemonKey) {
      signer = loadDaemonAnchorKey(deps.stateDir).signer;
    } else {
      throw new AnchorError(
        "no anchor key is configured; run realm anchor key --pubkey to create the daemon keypair and fund its pubkey with devnet SOL, or set REALM_ANCHOR_KEY_FILE",
        "POLICY_DENIED",
      );
    }
    const rpc = deps.createRpc(args.rpcUrl ?? DEFAULT_ANCHOR_RPC_URL);
    const { signature } = await publishAnchor({
      rpc,
      signer,
      record,
      expectedGenesisHash: DEVNET_GENESIS_HASH,
    });
    const out = {
      mode: "published",
      cluster: "devnet",
      signature,
      explorer: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
      record,
    };
    return { exitCode: 0, stdout: `${JSON.stringify(out)}\n`, stderr: "" };
  } catch (error) {
    if (error instanceof AnchorError) {
      return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm anchor: ${error.message} (${error.code})\n` };
    }
    throw error;
  }
}

// Accepts exactly `key --pubkey`. Undefined for any other shape (usage, exit 2 at the caller).
export function parseAnchorKeyArgs(words: readonly string[]): { readonly pubkey: true } | undefined {
  return words.length === 2 && words[0] === "key" && words[1] === "--pubkey" ? { pubkey: true } : undefined;
}

// `realm anchor key --pubkey`: load-or-generate the daemon keypair under the state directory
// and print its public key — the airdrop source. `generated` says whether this call created
// the keypair. Output shape: one JSON line {mode:"key", publicKey, keyFile, generated}. The
// private key is never printed. A corrupt or perm-wrong existing keypair refuses (exit 1).
export function runAnchorKey(deps: { readonly stateDir: string }): AnchorRunResult {
  try {
    const material = loadOrGenerateAnchorKey(deps.stateDir);
    const out = { mode: "key", publicKey: material.publicKey, keyFile: material.keyFile, generated: material.generated };
    return { exitCode: 0, stdout: `${JSON.stringify(out)}\n`, stderr: "" };
  } catch (error) {
    if (error instanceof AnchorError) {
      return { exitCode: 1, stdout: `${error.code}\n`, stderr: `realm anchor key: ${error.message} (${error.code})\n` };
    }
    throw error;
  }
}
