# Muse Code live proof: realm entry and six tools on the production stack

Date: 2026-12-07 (UTC)
Host: this Linux workstation (realm live host)
Receipt path: `docs/integration/muse-code-live-proof.md`
Commit under test: `f3900abf` (`chore(release): v0.12.14 [skip ci]`), worktree built to `dist/` with `npm run build` (exit 0). The worktree had peer edits in flight (`git status` showed modified `src/cli/*` files); the built CLI is the worktree as it stood during the run.

## Verdict

**The Muse Code live proof passes for the question it asks**: the real `muse` binary lists the Realm MCP entry and, driven through the production tier (`muse exec --provider echo --trust-workspace`), completes the MCP handshake and lists the six Realm tools over the wire on the production stack, cold, in 1011 ms.

**The gated test binary exited 1** — on a post-run cleanup assertion, not on the tools. `runHostProduction` failed at the residue check because the pinned workspace root holds 7 pre-existing operator directories (`backups`, `corpus-inbox`, `realm-refresh-scratch`, `release-src`, `repos`, `repos-bobtail`, `worktrees`), so `waitForNoResidue` (which expects an empty pinned workspace) could never pass on this host. Every drive assertion before it passed: exit code 0, handshake, and exactly the six tool names. The error, verbatim:

```
AssertionError [ERR_ASSERTION]: residue after realm down: the pinned workspace holds 7 entries: backups, corpus-inbox, realm-refresh-scratch, release-src, repos, repos-bobtail, worktrees
    at runHostProduction (file:///<workspace>/dist/test/support/host-live.js:1260:12)
```

Cleanup of that run left no residue: no `host-boot-muse-code-*` project directory under the workspace root, no new container (only the 3 pre-existing `realm-p*` peer-session containers), no `muse-code.receipt.json` in the state-dir hosts directory (only `omp.receipt.json` remained), and the operator's real `~/.config/muse/settings.json` untouched (sha256 `38c2251bf16228961f6f148a871f2323127141c00fee3795ba214fe9b4793a97` before and after).

## Host stack (observed, step 1 of the brief)

The stack was **already up**; nothing was brought up for this proof. Observed before the drive:

| Fact | Observed value |
|---|---|
| `realm doctor` (exit 0) | `podman` pass (`Podman 5.4.2`); `podman-service` pass; `openshell` pass (pinned flags listed); `control-channel` pass (run dir 0700, control socket accepts); `driver-socket` pass (0600 sockets, parent 0700); `gateway` pass (certificate chains to `REALM_DRIVER_GATEWAY_CA`); `policy-file`/`state-dir`/`session-store`/`kernel-hardening` pass. Warns only: `agentos` — “no session selected, so AgentOS liveness is not known”; `host-binaries` — “supervisor is not configured or not executable”; `runtime-roots` — secret/sandbox roots defaulted under stateDir. |
| `openshell status` | Gateway `realm-root`, `https://127.0.0.1:17674`, Status **Connected**, Authenticated (mTLS), Version **0.1.5**. |
| `podman --version` | `podman version 5.4.2` (5.x confirmed). |
| Compute driver | `/usr/bin/node <workspace>/dist/src/runtime/driver/main.js` (root, pid 1153582), binding `<state-dir>/gateway/driver.sock`. |
| `realm status` (cwd, no `--workspace`) | `unbound` / "realm disconnected" for the workspace root (no session selected — expected; the production drive attaches cold to its own new project directory). |
| Sandbox image (driver config) | `localhost/realm-agentos@sha256:b5442fbae403252cd731a6c91dd7f37a59d40ae6cfd7298e057dc8dc59343716` (also `podman images`: digest `sha256:b5442fba...59343716`, `localhost/realm-agentos:build`). Source config: `<config-home>/realm/config.json` (`stateDir: <state-dir>`, `workspaceRoot: <workspace-root>`). |
| Running containers at drive time | 3 pre-existing peer-session containers (`realm-p4e622ec9f33a`, `realm-p523b38a4814c`, `realm-p87e3ee163a57`), all the image above, Up. Not created by this proof. |
| Real `muse` binary | `<home>/.local/bin/muse` → `Muse Code 1.4.25 (1.4.25-R9361.1)`. The suite's recorded version is `1.4.23`; the run used 1.4.25, recorded and never skipped for a version difference. |
| Permission/process sanity | No `muse-code.receipt.json` in the shared hosts dir before the run, so the production gate did not refuse. |

## Exact commands run (step 2 of the brief)

