import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LiveEvidenceError,
  evaluate,
  parseArgs,
  parseFrontmatterStatus,
  runGate,
} from "./live-evidence-gate.mjs";

const NOW = "2026-12-10";

// auditText puts status on line 3; verificationText puts status on line 4.
function auditText(status) {
  return ["---", "milestone: v12.0", `status: ${status}`, "closed_at: 2026-12-04", "---", "", "# audit", ""].join("\n");
}

function verificationText(status) {
  return ["---", "phase: 57-example", "verified: 2026-11-25", `status: ${status}`, "---", "", "# verification", ""].join("\n");
}

function openEntry(overrides = {}) {
  return {
    phase: "71",
    item: "Display transport",
    proof: "Deferred: U5 live attach (needs quiet host)",
    needs: "quiet host",
    ageDays: 6,
    lane: "operator",
    status: "open",
    file: ".planning/phases/71-display-transport/71-SUMMARY.md",
    line: 9,
    ...overrides,
  };
}

function baseInput(overrides = {}) {
  return {
    now: NOW,
    audit: { path: ".planning/v12.0-MILESTONE-AUDIT.md", text: auditText("passed") },
    register: { entries: [] },
    verifications: {},
    receipt: null,
    waivers: [],
    ...overrides,
  };
}

function failuresOf(input) {
  return evaluate(input).failures.map((finding) => `${finding.condition} ${finding.file}:${finding.line}`);
}

function validWaiver(overrides = {}) {
  return {
    id: "W-1",
    owner: "realm-owner",
    reason: "live window booked on the Podman 5.x host",
    granted: "2026-12-01",
    expires: "2027-01-01",
    condition: "live-debt",
    phase: "71",
    ...overrides,
  };
}

test("(a) an open live-debt register entry fails with its summary file and line; a closed-by-receipt entry passes", () => {
  assert.deepEqual(failuresOf(baseInput({ register: { entries: [openEntry()] } })), [
    "live-debt .planning/phases/71-display-transport/71-SUMMARY.md:9",
  ]);
  assert.deepEqual(
    failuresOf(baseInput({ register: { entries: [openEntry({ status: "closed-by-receipt" })] } })),
    [],
  );
});

test("(b) an audit status containing accepted_limitations or incomplete fails at the status line; passed passes", () => {
  const audit = (status) => ({ path: ".planning/v12.0-MILESTONE-AUDIT.md", text: auditText(status) });
  assert.deepEqual(failuresOf(baseInput({ audit: audit("passed_with_accepted_limitations") })), [
    "audit-status .planning/v12.0-MILESTONE-AUDIT.md:3",
  ]);
  assert.deepEqual(failuresOf(baseInput({ audit: audit("incomplete") })), [
    "audit-status .planning/v12.0-MILESTONE-AUDIT.md:3",
  ]);
  assert.deepEqual(failuresOf(baseInput({ audit: audit("passed") })), []);
  assert.throws(
    () => evaluate(baseInput({ audit: { path: ".planning/v12.0-MILESTONE-AUDIT.md", text: "---\nmilestone: v12.0\n---\n" } })),
    (error) => error instanceof LiveEvidenceError && error.code === "LIVE_EVIDENCE_AUDIT_UNPARSEABLE",
  );
});

test("(c) in-scope verification gaps_found/human_needed fail; passed and out-of-scope paths pass", () => {
  const path57 = ".planning/phases/57-example/57-VERIFICATION.md";
  assert.deepEqual(failuresOf(baseInput({ verifications: { [path57]: verificationText("gaps_found") } })), [
    `verification-status ${path57}:4`,
  ]);
  const path03 = ".planning/milestones/v1.0-phases/03-example/03-VERIFICATION.md";
  const human = evaluate(baseInput({ verifications: { [path03]: verificationText("human_needed") } }));
  assert.equal(human.failures.length, 1);
  assert.equal(human.failures[0].phase, "03");
  assert.deepEqual(failuresOf(baseInput({ verifications: { [path57]: verificationText("passed") } })), []);
  assert.deepEqual(
    failuresOf(
      baseInput({
        verifications: {
          ".planning/quick/example/LIVE-VERIFICATION.md": verificationText("gaps_found"),
          "docs/99-VERIFICATION.md": verificationText("human_needed"),
        },
      }),
    ),
    [],
  );
});

