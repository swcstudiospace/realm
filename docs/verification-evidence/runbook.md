# v11.0 operator runbook — desktop in the sandbox (Phase 76)

Status: `DRAFT — not live-verified on the v11.0 tree.` This document is the
operator Q&A for the v11.0 live tree (section (a) RUNBOOK-AUTHENTICATOR, paired
with section (b) EXPORT-GATE in `verification-export.md`). It records only what
the cited sources prove. Every command below is marked `Verified <date>` or
`Stale-after-rebook <date>`; a `Stale-after-rebook` command has not been run on
the v11.0 live tree and its live receipt is `TBD — owner closes`. Live evidence
is kept outside the repo and cited by date (`.planning/MILESTONE-CONTEXT.md`,
READ 2026-12-01); nothing in this file is a live pass.

Scope: milestone v11.0, "Linux desktop in the sandbox", release line 0.11.x,
Phases 70–76 (`.planning/ROADMAP.md` Phase 76, READ 2026-12-01; owner decisions
D-v11-1 to D-v11-9, 2026-11-30, `.planning/MILESTONE-CONTEXT.md`, READ
2026-12-01). The desktop is Ubuntu 24.04 LTS with xrdp + Xorg in the
digest-pinned sandbox image (D-v11-2, D-v11-7). Both drivers run from the start:
Autonogrammer-agent programmatic control and a human browser viewer (D-v11-3).
The Autonogrammer consumer implementation itself is out of scope, in a separate
program; this repo agrees the interface only (D-v11-4). Persistent workspace
volumes across desktop sessions (D-v11-8); clipboard and file transfer stay
denied by default; no GPU or audio. Fail-closed is kept (D-v11-6): the policy
mode defaults to `fail-closed`; `advisory` is an explicit opt-in and is not
containment (AGENTS.md, READ 2026-12-01).

How to read expected outputs: JSON shapes below are the shapes recorded in the
captured transcript (README.md "Captured lifecycle transcript", READ
2026-12-01). Host paths in transcripts are placeholders (`<workspace>`,
`<state-dir>`, `<config-home>`, `<digest>`) because committed docs must not
carry host-local absolute paths (`scripts/check/host-paths.mjs`, READ
2026-12-01). Do not paste placeholders into a config file: substitute the
runtime account's real paths at run time, then cite the run by date.

Runbook registry entry (A13 executable schema, following the single-writer
runbook pattern of `docs/integration/omp-lifecycle-runbook.md`, READ
2026-12-01):

- runbook_id: TBD — owner closes
- title: v11.0 operator runbook — desktop in the sandbox
- trigger: realm lifecycle, desktop attach, screenshot verify, orphan/quota,
  session-lock, and teardown on the v11.0 live tree
- tier: TBD — owner closes
- last_verified: TBD — owner closes
- steps: init-up-status-down-doctor, rdp-attach, screenshot-verify,
  orphan-quota-checks, session-lock-demonstration, teardown (each reversible
  except where the step notes otherwise)

## 0. Preconditions (read before answering Q&A)

The production stack is the OpenShell gateway on the host, the Realm compute
driver creating one rootless, digest-pinned sandbox container per session, and
rootless Podman 5.x (AGENTS.md, READ 2026-12-01; `docs/integration/openshell.md`,
READ 2026-12-01). Linux is the only verified platform. Realm does not install
or upgrade Podman (README.md Quick start, READ 2026-12-01). A built checkout is
required (`npm ci`, `npm run build`, README.md, READ 2026-12-01).

One live run at a time: the shared live lock serialises live runs, and only
one live run is active at a time (`.planning/MILESTONE-CONTEXT.md`, READ
2026-12-01). Do not restart a shared driver casually: its startup sweep is
account-wide (README.md, READ 2026-12-01). Never signal a process the operator
did not start (`docs/integration/omp-lifecycle-runbook.md`, READ 2026-12-01).

A stopped-on-purpose warning: the desktop image was refused by the sandbox
create path, the session verifyInspect hardening check, and `realm doctor`
until Phase 71 admitted it (`.planning/70-VERIFICATION.md`, READ 2026-12-01).
The current admission state on the v11.0 tree is `TBD — owner closes`; this
runbook does not claim admission beyond the Phase 71 hermetic matrices cited
below.

