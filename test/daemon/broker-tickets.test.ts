// The single-use ticket layer of the credential broker (FF-C-7). The inner broker is a recording fake, so the cases pin what the
// layer itself guarantees: a request is answered with a ticket and never a credential, the credential is released once and only
// to the capability, host and path the ticket was issued for, inside its window, while the session is active.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AuditEntryInput } from "../../src/audit/log.js";
import { makeRealmError, RealmError } from "../../src/core/errors.js";
import type { State } from "../../src/core/states.js";
import type { BrokerGrant, BrokerRequester } from "../../src/daemon/broker-core.js";
import { createTicketBroker, TICKET_PATTERN } from "../../src/daemon/broker-tickets.js";

type TicketBroker = ReturnType<typeof createTicketBroker>;
interface BrokerTicket {
  readonly ticket: string;
  readonly expiresAtMs: number;
}

const TOKEN = "ghp_" + "TICKETSECRETTOKEN" + "0123456789abcdef";
const NOW = 1_800_000_000_000;
const REPO = { host: "github.com", path: "acme/widgets.git" } as const;

interface Rig {
  readonly tickets: TicketBroker;
  readonly inner: unknown[];
  readonly audits: AuditEntryInput[];
  readonly clock: { mono: number };
  readonly session: { state: State; fenced: boolean };
}

function rig(refuse: (raw: unknown) => boolean = () => false): Rig {
  const inner: unknown[] = [];
  const audits: AuditEntryInput[] = [];
  const clock = { mono: 1_000 };
  const session: { state: State; fenced: boolean } = { state: "active", fenced: false };
  const broker: BrokerRequester = {
    request: (raw) => {
      inner.push(raw);
      if (refuse(raw)) {
        return Promise.reject(makeRealmError("POLICY_DENIED"));
      }
      const grant: BrokerGrant = { username: "x-access-token", password: TOKEN, expiresAtMs: NOW + 90_000 };
      return Promise.resolve(grant);
    },
  };
  const tickets = createTicketBroker({
    sessionId: "sess-tickets",
    stateDir: "/unused",
    broker,
    readState: () => session.state,
    nowMs: () => NOW,
    monotonicMs: () => clock.mono,
    fenceGate: () => {
      if (session.fenced) {
        throw makeRealmError("SESSION_FENCED");
      }
    },
    audit: (_dir, input) => {
      audits.push(input);
    },
  });
  return { tickets, inner, audits, clock, session };
}

async function issued(r: Rig, frame: Record<string, string> = REPO): Promise<BrokerTicket> {
  const answer = await r.tickets.request(frame);
  assert.ok("ticket" in answer, "a request is answered with a ticket");
  return answer;
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    assert.ok(error instanceof RealmError);
    return error.code;
  }
  return "granted";
}

void test("a request is answered with a ticket and its expiry only: the credential is not in the answer", async () => {
  const r = rig();
  const answer = await issued(r);
  assert.match(answer.ticket, TICKET_PATTERN);
  assert.equal(answer.expiresAtMs, NOW + 10_000);
  assert.deepEqual(Object.keys(answer).sort(), ["expiresAtMs", "ticket"]);
  assert.equal(JSON.stringify(answer).includes(TOKEN), false);
  assert.equal(r.inner.length, 1, "the broker decided once, at issue");
});

void test("the ticket is redeemed once for the same repository, and the second use is refused", async () => {
  const r = rig();
  const { ticket } = await issued(r);
  const grant = await r.tickets.request({ ...REPO, ticket });
  assert.deepEqual(grant, { username: "x-access-token", password: TOKEN, expiresAtMs: NOW + 90_000 });
  assert.equal(await code(r.tickets.request({ ...REPO, ticket })), "POLICY_DENIED");
  assert.equal(r.inner.length, 1, "a redeem never reaches the broker");
});

void test("a ticket presented for another repository, host or capability is refused and is spent", async () => {
  for (const other of [
    { host: "github.com", path: "acme/other.git" },
    { host: "gitlab.com", path: "acme/widgets.git" },
    { host: "github.com", path: "acme/widgets.git", capability: "npm" },
  ]) {
    const r = rig();
    const { ticket } = await issued(r);
    assert.equal(await code(r.tickets.request({ ...other, ticket })), "POLICY_DENIED", JSON.stringify(other));
    assert.equal(await code(r.tickets.request({ ...REPO, ticket })), "POLICY_DENIED", "the mismatched presentation spent the ticket");
  }
});

void test("a ticket is refused after its window, and a ticket still inside it is not", async () => {
  const r = rig();
  const early = await issued(r);
  const late = await issued(r);
  r.clock.mono += 9_999;
  assert.equal(await code(r.tickets.request({ ...REPO, ticket: early.ticket })), "granted");
  r.clock.mono += 1;
  assert.equal(await code(r.tickets.request({ ...REPO, ticket: late.ticket })), "POLICY_DENIED");
});

