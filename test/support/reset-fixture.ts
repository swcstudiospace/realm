// Shared fixtures of the Great-Reset tests (Realm 20, E18): a world of real workspaces and one real state directory, and a
// fake driver behind the reset's ports. The checkpoint library, the lineage, the audit log and the journal are real; the
// driver stands for the daemon (stop, start, status), the configuration facts and the preflight service, and records every
// call so a test can say what the reset did and did not touch.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { appendAudit } from "../../src/audit/log.js";
import { issueBindingReceipt, type BindingReceipt } from "../../src/core/binding-receipt.js";
import { TEST_AUTHORITY, TEST_INSTANCE, TEST_SIGNER } from "./receipt-keys.js";
import { makeRealmError, type ErrorCode } from "../../src/core/errors.js";
import type { ScratchItem } from "../../src/core/reset-contract.js";
import { bindRoot } from "../../src/fs/root.js";
import { sessionIdOfWorkspace } from "../../src/session/paths.js";
import { libraryCheckpointOps, type ResetDeps, type ResetPorts } from "../../src/session/reset.js";
import type { ResetFacts } from "../../src/session/reset-inventory.js";
import { writeWorkspaceEntry, type WorkspaceEntry } from "../../src/session/workspace-registry.js";

export const IMAGE = `registry.example.com/realm/workload@sha256:${"1".repeat(64)}`;
export const POLICY_SHA = "2".repeat(64);
export const FIXED_NOW = new Date("2026-12-19T10:00:00.000Z");
export const clock = (): Date => FIXED_NOW;

export interface SessionFixture {
  readonly ws: string;
  readonly entry: WorkspaceEntry;
  readonly sessionId: string;
}

export interface World {
  readonly base: string;
  readonly state: string;
  readonly sessions: readonly SessionFixture[];
}

// One state directory and one workspace per name, each with three files, outside the state directory.
export function makeWorld(t: TestContext, names: readonly string[] = ["app"]): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "realm-reset-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const state = join(base, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const sessions = names.map((name) => {
    const ws = join(base, "ws", name);
    mkdirSync(join(ws, "sub"), { recursive: true });
    writeFileSync(join(ws, "a.txt"), `alpha ${name}`);
    writeFileSync(join(ws, "sub", "b.txt"), `beta ${name}`);
    writeFileSync(join(ws, "data.bin"), Buffer.from([0, 1, 2, 3, 255]));
    const entry = writeWorkspaceEntry(state, bindRoot(ws), sessionIdOfWorkspace(ws));
    return { ws, entry, sessionId: entry.sessionId };
  });
  return { base, state, sessions };
}

// The first session of a world.
export function first(world: World): SessionFixture {
  const session = world.sessions[0];
  if (session === undefined) {
    throw new Error("the world has no session");
  }
  return session;
}

// Every file and directory of a tree with its mode and content, in path order: equal trees are byte-identical trees.
export function readTree(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, prefix)).sort()) {
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const info = statSync(join(root, rel));
    const mode = (info.mode & 0o777).toString(8);
    if (info.isDirectory()) {
      out.push(`${rel}/ ${mode}`, ...readTree(root, rel));
    } else {
      out.push(`${rel} ${mode} ${readFileSync(join(root, rel)).toString("hex")}`);
    }
  }
  return out;
}

// A few chained audit lines for a session, so its audit chain has a head to preserve.
export function seedAudit(state: string, sessionId: string, lines = 3): void {
  for (let index = 0; index < lines; index += 1) {
    appendAudit(state, { sessionId, tool: "write", outcome: "ok" });
  }
}

export type DriverOp = "stop" | "start" | "snapshot" | "restore" | "issue" | "live";

// The fake driver. `active` is the sandbox state per session. `fail` makes the nth call of an operation reject with a
// catalogue code (every call with `always`); `hang` makes it never settle. `onStart` runs at the start of every sandbox
// start with the count of starts so far, which is where a test lets the "fresh sandbox" damage the workspace.
export class FakeDriver {
  readonly calls: string[] = [];
  readonly active = new Map<string, boolean>();
  // The binding receipts the driver issued, and their digests.
  readonly issued: BindingReceipt[] = [];
  readonly receipts: string[] = [];
  scratch: readonly ScratchItem[] = [];
  facts: ResetFacts = { policySha256: POLICY_SHA, image: IMAGE };
  startedImage = IMAGE;
  scratchError: ErrorCode | undefined;
  onStart: ((count: number) => void) | undefined;
  readonly #failures = new Map<DriverOp, { readonly code: ErrorCode; readonly nth: number; readonly always: boolean }>();
  readonly #hangs = new Set<string>();
  readonly #counts = new Map<DriverOp, number>();