The nine CLI subcommands in the v11.0 tree are `init`, `up`, `down`, `status`,
`doctor`, `mcp`, `acp`, `anchor`, `audit`, `metrics`, `checkpoint`, `host`
(`src/cli/main.ts` `CLI_COMMANDS`, READ 2026-12-01). There is no
`realm attach`, `realm screenshot`, `realm orphan`, or `realm quota`
subcommand. RDP attach is a daemon route, screenshot verification is a receipt
script plus a tool, and orphan/quota checks read the daemon status and doctor
surfaces. Steps 2–5 say which real surface answers each question.

## 1. Realm lifecycle: init / up / status / down / doctor

Q. The realm is fresh on a clean host. What does the operator run, and what
should they see?

```sh
REALM_CHECKOUT=<checkout-with-dist>
WORKSPACE=<existing project directory>
STATE_DIR=<dedicated private state directory outside the workspace>
CONFIG_HOME=<xdg config base outside the workspace>
export XDG_CONFIG_HOME="$CONFIG_HOME"
realm() { node "$REALM_CHECKOUT/dist/src/cli/main.js" "$@"; }
cd "$WORKSPACE"
realm init --image "$REALM_IMAGE" --workspace "$WORKSPACE" --state-dir "$STATE_DIR"
realm up
realm status
realm down
```

(`realm init` usage and flags are from `src/cli/init.ts` and the CLI usage
string in `src/cli/main.ts`, READ 2026-12-01; invocation shape follows
README.md Quick start, READ 2026-12-01. `REALM_IMAGE` must be a digest pin of
the form `<name>@sha256:<digest>`; never a tag or an invented digest. README.md,
READ 2026-12-01, shows how to read the local digest from Podman storage.)

| Command | Mark | Expected output (alive) |
|---|---|---|
| `realm init --image <name@sha256:digest> --workspace <absolute path> --state-dir <absolute path>` | Verified 2026-11-13 | Exit 0; JSON `{"config": "<config-home>/realm/config.json", "policy": "<state-dir>/policy.json", "stateDir": "<state-dir>", "mode": "fail-closed"}` (README.md captured transcript, Realm 0.3.29, READ 2026-12-01). `init` writes fail-closed templates without overwrite and creates missing private state, secrets, and sandboxes roots at mode 0700 (AGENTS.md, READ 2026-12-01). |
| `realm up` (from the workspace) | Verified 2026-11-13 | Exit 0; snapshot state `active`, reason `container running`, display label `realm active`, mode `fail-closed`, with `boundRoot` and `sessionId` (README.md captured transcript, READ 2026-12-01). `up` is idempotent: a surface attaches by connecting to the control socket and calling `up` (AGENTS.md settled runtime decisions, READ 2026-12-01). |
| `realm status` | Verified 2026-11-13 | Same snapshot shape as `up`; label `realm active` while active (README.md captured transcript, READ 2026-12-01). `status` also carries the per-project quota line (counts, bytes, resolved caps, projected exhaustion) described in `src/quotas/quotas.ts`, READ 2026-12-01. |
| `realm down` | Verified 2026-11-13 | Exit 0; snapshot state `unbound`, reason `no workspace`, display label `realm disconnected`, mode `fail-closed` (README.md captured transcript, READ 2026-12-01). The sandbox lasts until `realm down`; a host shutdown never sends `down` (AGENTS.md, READ 2026-12-01). |
| `realm doctor` | Verified 2026-10-31 | Stdout is JSON; exit 0 is not a claim that the runtime is healthy, so review the checks themselves (README.md "Diagnose and apply only safe local fixes", READ 2026-12-01). Parent evidence cited there: 31 nonroot doctor tests passed, 0 skipped, plus actual CLI dry-run, apply, and idempotence on 2026-10-31 (README.md, READ 2026-12-01). |
| `realm doctor --fix --dry-run` then `realm doctor --fix` | Verified 2026-10-31 | `--dry-run` requires `--fix`, in that order. Fix mode operates locally even with a daemon running and reports `dryRun`, `fixes`, `checks` on stdout and actions or refusals on stderr; an idempotent repeat reports `fixes: []` (README.md, READ 2026-12-01; AGENTS.md, READ 2026-12-01). Only the configured state directory and its `run` and `sessions` children are created or tightened; the gateway, Podman, driver, workspace, secrets, and sandbox roots are never repaired here (README.md, READ 2026-12-01). |
| `realm up` / `realm status` / `realm down` on the v11.0 desktop live tree | Stale-after-rebook 2026-12-01 — not yet live-run on the v11.0 tree; `TBD — owner closes` | The expected shapes are the ones in the rows above, run against the digest-pinned desktop image; the dated outside-repo receipt is `TBD — owner closes`. This row never counts as a pass until that receipt is cited by date. |