All times UTC, host wall clock. The production drive is the existing scenario in `test/integration/host-live-muse.test.ts` → `runHostProduction` (`test/support/host-live.ts`), i.e. `muse exec --provider echo --trust-workspace "Reply with the single word ready."` (`museProductionDrive`, `test/support/host-live-production.ts`: args `exec --provider echo --trust-workspace`, `restore: [XDG_RUNTIME_DIR, XDG_CONFIG_HOME, REALM_DRIVER_SOCKET]`, no cold-connect bound). The scenario's `XDG_CONFIG_HOME` override for muse-code is honored exactly as `host-live` sets it: the scenario writes its own `realm/config.json` (pinned image, driver's state dir, workspace root) into its isolated config home, creates the `muse/` subdirectory of that one `XDG_CONFIG_HOME` (as OpenCode), copies the operator's openshell gateway registration into the scenario config home, and the wire recorder restores the three server env names to the real `realm mcp --host muse-code` that muse spawns. The operator's real `~/.config/muse/settings.json` is hashed before/after and restored byte-equal (verified here by sha256 before and after).

```
1) node dist/src/cli/main.js doctor
2) podman --version; muse --version; openshell status; node dist/src/cli/main.js status
3) npm run build                                # exit 0 (second run; see notes)
4) REALM_LIVE_PRODUCTION=1 REALM_LIVE_MUSE=1 \
REALM_LIVE_IMAGE="localhost/realm-agentos@sha256:b5442fbae403252cd731a6c91dd7f37a59d40ae6cfd7298e057dc8dc59343716" \
REALM_LIVE_DRIVER_CONFIG=<config-home>/realm/config.json \
REALM_DRIVER_SOCKET=<state-dir>/gateway/driver.sock \
node --test --test-name-pattern="muse production" dist/test/integration/host-live-muse.test.js
5) Isolated list probe (muse tooling only, no daemon/session): mktemp config home with
   scenario-style realm/config.json (copied from the host config home's realm/config.json),
   openshell registration copied, $CFG/muse pre-created, then
   XDG_CONFIG_HOME=$CFG node dist/src/cli/main.js host install muse-code
   XDG_CONFIG_HOME=$CFG muse mcp list --json
   XDG_CONFIG_HOME=$CFG muse mcp get realm --json
   XDG_CONFIG_HOME=$CFG node dist/src/cli/main.js host uninstall muse-code
   followed by removal of the two /tmp proof roots.
```

The first attempt at command 5 failed honestly and is recorded here: with a bare `XDG_CONFIG_HOME` (no `realm/config.json`), the install refused `SCHEMA_INVALID — cannot resolve a state directory (run realm init)` and `muse mcp list --json` printed `{"servers":[]}` (and `muse mcp get realm --json` printed `{"error":{"kind":"not_found","name":"realm"}}`). That is the documented behavior (the scenario home carries the realm config; a host home alone resolves no state dir), and it is why command 5 was re-run with the scenario-style config. The re-run succeeded (below). No state changed in the failed attempt.

## Observed results (verbatim, step 2)

### Production drive (command 4)

`node --test` (one test; the validator test in the same file was filtered out by `--test-name-pattern`). Exit code **1** (cleanup residue assertion, above), total wall **193 s**. Diagnostics, verbatim:

```
muse version observed 1.4.25, recorded 1.4.23
muse-code exec --provider echo --trust-workspace Reply with the single word ready. printed: "echo: Reply with the single word ready."
muse-code exec --provider echo --trust-workspace Reply with the single word ready. returned after 1011 ms; the recorder restored [REALM_DRIVER_SOCKET, XDG_CONFIG_HOME, XDG_RUNTIME_DIR]
muse-code exec --provider echo --trust-workspace Reply with the single word ready. has no cold connect bound; its failure bound is 300000 ms
muse-code wire: host methods [initialize, notifications/initialized, tools/list], tools [exec, list, read, retry, status, write]; the host command took 1011 ms
attribution to muse-code (diagnostic): audit no attach line; presence directories []; attached boot reports 0; the host left before the realm was ready (judged from the wire)
```

- The host methods line is the **verbatim `tools/list` evidence**: muse sent `initialize`, then `notifications/initialized`, then **`tools/list`**, and the server answered with exactly the six Realm tools: **`exec`, `list`, `read`, `retry`, `status`, `write`** — the same six as `REALM_TOOL_NAMES` (`test/support/host-live-session.ts`).
- The command **returned after 1011 ms** (failure bound 300 000 ms; no cold-connect bound applies to muse-code), exit code 0 for the host command itself.
- The attribution diagnostic (“the host left before the realm was ready”) is the **expected by-design** cold-attach outcome for a health-check style drive: the host lists the tools and leaves, and readiness on one connection is proved by the cold-attach probe, not here (`test/support/host-live.ts`, "The host attaches cold").