  constructor(running: readonly string[] = []) {
    for (const id of running) {
      this.active.set(id, true);
    }
  }

  fail(op: DriverOp, code: ErrorCode, nth = 1): void {
    this.#failures.set(op, { code, nth, always: false });
  }

  failAlways(op: DriverOp, code: ErrorCode): void {
    this.#failures.set(op, { code, nth: 0, always: true });
  }

  clearFailures(): void {
    this.#failures.clear();
  }

  hang(op: DriverOp, nth = 1): void {
    this.#hangs.add(`${op}:${String(nth)}`);
  }

  count(op: DriverOp): number {
    return this.#counts.get(op) ?? 0;
  }

  // The calls that change something: everything but the reads.
  mutations(): string[] {
    return this.calls.filter((call) => !call.startsWith("read:"));
  }

  async #enter(op: DriverOp, detail: string): Promise<void> {
    const count = this.count(op) + 1;
    this.#counts.set(op, count);
    this.calls.push(detail);
    const failure = this.#failures.get(op);
    if (failure !== undefined && (failure.always || failure.nth === count)) {
      throw makeRealmError(failure.code);
    }
    if (this.#hangs.has(`${op}:${String(count)}`)) {
      await new Promise<never>(() => undefined);
    }
  }

  ports(scope: { readonly stateRoot: string; readonly entry: WorkspaceEntry }): ResetPorts {
    const sandboxRunning = (sessionId: string): boolean => this.active.get(sessionId) === true;
    const library = libraryCheckpointOps({ stateRoot: scope.stateRoot, entry: scope.entry, sandboxRunning });
    return {
      sandboxActive: (sessionId) => {
        this.calls.push(`read:active:${sessionId}`);
        return Promise.resolve(sandboxRunning(sessionId));
      },
      stopSandbox: async (sessionId) => {
        await this.#enter("stop", `stop:${sessionId}`);
        this.active.set(sessionId, false);
      },
      startSandbox: async (sessionId) => {
        this.onStart?.(this.count("start") + 1);
        await this.#enter("start", `start:${sessionId}`);
        this.active.set(sessionId, true);
        return { imageDigest: this.startedImage };
      },
      readFacts: () => {
        this.calls.push("read:facts");
        return Promise.resolve(this.facts);
      },
      readScratch: (sessionId) => {
        this.calls.push(`read:scratch:${sessionId}`);
        return this.scratchError === undefined ? Promise.resolve(this.scratch) : Promise.reject(makeRealmError(this.scratchError));
      },
      bindingReachable: (sessionId) => {
        this.calls.push(`read:binding:${sessionId}`);
        return Promise.resolve(true);
      },
      issueBindingReceipt: async (workspaceRoot, sessionId) => {
        await this.#enter("issue", `issue:${sessionId}`);
        const receipt = issueBindingReceipt({
          workspace: workspaceRoot,
          sessionId,
          host: "muse-ssh",
          checks: [
            { id: "daemon-session-active", outcome: "pass" },
            { id: "designated-broker-live", outcome: "pass" },
          ],
          issuedAt: FIXED_NOW,
          instance: TEST_INSTANCE,
          signer: TEST_SIGNER,
        });
        this.issued.push(receipt);
        this.receipts.push(receipt.digest);
        return receipt;
      },
      bindingPresentation: async (receipt) => {
        await this.#enter("live", `live:${receipt.sessionId}`);
        return { live: sandboxRunning(receipt.sessionId), authority: TEST_AUTHORITY };
      },
      checkpoints: {
        snapshot: async (label) => {
          await this.#enter("snapshot", `snapshot:${label}`);
          return library.snapshot(label);
        },
        restore: async (checkpointId) => {
          await this.#enter("restore", `restore:${checkpointId}`);
          await library.restore(checkpointId);
        },
      },
    };
  }

  deps(scope: { readonly state: string; readonly entry: WorkspaceEntry }, extra: Partial<ResetDeps> = {}): ResetDeps {
    return {
      stateRoot: scope.state,
      entry: scope.entry,
      ports: this.ports({ stateRoot: scope.state, entry: scope.entry }),
      now: clock,
      ...extra,
    };
  }
}