Workspace binding note: `up`, `status`, and `down` use `--workspace` or the
current directory, not the workspace saved by `init`. While a daemon is
running, `realm status` and `realm down` without `--workspace` are refused
with `POLICY_DENIED` from outside the workspace (README.md, READ 2026-12-01).
A `POLICY_DENIED` from the wrong directory is not a reason to broaden the
policy (README.md, READ 2026-12-01).

`realm doctor` without a daemon runs local checks; `realm doctor --fix` needs
valid config, runs locally even with a daemon, and reports on stdout and
stderr as above (AGENTS.md, READ 2026-12-01). The doctor also names the policy
mode and its source in its `policy-file` check and exits 0 whatever its checks
report (README.md, READ 2026-12-01).

## 2. RDP attach (desktop display transport, Phase 71)

Q. How does the desktop display leave the sandbox, and what receipt proves
one live attach?

There is no `realm attach` CLI subcommand in the v11.0 tree (step 0). The
Phase 71 transport amendment is control-socket-only with token binding and a
versioned receipt, and admission holds only on the desktop attach route with a
token (`.planning/phases/71-display-transport/71-SUMMARY.md`, READ 2026-12-01).
The transport module gates first, then probes with a bounded budget
(`DESKTOP_ATTACH_TIMEOUT_MS`, three 30 s probes as recorded in the Phase 71
summary), hashes the token with sha256, requires a loopback socket target,
and records `policyDecision`, the token hash, the timeout, and the correlation
id (`src/runtime/desktop-transport.ts` as described in
`.planning/phases/71-display-transport/71-SUMMARY.md`, READ 2026-12-01).

The versioned receipt is written by repo script, never by hand:

```sh
node scripts/check/desktop-attach-receipt.mjs \
  --session-id <id> --correlation-id <id> --policy-decision allow \
  --token-hash <64-hex> --timeout-ms <n> \
  --receipt <record.json outside the repo> --sidecar <sidecar.json outside the repo>
```

(Usage and exit contract from the script header,
`scripts/check/desktop-attach-receipt.mjs`, READ 2026-12-01.)

| Receipt fact | Mark | Expected |
|---|---|---|
| `desktop-attach-receipt.mjs` exit 0, receipt + dated sidecar outside the repo | Stale-after-rebook 2026-12-01 — hermetic only; live attach deferred (`TBD — owner closes`) | Exit 0 writes the validated attach record and the sidecar with verdict `pass` (script header, READ 2026-12-01). Receipt and sidecar under the repository root are refused (exit 2). The raw capability token never appears: only its sha256 hash (`capabilityTokenHash` / `tokenHash`) is persisted (`scripts/check/desktop-attach-receipt.mjs`, READ 2026-12-01). |
| Receipt gate refusal | Stale-after-rebook 2026-12-01 — hermetic only; `TBD — owner closes` | Exit 1 writes the sidecar with verdict `refused` (no receipt) and names the failed sub-gate; exit 2 is bad arguments or an in-repo receipt or sidecar path (script header, READ 2026-12-01). The gate is fail-closed: safe file-name session id, control correlation shape, recorded allow decision, 64-character lowercase hex token hash, non-negative integer timeout, closed admission enum, one of two text labels (script header, READ 2026-12-01). |
| Policy decision, token id, timeout of one live attach | Stale-after-rebook 2026-12-01 — the single live attach is deferred behind merge and deploy with the shared live lock (`TBD — owner closes`) | One versioned receipt recording the policy decision `allow`, the token hash, and the timeout for one live attach, per the Phase 71 close rule (`docs/verification-evidence/phase-70-76-evidence-template.md` section (b), READ 2026-12-01). No live receipt is claimed here. |
| Denied attach without or with an invalid token | Stale-after-rebook 2026-12-01 — refusal pins are hermetic; live denied probe deferred (`TBD — owner closes`) | Refused with a catalogue code and audited, per the Phase 71 close rule (evidence template section (b), READ 2026-12-01). Hermetic refusal pins are in the Phase 71 U3 scope (`.planning/phases/71-display-transport/71-SUMMARY.md`, READ 2026-12-01). The live catalogue code and audit ref are `TBD — owner closes`. |