test("frontmatter status is the first top-level status line, never a nested one", () => {
  const text = [
    "---",
    "status: gaps_found",
    "audit_acknowledged:",
    "  milestone: v12.0",
    "  status: passed",
    "---",
    "",
  ].join("\n");
  assert.deepEqual(parseFrontmatterStatus(text), { status: "gaps_found", line: 2 });
  assert.equal(parseFrontmatterStatus("# no frontmatter\nstatus: gaps_found\n"), null);
});

test("(d) a recovery-drill receipt with window_open=false or a skipped outcome fails; a run receipt passes; a malformed shape is refused", () => {
  const receipt = (data) => ({ path: "recovery-drill-receipt.json", line: 9, data });
  const shape = { version: 1, workflow: "recovery-drill", run_id: "1", window_open: false, drill_outcome: "success" };
  const closed = evaluate(baseInput({ receipt: receipt(shape) }));
  assert.deepEqual(
    closed.failures.map((finding) => `${finding.condition} ${finding.file}:${finding.line} ${finding.status}`),
    ["scheduled-receipt recovery-drill-receipt.json:9 window_open=false"],
  );
  assert.deepEqual(failuresOf(baseInput({ receipt: receipt({ ...shape, window_open: true }) })), []);
  const skipped = evaluate(baseInput({ receipt: receipt({ ...shape, window_open: true, drill_outcome: "skipped" }) }));
  assert.equal(skipped.failures[0].status, "skipped");
  assert.throws(
    () => evaluate(baseInput({ receipt: receipt({ version: 1 }) })),
    (error) => error instanceof LiveEvidenceError && error.code === "LIVE_EVIDENCE_RECEIPT_UNPARSEABLE",
  );
});

test("a dated owner-named unexpired waiver waives only its matched finding", () => {
  const input = baseInput({ register: { entries: [openEntry()] }, waivers: [validWaiver()] });
  const result = evaluate(input);
  assert.deepEqual(result.failures, []);
  assert.equal(result.waived.length, 1);
  assert.equal(result.waived[0].waivers[0], "W-1");
  assert.deepEqual(result.waiverFailures, []);
  const run = runGate(input);
  assert.equal(run.code, 0);
  assert.match(run.output, /WAIVED live-debt .*71-SUMMARY\.md:9 .*\[waiver W-1\]/);
});