void test("a ticket is refused when the session is no longer active, fenced, or revoked", async () => {
  const stopped = rig();
  const a = await issued(stopped);
  stopped.session.state = "stopping";
  assert.equal(await code(stopped.tickets.request({ ...REPO, ticket: a.ticket })), "REALM_NOT_ACTIVE");

  const fenced = rig();
  const b = await issued(fenced);
  fenced.session.fenced = true;
  assert.equal(await code(fenced.tickets.request({ ...REPO, ticket: b.ticket })), "SESSION_FENCED");

  const revoked = rig();
  const c = await issued(revoked);
  revoked.tickets.revokeAll();
  assert.equal(await code(revoked.tickets.request({ ...REPO, ticket: c.ticket })), "POLICY_DENIED");
});

void test("a ticket that was never issued, or is not shaped like one, is refused", async () => {
  const r = rig();
  assert.equal(await code(r.tickets.request({ ...REPO, ticket: "rbt1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })), "POLICY_DENIED");
  assert.equal(await code(r.tickets.request({ ...REPO, ticket: "not-a-ticket" })), "SCHEMA_INVALID");
  assert.equal(await code(r.tickets.request({ ...REPO, ticket: 7 })), "SCHEMA_INVALID");
  assert.equal(await code(r.tickets.request({ ...REPO, extra: "x" })), "SCHEMA_INVALID");
  assert.equal(await code(r.tickets.request("host")), "SCHEMA_INVALID");
  assert.equal(r.inner.length, 0);
});

void test("a request the broker refuses is refused unchanged and holds nothing", async () => {
  const r = rig(() => true);
  assert.equal(await code(r.tickets.request(REPO)), "POLICY_DENIED");
  assert.equal(await code(r.tickets.request({ ...REPO, ticket: "rbt1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" })), "POLICY_DENIED");
});

void test("at most sixteen tickets are live, the seventeenth request is refused before the broker is asked, and expiry frees a slot", async () => {
  const r = rig();
  for (let n = 0; n < 16; n += 1) {
    await issued(r);
  }
  assert.equal(await code(r.tickets.request(REPO)), "POLICY_DENIED");
  assert.equal(r.inner.length, 16);
  r.clock.mono += 10_000;
  await issued(r);
  assert.equal(r.inner.length, 17);
});

void test("every presentation is an admission and a result audit line that carry the outcome and never the ticket or the credential", async () => {
  const r = rig();
  const { ticket } = await issued(r);
  await r.tickets.request({ ...REPO, ticket });
  await code(r.tickets.request({ ...REPO, ticket }));
  assert.deepEqual(
    r.audits.map((line) => [line.tool, line.phase, line.outcome, line.path]),
    [
      ["broker.ticket", "admission", "ok", "github.com/acme/widgets.git"],
      ["broker.ticket", "result", "ok", "github.com/acme/widgets.git"],
      ["broker.ticket", "admission", "ok", "github.com/acme/widgets.git"],
      ["broker.ticket", "result", "POLICY_DENIED", "github.com/acme/widgets.git"],
    ],
  );
  const text = JSON.stringify(r.audits);
  assert.equal(text.includes(ticket), false);
  assert.equal(text.includes(TOKEN), false);
});

void test("a failed admission audit write refuses the redeem before the credential is released", async () => {
  const failing = createTicketBroker({
    sessionId: "sess-tickets",
    stateDir: "/unused",
    broker: { request: () => Promise.resolve({ username: "u", password: TOKEN, expiresAtMs: NOW }) },
    readState: () => "active",
    nowMs: () => NOW,
    audit: () => {
      throw new Error("disk full");
    },
  });
  const own = await failing.request(REPO);
  assert.ok("ticket" in own);
  assert.equal(await code(failing.request({ ...REPO, ticket: own.ticket })), "AUDIT_WRITE_FAILED");
});

void test("redemption attempts are bounded per window, and the window reopens with the clock", async () => {
  const r = rig();
  const bogus = { ...REPO, ticket: "rbt1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
  for (let n = 0; n < 120; n += 1) {
    assert.equal(await code(r.tickets.request(bogus)), "POLICY_DENIED");
  }
  const audited = r.audits.length;
  assert.equal(await code(r.tickets.request(bogus)), "POLICY_DENIED");
  assert.equal(r.audits.length, audited, "an attempt over the bound writes no audit line");
  r.clock.mono += 60_000;
  assert.equal(await code(r.tickets.request(bogus)), "POLICY_DENIED");
  assert.equal(r.audits.length, audited + 2);
});