Escalation for attach failures: read the catalogue code, not just the exit
status. A capability-less call is refused `POLICY_DENIED`; a not-active or
not-ready machine is refused `REALM_NOT_ACTIVE` and is retryable
(`src/desktop/tools.ts` header, READ 2026-12-01;
`src/core/errors.ts` catalogue, READ 2026-12-01). If the code says the
selection never resolved, fix the working directory rather than the policy
mode (`docs/integration/omp-lifecycle-runbook.md` "Diagnosing attach
refusals", READ 2026-12-01). Report a failed live step as failed, never
relabel it as a pass (`.planning/MILESTONE-CONTEXT.md`, READ 2026-12-01).

## 3. Screenshot verify (Phase 70 image proof + Phase 73 tool)

Q. How does a headless screenshot prove the desktop rendered pixels, and
what does the tool return on an unavailable machine?

The image proof (Phase 70) builds reproducibly from pinned digests: Ubuntu
24.04 index digest, snapshot timestamp, six exact `pkg=version` pins with
recorded `.deb` sha256 (`.planning/70-PLAN.md`, READ 2026-12-01). The recorded
packages-manifest sha256 is
`bef56b20a0cd87d7b1abb1cf1620a7d9dc81ca531034d4afe4adc3b0e0cc448f`
(same file, READ 2026-12-01); the `packagesManifest` field in
`sandbox/expected-digests-desktop.json` is what the build and verify scripts
consume (`.planning/70-PLAN.md`, READ 2026-12-01). No other digest value is
quoted in this runbook: the live image digest is `TBD — owner closes`.

The triple non-blank gate requires geometry at least 1024×768, at least 1%
non-dominant pixels, PNG larger than 20 KiB, and at least 16 distinct RGB
values (`.planning/70-PLAN.md`, READ 2026-12-01;
`scripts/check/desktop-screenshot.mjs`, READ 2026-12-01). It writes the
receipt plus a dated sidecar `{imageDigest, pngSha256, geometry, verdict,
date}` outside the repo only (`.planning/70-VERIFICATION.md`, READ
2026-12-01). A solid-color fixture fails the gate
(`.planning/70-VERIFICATION.md`, READ 2026-12-01).

```sh
node scripts/check/desktop-screenshot.mjs --help
# Live capture path (not run in this doc-only change):
# Xvfb + xwd root capture, converted by the same script to an outside-repo
# receipt + sidecar (orchestrator live path per .planning/70-VERIFICATION.md,
# READ 2026-12-01).
```

| Step | Mark | Expected |
|---|---|---|
| Headless screenshot receipt proving pixels, dated with the image digest | Verified 2026-12-01 (Phase 70, hermetic Script + live Xvfb capture) | The Phase 70 live run of 2026-12-01 (Run70image) passed the screenshot with Xvfb 1280×1024 and a PNG of 3437019 bytes (`.planning/70-VERIFICATION.md` "Live image run 2026-12-01", READ 2026-12-01). Receipts are kept outside the repo and cited by date; the receipt path itself is not committed. The build half of that same run was first blocked (snapshot install downgrade refusal) and later closed by the owner-authorized repin lane; the dated sidecar, not this prose, is the evidence (`.planning/70-VERIFICATION.md` "Phase 70 COMPLETE", READ 2026-12-01). |
| Rebuild bit-compare of the proof image | Verified 2026-12-01 (Phase 70 repin lane) | Two builds byte-identical; the verified digests compared equal; a tampered-manifest refusal exits 1 naming the entry (`.planning/70-VERIFICATION.md` "Phase 70 COMPLETE", READ 2026-12-01). The image digest value itself is `TBD — owner closes` and is never invented here. |
| `fetchScreenshot` (Phase 73 tool) on an unavailable machine | Stale-after-rebook 2026-12-01 — hermetic join tests only; live proof deferred (`TBD — owner closes`) | Returns the one unavailable diagnostic `{ code: "REALM_NOT_ACTIVE", reason, retryable }` and never a fake frame (`src/desktop/tools.ts` header, READ 2026-12-01). One admitted cycle exactly per call, one `{tool, sessionId, code, ts}` audit record per call (same file, READ 2026-12-01). The live screenshot, input, and launch round-trips are `TBD — owner closes`. |

The three Phase 73 tools are `screenshot`, `input` (injection), and `launch`
(app launch) (`.planning/MILESTONE-CONTEXT.md` Phase 73 row, READ 2026-12-01).
Every call writes exactly one audit record carrying the tool name, the session
id, and the outcome code (admitted, refused, or unavailable)
(`src/desktop/tools.ts` header, READ 2026-12-01). Screen pixels never enter an
audit record (same file, READ 2026-12-01).

## 4. Orphan-cleanup and quota checks

Q. What proves persistent-volume orphan cleanup and quota handling?

Orphan cleanup (atomic-write temp files): the daemon runs
`sweepOrphanTempFiles` at every start, after the startup reap and before it
serves (`src/fs/temp-sweep.ts` and `src/daemon/startup.ts` as described in
`docs/integration/omp-lifecycle-runbook.md`, READ 2026-12-01). It removes only
a regular file named exactly `.<name>.realm-tmp-<16 lowercase hex>` owned by
the daemon uid, reached through a pinned directory descriptor and never
through a symlink, and only once it is older than the 60 s bound
(`ORPHAN_TEMP_MIN_AGE_MS`) (same runbook, READ 2026-12-01).

Quota (Phase 62 surfaces, consumed by status and doctor):

| Fact | Mark | Source |
|---|---|---|
| Default checkpoint-count cap, count 10 per session | Stale-after-rebook 2026-12-01 — measured default; live quota run id `TBD — owner closes` | `DEFAULT_MAX_CHECKPOINTS_PER_SESSION = 10` (`src/quotas/quotas.ts`, READ 2026-12-01) |
| Default per-session checkpoint-byte cap, 8 GiB | Stale-after-rebook 2026-12-01 — measured default; live quota run id `TBD — owner closes` | `DEFAULT_MAX_CHECKPOINT_BYTES_PER_SESSION = 8 * 1024 * 1024 * 1024` (`src/quotas/quotas.ts`, READ 2026-12-01) |
| Default whole-state byte cap, 16 GiB | Stale-after-rebook 2026-12-01 — measured default; live quota run id `TBD — owner closes` | `DEFAULT_MAX_STATE_BYTES = 16 * 1024 * 1024 * 1024` (`src/quotas/quotas.ts`, READ 2026-12-01) |
| Quota fit semantics | Stale-after-rebook 2026-12-01 | Refuse-plus-advise: `checkQuotaFit` returns the first breached cap with the operator remedy; count first, then per-session bytes, then whole-state bytes (`src/quotas/quotas.ts`, READ 2026-12-01). Operator keys in `config.json` are optional; absent keys fill the measured defaults (same file, READ 2026-12-01). |
| Quota surface | Stale-after-rebook 2026-12-01 | The per-project quota line of the status reply and the doctor report carries counts, bytes, the resolved caps, and the projected exhaustion (`src/quotas/quotas.ts`, READ 2026-12-01). |

Desktop volume quota is a separate, Phase 75-enforced declaration: the
declared block names the volume `realm-desktop-<id>` with labels
`io.realm.managed` and `io.realm.session`, destination the desktop user's home
directory inside the container, orphan cleanup by reconcile plus
delete-on-destroy plus startup reap of unreferenced volumes, and a
`du`-based 5 GiB default cap marked enforced in Phase 75
(`.planning/70-VERIFICATION.md` criterion 3, READ 2026-12-01). Do not read
the 5 GiB desktop cap and the 8 GiB or 16 GiB Phase 62 caps as one cap: they
govern different state (same file, READ 2026-12-01). The Phase 75 orphan-cleanup
and quota run ids are `TBD — owner closes` (evidence template section (f),
READ 2026-12-01; ROADMAP Phase 75, READ 2026-12-01).

Operator checks (alive output where the tree already proves it):

| Check | Mark | Expected |
|---|---|---|
| `realm status` quota line, within quota | Stale-after-rebook 2026-12-01 — live run id `TBD — owner closes` | JSON line with committed-checkpoint count, session checkpoint-directory bytes, the resolved caps, and the projected exhaustion (`src/quotas/quotas.ts`, READ 2026-12-01). |
| `realm doctor` quota/orphan items | Stale-after-rebook 2026-12-01 — live run id `TBD — owner closes` | Doctor reports the same quota line and the startup-sweep evidence surface; a failed live step is recorded as failed, never relabelled as a pass (`.planning/MILESTONE-CONTEXT.md`, READ 2026-12-01). |
| Phase 75 orphan-cleanup + quota proof runs green | Stale-after-rebook 2026-12-01 — run ids `TBD — owner closes` | ROADMAP Phase 75 success criterion 3 (`.planning/ROADMAP.md`, READ 2026-12-01); evidence template section (f) carries the run-id cells (READ 2026-12-01). This runbook claims no run id. |

## 5. Session-lock demonstration

Q. How does the operator demonstrate that only one holder owns a session?

Three lock files exist in the tree, all using the same rule: publish the owner
record whole with `link(2)` (a crash before the link leaves only a temp name
that no reader opens and that blocks nobody), take over only when the owner
is provably gone (pid not alive, start time differs, or boot differs), and
refuse a live or unprovable owner with `LOCK_CONFLICT`
(`src/session/checkpoint-lock.ts`, READ 2026-12-01;
`src/session/workspace-binding.ts`, READ 2026-12-01;
`src/session/worktree-claim.ts`, READ 2026-12-01).

- Checkpoint session lock: `.lock` in the session's checkpoint directory
  (`src/session/checkpoint-lock.ts`, READ 2026-12-01). Every public checkpoint
  operation takes the session lock first; the sweep never runs without it
  (`src/session/checkpoint.ts`, READ 2026-12-01).
- Workspace binding lock: `<state-dir>/bindings/<sessionId>.lock`
  (`src/session/workspace-binding.ts`, READ 2026-12-01; path helpers in
  `src/session/paths.ts`, READ 2026-12-01).
- Worktree claim lock: `<state-dir>/worktree-claims/<worktreeId>.lock`
  (`src/session/worktree-claim.ts`, READ 2026-12-01).

Demonstration (operator Q&A, hermetic shape; live drill `TBD — owner closes`):

```sh
realm checkpoint create --workspace "$WORKSPACE" --id <checkpointId> &
DRILL_PID=$!
realm checkpoint create --workspace "$WORKSPACE" --id <checkpointId>
# Expect: refusal with LOCK_CONFLICT while the first holder is live.
kill "$DRILL_PID" 2>/dev/null || true
wait "$DRILL_PID" 2>/dev/null || true
```

| Step | Mark | Expected |
|---|---|---|
| Second concurrent checkpoint operation on the same id while the first holder is live | Stale-after-rebook 2026-12-01 — hermetic lock tests only; live drill `TBD — owner closes` | Refused `LOCK_CONFLICT`; the lock file is not a regular file, is empty, or is malformed also refuses `LOCK_CONFLICT` (`src/session/checkpoint-lock.ts` and `src/session/workspace-binding.ts`, READ 2026-12-01). A lock whose owner is provably gone is taken over (same files, READ 2026-12-01). |
| Stale lock with a provably-dead owner, then takeover | Stale-after-rebook 2026-12-01 — hermetic only; `TBD — owner closes` | Taken over only when the pid is not alive, its start time differs, or the boot differs; a live or unprovable owner keeps the lock (`src/session/checkpoint-lock.ts`, READ 2026-12-01). |

The bracketed placeholder `<checkpointId>` is not a real id; the operator
supplies a real one at run time. No lock demo outcome is claimed here.

## 6. Teardown

Q. How does the operator leave a clean host after the run?

```sh
realm down
realm status
# Expect: snapshot state unbound, reason no workspace, label realm
# disconnected (README.md captured transcript, READ 2026-12-01).
# Then, on the shared live stack only:
# confirm the container list is empty and no control socket remains, per
# docs/integration/omp-lifecycle-runbook.md Cleanup (READ 2026-12-01).
```

| Step | Mark | Expected |
|---|---|---|
| `realm down` then `realm status` | Verified 2026-11-13 (lifecycle) / Stale-after-rebook 2026-12-01 (desktop tree) | Snapshot `unbound` / `realm disconnected` for lifecycle (README.md captured transcript, READ 2026-12-01); desktop-tree teardown receipt `TBD — owner closes`. |
| Container list empty; no control socket remains | Verified 2026-11-13 per Omp lifecycle cleanup / Stale-after-rebook 2026-12-01 | `realm status` prints `disconnected` and the container list is empty (`docs/integration/omp-lifecycle-runbook.md` Cleanup, READ 2026-12-01). The desktop-tree teardown receipt is `TBD — owner closes`. |
| Outside-repo receipts landed, dated, outside every repo | Stale-after-rebook 2026-12-01 — `TBD — owner closes` | Receipts live outside the repo under a dated directory and cite the run by date (`.planning/70-PLAN.md` G5 live-host plan, READ 2026-12-01). No receipt path is committed here, because committed docs must not carry host-local absolute paths (`scripts/check/host-paths.mjs`, READ 2026-12-01). |

Never erase foreign state: a failed live step is recorded as failed, and
held worktrees and other stacks are not disturbed
(`.planning/MILESTONE-CONTEXT.md` Limits, READ 2026-12-01). A teardown that
kills another session's sandbox must stop at the preconditions in step 0
(`docs/integration/omp-lifecycle-runbook.md` Prerequisites, READ 2026-12-01).

## 7. Escalation quick reference

| Symptom | First check | Source |
|---|---|---|
| `REALM_NOT_ACTIVE` | The realm is not active for the session; start with `realm up` (or `/realm-retry` in Omp) (README.md "Upgrading", READ 2026-12-01). | `README.md` (READ 2026-12-01) |
| `POLICY_DENIED` | Wrong directory or token path; a launcher without `--host` is refused. Fix the directory rather than the policy mode (README.md, READ 2026-12-01; `src/cli/main.ts` usage, READ 2026-12-01). | `README.md` (READ 2026-12-01) |
| `PODMAN_UNSUPPORTED_VERSION` or `PODMAN_MISSING` | Put a working Podman 5.x `podman` first on `PATH`; the daemon's verdict on `up` is authoritative (`docs/integration/omp-lifecycle-runbook.md` "Diagnosing attach refusals", READ 2026-12-01). Realm does not install or upgrade Podman (AGENTS.md, READ 2026-12-01). | `docs/integration/omp-lifecycle-runbook.md` (READ 2026-12-01) |
| Desktop attach refused | Only the attach route with a token is admitted; create, verifyInspect, and doctor agree (`.planning/phases/71-display-transport/71-SUMMARY.md`, READ 2026-12-01). Read the catalogue code and the receipt sidecar verdict. | `71-SUMMARY.md` (READ 2026-12-01) |
| Screenshot unavailable | Returns `REALM_NOT_ACTIVE` and never a fake frame (`src/desktop/tools.ts`, READ 2026-12-01). | `src/desktop/tools.ts` (READ 2026-12-01) |
| Quota refusal | Refuse-plus-advise names the first breached cap and its remedy (`src/quotas/quotas.ts`, READ 2026-12-01). Check count first, then bytes. | `src/quotas/quotas.ts` (READ 2026-12-01) |
| `LOCK_CONFLICT` | A live or unprovable owner holds the lock; wait for it, do not force it (`src/session/checkpoint-lock.ts`, READ 2026-12-01). | `src/session/checkpoint-lock.ts` (READ 2026-12-01) |
| Live evidence missing | Report "unverified live" with a named reason, not claimed (`.planning/MILESTONE-CONTEXT.md` Limits, READ 2026-12-01). Escalate with the symptom, the catalogue code, and the dated receipt. | `.planning/MILESTONE-CONTEXT.md` (READ 2026-12-01) |

## 8. What this runbook does not prove

- No live RDP attach, live screenshot round-trip, live quota run, or live
  session-lock drill is claimed on the v11.0 tree. Each is `TBD — owner
  closes` until a dated outside-repo receipt cites it.
- No product claim beyond the evidence: the Phase 70 no-product-claims rule
  (`.planning/MILESTONE-CONTEXT.md` Phase 70 row, READ 2026-12-01) binds every
  statement above.
- The sibling review of the verification template (Phase 76 SC-2) is
  `TBD — owner closes`; if no sibling adoption lands, it is recorded as
  `BLOCKED` with a stated reason per the v10 precedent
  (`docs/verification-template/SIBLING-ADOPTION.md`, READ 2026-12-01; the
  export counterpart is `verification-export.md` section (b)).
- This file does not edit `README.md`, `CHANGELOG.md`, or any version field:
  those belong to the release job (AGENTS.md "Versioning and release", READ
  2026-12-01). The README wiring text for this runbook lives in
  `verification-export.md` section (b), to be applied by its owner.