### Isolated list probe (command 5, second attempt)

```
XDG_CONFIG_HOME=$CFG node dist/src/cli/main.js host install muse-code
{"id":"muse-code","status":"installed","dryRun":false,"actions":[{"path":"settings.json","action":"create","bytes":220}]}

XDG_CONFIG_HOME=$CFG muse mcp list --json
{"servers":[{"args":["mcp","--host","muse-code"],"auth":"none","command":"realm","cwd":null,"disabled_tools":null,"enabled":true,"enabled_tools":null,"env":{},"framing":"auto","headers":{},"name":"realm","required":true,"source":"user","startup_timeout_sec":30.0,"status":"enabled","token":[],"tool_timeout_sec":300.0,"type":"stdio","url":null}]}

XDG_CONFIG_HOME=$CFG muse mcp get realm --json
{"args":["mcp","--host","muse-code"],"auth":"none","command":"realm","cwd":null,"disabled_tools":null,"enabled":true,"enabled_tools":null,"env":{},"framing":"auto","headers":{},"name":"realm","remove_hint":"muse mcp remove realm","required":true,"source":"user","startup_timeout_sec":30.0,"status":"enabled","token":[],"tool_timeout_sec":300.0,"type":"stdio","url":null}

"$CFG/muse/settings.json" after install
{
  "schema_version": 1,
  "mcpServers": {
    "realm": {
      "type": "stdio",
      "command": "realm",
      "args": ["mcp", "--host", "muse-code"],
      "required": true
    }
  }
}

XDG_CONFIG_HOME=$CFG node dist/src/cli/main.js host uninstall muse-code
{"id":"muse-code","status":"removed","dryRun":false,"actions":[{"path":"settings.json","action":"remove","bytes":220}]}
```

- The real `muse` binary lists the Realm entry **verbatim**: `command: "realm"`, `args: ["mcp", "--host", "muse-code"]`, `required: true`, `status: "enabled"`, `source: "user"` — exactly the shipped snippet (`adapters/muse-code/mcp-settings.snippet.json`), written by the real recipe (`realm host install muse-code`).
- Listing started no server and no container (container count stayed at the 3 pre-existing peer containers throughout).
- After uninstall the isolated settings file was removed (seed-only removal, as the recipe documents), the shared hosts dir contained only `omp.receipt.json` again, and the operator's real settings hash was unchanged.

## What did NOT pass (honest statement)

1. The gated test **binary exited 1** on the post-run cleanup assertion quoted in the verdict. The drive (handshake, six tools) is separate from and prior to that assertion; the residue check asserts the pinned workspace root is empty after `realm down`, which cannot hold while the workspace root contains 7 pre-existing operator directories. Whether `isColdStack` / `waitForNoResidue` should tolerate a pre-populated operator workspace root is a test-design question, not a Muse/Realm-tools failure, and is recorded here rather than inferred away.
2. Full attribution did not occur in either run (“audit no attach line”, no presence directory, 0 attached boot reports) because the command drive exits after the tool listing, before the realm becomes ready — the by-design cold-attach behavior. The six-tool listing is unaffected.
3. Build note (timings): the first `npm run build` in this session briefly reported `TS6133 'hostEnvFrom'/'defaultManifestFor'/'HOST_RUNTIMES'/'nullLogger' is declared but its value is never read` (`src/cli/init.ts`) while a peer lane was editing those files in the shared worktree; the immediate re-run exited 0 with no errors. The `dist/` used for the drive is the successful build. This receipt does not re-verify `dist/` freshness against later peer edits.

## Evidence kept

- This receipt: `docs/integration/muse-code-live-proof.md` (verbatim wire/diagnostic lines, verbatim `muse mcp list --json`, image digest, timings, exact gating env).
- No run folder remains: the production drive has no evidence field, and the scenario temp root was removed with the run; both isolated `/tmp` proof roots were removed after recording.
- No code was changed for this receipt. Change set: this file only.

## Environment summary for re-runs

- Liveness gates that must all hold (from `test/support/production-live.ts` `productionSkipReason`): `REALM_LIVE_PRODUCTION=1`, Podman ≥ 5, `REALM_LIVE_IMAGE` = the digest the running driver was given, `REALM_LIVE_DRIVER_CONFIG` absolute to the running driver's `config.json`, `REALM_DRIVER_SOCKET` absolute to the live driver socket, rootless Podman socket under `XDG_RUNTIME_DIR`, `openshell` on PATH, built CLI present. Plus `REALM_LIVE_MUSE=1` and `muse` resolvable on PATH for the muse production tier, and no pre-existing `muse-code.receipt.json` in the shared hosts dir. On this host the values used were those in command 4 above.