test("an expired waiver fails the gate and waives nothing", () => {
  const input = baseInput({
    register: { entries: [openEntry()] },
    waivers: [validWaiver({ expires: "2026-12-09" })],
  });
  const result = evaluate(input);
  assert.equal(result.failures.length, 1);
  assert.equal(result.waived.length, 0);
  assert.match(result.waiverFailures.join("\n"), /expired waiver W-1 \(owner realm-owner, expired 2026-12-09 before 2026-12-10/);
  assert.equal(runGate(input).code, 1);
});

test("no boolean flip bypasses the gate: reportOnly waivers and flags are refused", () => {
  // A bare boolean "waiver" is malformed and waives nothing.
  const bare = evaluate(baseInput({ register: { entries: [openEntry()] }, waivers: [{ reportOnly: true }] }));
  assert.equal(bare.failures.length, 1);
  assert.match(bare.waiverFailures.join("\n"), /malformed waiver .*unknown field\(s\) reportOnly/);
  // Even an otherwise-valid waiver carrying reportOnly:true is malformed.
  const flipped = evaluate(
    baseInput({ register: { entries: [openEntry()] }, waivers: [validWaiver({ reportOnly: true })] }),
  );
  assert.equal(flipped.failures.length, 1);
  assert.equal(flipped.waived.length, 0);
  assert.match(flipped.waiverFailures.join("\n"), /unknown field\(s\) reportOnly/);
  // There is no --report-only (or any unknown) flag: usage errors exit 2 via the named error.
  assert.throws(
    () => parseArgs(["--report-only"]),
    (error) => error instanceof LiveEvidenceError && error.code === "LIVE_EVIDENCE_ARGS" && /unknown argument: --report-only/.test(error.message),
  );
  assert.equal("reportOnly" in parseArgs([]), false);
});

test("malformed, duplicate-id, and stale waivers fail without waiving", () => {
  const cases = [
    validWaiver({ owner: "" }),
    validWaiver({ reason: "" }),
    validWaiver({ expires: "2026-11-30" }),
    validWaiver({ condition: "everything" }),
    validWaiver({ phase: undefined }),
  ];
  for (const waiver of cases) {
    const result = evaluate(baseInput({ register: { entries: [openEntry()] }, waivers: [waiver] }));
    assert.equal(result.failures.length, 1, JSON.stringify(waiver));
    assert.match(result.waiverFailures.join("\n"), /malformed waiver W-1/);
  }
  const duplicate = evaluate(
    baseInput({ register: { entries: [openEntry()] }, waivers: [validWaiver(), validWaiver()] }),
  );
  assert.equal(duplicate.waived.length, 1);
  assert.match(duplicate.waiverFailures.join("\n"), /duplicate waiver id W-1/);
  const stale = evaluate(baseInput({ register: { entries: [openEntry()] }, waivers: [validWaiver({ phase: "72" })] }));
  assert.equal(stale.failures.length, 1);
  assert.match(stale.waiverFailures.join("\n"), /stale waiver W-1/);
});

test("runGate is RED with a FAIL line per condition on carried debt, and 0 when every record is proven", () => {
  const carried = baseInput({
    audit: { path: ".planning/v12.0-MILESTONE-AUDIT.md", text: auditText("passed_with_accepted_limitations") },
    register: { entries: [openEntry()] },
    verifications: {
      ".planning/phases/57-example/57-VERIFICATION.md": verificationText("gaps_found"),
    },
  });
  const failing = runGate(carried);
  assert.equal(failing.code, 1);
  assert.match(failing.output, /FAIL live-debt \.planning\/phases\/71-display-transport\/71-SUMMARY\.md:9/);
  assert.match(failing.output, /FAIL audit-status \.planning\/v12\.0-MILESTONE-AUDIT\.md:3/);
  assert.match(failing.output, /FAIL verification-status \.planning\/phases\/57-example\/57-VERIFICATION\.md:4/);
  assert.match(failing.output, /live-evidence gate: 3 failing condition\(s\), 0 waived, 0 waiver failure\(s\)/);
  const passing = runGate(
    baseInput({
      register: { entries: [openEntry({ status: "closed-by-receipt" })] },
      verifications: {
        ".planning/phases/57-example/57-VERIFICATION.md": verificationText("passed"),
      },
    }),
  );
  assert.equal(passing.code, 0);
  assert.match(passing.output, /live-evidence gate: 0 failing condition\(s\), 0 waived, 0 waiver failure\(s\)/);
});

test("usage errors are named LIVE_EVIDENCE_ARGS/BAD_DATE refusals, never silent passes", () => {
  assert.throws(
    () => parseArgs(["--now"]),
    (error) => error instanceof LiveEvidenceError && error.code === "LIVE_EVIDENCE_ARGS" && /--now needs a value/.test(error.message),
  );
  assert.throws(
    () => parseArgs(["--now", "2026-13-01"]),
    (error) => error instanceof LiveEvidenceError && error.code === "LIVE_EVIDENCE_BAD_DATE",
  );
  assert.throws(
    () => parseArgs(["--milestone", "12"]),
    (error) => error instanceof LiveEvidenceError && error.code === "LIVE_EVIDENCE_ARGS",
  );
  assert.throws(
    () => parseArgs(["--skip-live"]),
    (error) => error instanceof LiveEvidenceError && error.code === "LIVE_EVIDENCE_ARGS",
  );
});

function stateText(status) {
  return ["---", "milestone: v13.0", `status: ${status}`, "---", "", "# state", ""].join("\n");
}

// A minimal repo root for runGate's file-backed path: release/milestone.json
// pins v13.0, STATE.md is written only when state is given, and no
// v13.0 milestone audit exists.
function milestoneRoot(state) {
  const root = mkdtempSync(join(tmpdir(), "live-evidence-gate-"));
  mkdirSync(join(root, "release"), { recursive: true });
  mkdirSync(join(root, ".planning"), { recursive: true });
  writeFileSync(join(root, "release", "milestone.json"), `${JSON.stringify({ milestone: "v13.0", minor: 13 })}\n`);
  if (state !== undefined) {
    writeFileSync(join(root, ".planning", "STATE.md"), state);
  }
  return root;
}

function gateOnRoot(root, overrides = {}) {
  return runGate({
    root,
    now: NOW,
    register: { entries: [] },
    verifications: {},
    receipt: null,
    waivers: [],
    ...overrides,
  });
}

test("a missing current audit is skipped while STATE.md status is not completed, and other checks still fail", () => {
  const root = milestoneRoot(stateText("in_progress"));
  try {
    const passing = gateOnRoot(root);
    assert.equal(passing.code, 0);
    assert.deepEqual(passing.failures, []);
    assert.match(
      passing.output,
      /INFO audit-status skipped: \.planning\/v13\.0-MILESTONE-AUDIT\.md not found for milestone v13\.0 while \.planning\/STATE\.md status is in_progress/,
    );
    assert.doesNotMatch(passing.output, /FAIL audit-status/);
    const failing = gateOnRoot(root, { register: { entries: [openEntry()] } });
    assert.equal(failing.code, 1);
    assert.deepEqual(
      failing.failures.map((finding) => finding.condition),
      ["live-debt"],
    );
    assert.match(failing.output, /FAIL live-debt /);
    assert.match(failing.output, /INFO audit-status skipped: .*v13\.0.*in_progress/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing current audit stays strict when STATE.md status is completed", () => {
  const root = milestoneRoot(stateText("completed"));
  try {
    assert.throws(
      () => gateOnRoot(root),
      (error) =>
        error instanceof LiveEvidenceError &&
        error.code === "LIVE_EVIDENCE_AUDIT_MISSING" &&
        /v13\.0-MILESTONE-AUDIT\.md/.test(error.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing current audit stays strict when STATE.md is missing or unparseable", () => {
  const cases = [undefined, "# no frontmatter\nstatus: in_progress\n", "---\nmilestone: v13.0\n---\n"];
  for (const state of cases) {
    const root = milestoneRoot(state);
    try {
      assert.throws(
        () => gateOnRoot(root),
        (error) => error instanceof LiveEvidenceError && error.code === "LIVE_EVIDENCE_AUDIT_MISSING",
        String(state),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("an audit-status waiver is not stale while the audit branch is skipped for an in-progress milestone", () => {
  const root = milestoneRoot(stateText("in_progress"));
  try {
    const auditWaiver = validWaiver({
      id: "W-2026-12-10-12",
      condition: "audit-status",
      phase: undefined,
      file: ".planning/v13.0-MILESTONE-AUDIT.md",
    });
    const passing = gateOnRoot(root, { waivers: [auditWaiver] });
    assert.equal(passing.code, 0);
    assert.deepEqual(passing.waiverFailures, []);
    assert.doesNotMatch(passing.output, /stale waiver W-2026-12-10-12/);
    assert.match(passing.output, /INFO audit-status skipped: .*v13\.0.*in_progress/);
    const staleOther = gateOnRoot(root, { waivers: [auditWaiver, validWaiver({ phase: "72" })] });
    assert.equal(staleOther.code, 1);
    assert.match(staleOther.waiverFailures.join("\n"), /stale waiver W-1/);
    assert.doesNotMatch(staleOther.waiverFailures.join("\n"), /stale waiver W-2026-12-10-12/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
