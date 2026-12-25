// The registry of Phase 26 (TEST-HOST-02): for every host id exactly one record of the evidence facts no code can derive. Everything the
// table knows (home, file, override, binaries, tier, flag, recipe value) is NOT a field here: tests and the support matrix read those from
// HOST_RUNTIMES. What is left is which test files run a host's recipe suite, which snippet documents it, which live spec it has, the dated
// results a person recorded for the gated tiers (T2 and T3), and the reason of an owner-approved deferral. A host that is added without
// its record fails compilation (the type is a full record over HostId); a record that disagrees with the table or points at a missing
// file fails test/host/host-registry.test.ts, which lists every problem at once.
//
// Nothing here is derived, so nothing here may overclaim: a T2 or T3 value is a dated fact with a comment naming its source, and a cell with
// no dated result says "not run" (GAP-26-02). This module sets no gate variable and starts no process.

import type { HostId, InstallRecipe } from "../../src/host/types.js";
import type { LiveHostId } from "./host-live.js";

export type RegistryFamily = InstallRecipe["kind"] | "none";

// A dated host-validator result, hand-entered from the contract page (docs/integration/host-plugin-contract.md, "Evidence tiers").
export interface RegistryT2 {
  readonly date: string;
  readonly version: string;
  readonly result: string;
  readonly command: string;
}

// none-defined: a config-only host has no production tier (OQ-25-09). not-run: no dated result. gap: the tier cannot be run at all.
// rehearsed: a dated live rehearsal exists (the note names it).
export type RegistryT3Status = "none-defined" | "not-run" | "gap" | "rehearsed";

export interface RegistryT3 {
  readonly status: RegistryT3Status;
  readonly note: string;
}

export interface RegistryDeferral {
  readonly reason: string;
  readonly openQuestion: string;
}

export interface RegistryRecord {
  readonly id: HostId;
  // The recipe kind of the table row, or "none" for a deferred host. The completeness test compares it with HOST_RUNTIMES.
  readonly family: RegistryFamily;
  // Repository-relative paths of the test files that run the host's recipe suite. Empty for a deferred host.
  readonly suites: readonly string[];
  // The page under docs/hosts/snippets that documents the host (the three deferred hosts share deferred-hosts.md).
  readonly snippet: string;
  // The host's key in HOST_LIVE, or null when it has no live spec (Omp has its own helpers, test/support/omp-live.ts).
  readonly live: LiveHostId | null;
  readonly t2: RegistryT2 | null;
  readonly t3: RegistryT3;
  readonly deferral: RegistryDeferral | null;
}

function record(init: RegistryRecord): RegistryRecord {
  return Object.freeze({
    ...init,
    suites: Object.freeze([...init.suites]),
    t2: init.t2 === null ? null : Object.freeze({ ...init.t2 }),
    t3: Object.freeze({ ...init.t3 }),
    deferral: init.deferral === null ? null : Object.freeze({ ...init.deferral }),
  });
}

const WAVE2_SUITE = "test/host/wave2-json-recipes.test.ts";

// 25-CONTEXT OQ-25-09 and docs/integration/host-plugin-contract.md ("no wave 2 host other than Muse Code, Prime Agent and Grok Build has a production tier").
const WAVE2_T3: RegistryT3 = { status: "none-defined", note: "config-only host: no production tier is defined (OQ-25-09)" };

// The three deferrals were approved by the owner on 2026-11-17 (docs/hosts/snippets/deferred-hosts.md); each lift condition lives there.
const DEFERRED_T3: RegistryT3 = { status: "gap", note: "deferred host: no recipe exists, so no tier can run" };

export const HOST_REGISTRY: Readonly<Record<HostId, RegistryRecord>> = Object.freeze({
  // Source: 22-VERIFICATION (live rehearsal, 2026-11-17, Omp 18.22.0, production stack) and GAP-23-04 (the rehearsal predates the Phase 23 boot path).
  omp: record({
    id: "omp",
    family: "bundle-copy",
    suites: ["test/host/omp-recipe.test.ts"],
    snippet: "omp.md",
    live: null,
    t2: null,
    t3: { status: "rehearsed", note: "Omp 18.22.0, Phase 22 live rehearsal 2026-11-17; predates the Phase 23 boot path (GAP-23-04)" },
    deferral: null,
  }),
  // Source: contract page, "Evidence tiers" (Phase 24 table): T2 ran live 2026-11-17, Claude Code 2.1.322, 3 of 3 passed, run twice. T3: the production tier exists and
  // records the wire (Phase 31); no dated result yet, and plan 31-02 (a human-owned window on the realmlive account) writes it.
  claude: record({
    id: "claude",
    family: "json-merge",
    suites: ["test/host/claude-recipe.test.ts"],
    snippet: "claude-code.md",
    live: "claude",
    t2: { date: "2026-11-17", version: "2.1.322", result: "3 of 3 passed, run twice", command: "claude mcp get, claude mcp list" },
    t3: { status: "rehearsed", note: "Claude Code 2.1.322, 2026-11-18, production stack (realmlive account, Podman 5.7.1), cold attach with no warm-up and a new project directory (GAP-31-04, GAP-23-02 closed): claude mcp list connected and returned after 2438 ms against the 25000 ms bound, the wire shows server/discover then tools/list and the six Realm tools, the host left before the realm was ready by design, clean before and after (0 containers, 0 sandboxes, empty workspace); the direct cold attach probe passed on the same stack (handshake answered while realm status was not active, calls in the window refused REALM_NOT_ACTIVE with retryable true, the same process served a call after ready); the validator tier passed 3 of 3 the same day; evidence kept outside the repository" },
    deferral: null,
  }),
  // Source: contract page, Phase 24 table: T2 ran live 2026-11-18 with a scratch install of 1.19.5 (3 of 3 passed). T3: the production tier ran live 2026-11-18 (Phase 31 window 7).
  opencode: record({
    id: "opencode",
    family: "json-merge",
    suites: ["test/host/opencode-recipe.test.ts"],
    snippet: "opencode.md",
    live: "opencode",
    t2: { date: "2026-11-18", version: "1.19.5", result: "3 of 3 passed (scratch install outside the repository, owner approved)", command: "opencode mcp list" },
    t3: { status: "rehearsed", note: "opencode 1.19.5, 2026-11-18, production stack (realmlive account, Podman 5.7.1), cold attach with no warm-up and a new project directory (GAP-31-04, GAP-23-02 closed): opencode mcp list reported realm connected and returned after 2155 ms against the 25000 ms bound, the wire shows initialize, notifications/initialized and tools/list and the six Realm tools, the host left before the realm was ready by design, clean before and after (0 containers, 0 sandboxes, empty workspace); the validator tier passed 3 of 3 the same day; evidence kept outside the repository" },
    deferral: null,
  }),
  // Source: contract page, Phase 25 table (T2: kilo mcp list, no result recorded) and OQ-25-09.
  kilo: record({ id: "kilo", family: "json-merge", suites: [WAVE2_SUITE], snippet: "kilo.md", live: "kilo", t2: null, t3: WAVE2_T3, deferral: null }),
  // Source: contract page, Phase 24 table: T2 ran live 2026-11-17, codex-cli 0.154.0, 5 passed, 0 failed, 2 skipped (production tiers), after the
  // header-owned recipe merged; get and list parse only. T3: the Phase 31 session tier (codex exec against a refusing loopback provider) passed on the production stack on 2026-11-18, after the exit-race fix.
  codex: record({
    id: "codex",
    family: "toml-table",
    suites: ["test/host/codex-recipe.test.ts"],
    snippet: "codex.md",
    live: "codex",
    t2: {
      date: "2026-11-17",
      version: "0.154.0",
      result: "5 passed, 0 failed, 2 skipped (production tiers), after the header-owned recipe",
      command: "codex mcp get, codex mcp list (parse only)",
    },
    t3: { status: "rehearsed", note: "codex-cli 0.154.0, 2026-11-18, production stack (realmlive account, Podman 5.7.1), cold attach with no warm-up and a new project directory (GAP-31-04, GAP-23-02 closed): the production tier passed, the codex exec host command ended after 896 ms (the session drive; the connect bound is 25000 ms), launched realm mcp --host codex against a refusing loopback provider and showed initialize, notifications/initialized and tools/list and the six Realm tools on the wire, the host left before the realm was ready by design, clean before and after, no model turn and no tool call; the validator tier (2) and the validator session tests (2) passed the same day; the validator session result of 2026-11-17 (2 of 2) stands; evidence kept outside the repository" },
    deferral: null,
  }),
  // Source: contract page, Phase 25 table (T2: copilot mcp get realm and list, parse only, no result recorded) and OQ-25-09.
  copilot: record({ id: "copilot", family: "json-merge", suites: [WAVE2_SUITE], snippet: "copilot.md", live: "copilot", t2: null, t3: WAVE2_T3, deferral: null }),
  // Source: contract page, Phase 25 table: documented-only (`agy` never run), no gated tier; HOST_LIVE has no entry for it (ANTIGRAVITY_GAP).
  antigravity: record({
    id: "antigravity",
    family: "json-merge",
    suites: [WAVE2_SUITE],
    snippet: "antigravity.md",
    live: null,
    t2: null,
    t3: WAVE2_T3,
    deferral: null,
  }),
  // Source: contract page, Phase 25 table (T2: agent mcp list, no result recorded) and OQ-25-09.
  cursor: record({ id: "cursor", family: "json-merge", suites: [WAVE2_SUITE], snippet: "cursor.md", live: "cursor", t2: null, t3: WAVE2_T3, deferral: null }),
  // Deferred, owner-approved 2026-11-17 (25-CONTEXT D-25-02, OQ-25-01): deferred-hosts.md, "windsurf (renamed Devin Desktop)".
  windsurf: record({
    id: "windsurf",
    family: "none",
    suites: [],
    snippet: "deferred-hosts.md",
    live: null,
    t2: null,
    t3: DEFERRED_T3,
    deferral: { reason: "the product was renamed and two different MCP files now exist, so the recipe target is ambiguous and the IDE was not observed", openQuestion: "OQ-25-01" },
  }),
  // Source: contract page, Phase 25 table (T2: auggie mcp list, parse only, no result recorded) and OQ-25-09.
  augment: record({ id: "augment", family: "json-merge", suites: [WAVE2_SUITE], snippet: "augment.md", live: "augment", t2: null, t3: WAVE2_T3, deferral: null }),
  // Deferred, owner-approved 2026-11-17 (25-CONTEXT D-25-02, OQ-25-02): deferred-hosts.md, "trae".
  trae: record({
    id: "trae",
    family: "none",
    suites: [],
    snippet: "deferred-hosts.md",
    live: null,
    t2: null,
    t3: DEFERRED_T3,
    deferral: { reason: "no documented global MCP file exists for the IDE", openQuestion: "OQ-25-02" },
  }),
  // Source: contract page, Phase 25 table: qwen mcp list ran live 2026-11-17 through the gated wave 2 validator tier (REALM_LIVE_QWEN=1): PASS, Qwen Code
  // 0.22.0 only (evidence kept outside the repository).
  qwen: record({
    id: "qwen",
    family: "json-merge",
    suites: [WAVE2_SUITE],
    snippet: "qwen.md",
    live: "qwen",
    t2: {
      date: "2026-11-17",
      version: "0.22.0",
      result: "PASS; covers 0.22.0 only",
      command: "qwen mcp list (launches), gated wave 2 validator tier, REALM_LIVE_QWEN=1",
    },
    t3: WAVE2_T3,
    deferral: null,
  }),
  // Source: contract page, Phase 25 table: hermes mcp list and hermes mcp test realm; passed 2026-11-18 (Phase 36) after the gate bootstraps a fresh data root (a fresh root fails --version until bootstrapped).
  hermes: record({
    id: "hermes",
    family: "yaml-map",
    suites: ["test/host/hermes-recipe.test.ts"],
    snippet: "hermes-agent.md",
    live: "hermes",
    t2: {
      date: "2026-11-18",
      version: "0.23.1",
      result: "PASS; covers 0.23.1 only",
      command: "hermes mcp list, hermes mcp test realm (launches), gated wave 2 validator tier, REALM_LIVE_HERMES=1",
    },
    t3: WAVE2_T3,
    deferral: null,
  }),
  // Source: contract page, Phase 25 table (T2: codebuddy mcp list, no result recorded) and OQ-25-09. shadows.test.ts covers the shadow guard on fixture rows.
  codebuddy: record({
    id: "codebuddy",
    family: "json-merge",
    suites: ["test/host/codebuddy-recipe.test.ts", "test/host/shadows.test.ts"],
    snippet: "codebuddy.md",
    live: "codebuddy",
    t2: null,
    t3: WAVE2_T3,
    deferral: null,
  }),
  // Source: contract page, Phase 25 table (T2: cline config mcp --json, parse only, no result recorded) and OQ-25-09.
  cline: record({ id: "cline", family: "json-merge", suites: [WAVE2_SUITE], snippet: "cline.md", live: "cline", t2: null, t3: WAVE2_T3, deferral: null }),
  // Source: the Phase 43 live window of 2026-11-18 (43-02) and the Phase 47 window of 2026-11-19 (47-02, 47-04): the legacy Python Kimi CLI 1.51.0 from scratch installs outside the repository. T2 ran (2 of 2 passed, on both days).
  // T3 did NOT pass its bound: the note starts with "rehearsal failed", which the wave 1 page test reads as the failed disposition. On 2026-11-19 three default cold runs were answered with the six tool names but each exceeded the test's own 25000 ms bound, so the tier is not recorded as passed; the 2026-11-18 failure stays named, its cause is not established.
  kimi: record({
    id: "kimi",
    family: "json-merge",
    suites: ["test/host/kimi-recipe.test.ts"],
    snippet: "kimi.md",
    live: "kimi",
    t2: {
      date: "2026-11-19",
      version: "1.51.0",
      result: "2 of 2 passed, first on 2026-11-18 and again on 2026-11-19 with the same result (validator 1 of 1: kimi mcp list prints realm, kimi mcp test launches the registered argv, kimi mcp remove leaves status drifted; validator session 1 of 1: kimi mcp test against a fake MCP server saw initialize, notifications/initialized and tools/list and the six tools; scratch install outside the repository, the archived legacy product)",
      command: "kimi mcp list, kimi mcp test, kimi mcp remove",
    },
    t3: {
      status: "gap",
      note: "rehearsal failed: kimi 1.51.0 (the archived legacy Python CLI; Kimi Code is the supported product), production stack (realmlive account, Podman 5.7.1), cold attach with no warm-up and a new project directory. 2026-11-18: kimi mcp test realm exited 0 after 18225 ms, below the 25000 ms bound, and the wire shows initialize, notifications/initialized and tools/list but no tool names answered through the recorder, so the six-tools assertion failed. 2026-11-19 (Phase 47 window, default drive, all three names restored, three cold runs): the client printed the connected line and the six tool names and the recorder logged the six names in all three runs (wire classification ANSWERED 3 of 3), but each run exceeded the test's own 25000 ms cold connect bound (28804, 31393 and 32301 ms on a loaded host; the legacy client alone against a fake MCP server takes about 30 s), so the tier did NOT pass its bound and is not recorded as passed. The failure of 2026-11-18 was not reproduced (NOT-REPRODUCED) and its cause is not established (GAP-43-03 narrowed, never closed). Environment ablation of 2026-11-19, diagnostic variants and never the tier: XDG_CONFIG_HOME and XDG_RUNTIME_DIR are needed to reach this non-default stack, REALM_DRIVER_SOCKET is not, and with nothing restored the stack is not reached; kimi forwards only HOME and PATH to a stdio server and does not expand references in an env value, so no recipe env block is possible and the recorder restores the names for the server (GAP-43-01: manual workaround kimi mcp add --env NAME=VALUE with the exact names; an install-time capture capability is planned in its own later phase); the validator tier passed 2 of 2 on both days; the network use of the CLI is not measured (GAP-43-02); evidence kept outside the repository",
    },
    deferral: null,
  }),
  // Source: the Phase 43 live window of 2026-11-18 (43-02): Kimi Code 2.6.3 from an npm scratch install outside the repository. No host validator command exists
  // (`kimi mcp` is an unknown command, pinned by the validator test), so T2 is a session proof; T3 ran and passed.
  "kimi-code": record({
    id: "kimi-code",
    family: "json-merge",
    suites: ["test/host/kimi-recipe.test.ts"],
    snippet: "kimi.md",
    live: "kimi-code",
    t2: {
      date: "2026-11-18",
      version: "2.6.3",
      result: "2 of 2 passed, as a session proof because no host validator command exists (validator 1 of 1: kimi doctor exits 0 and kimi mcp is an unknown command; validator session 1 of 1: kimi -p against a refusing loopback provider launched the registered server, which saw initialize, notifications/initialized and tools/list and the six tools, session ready after 12005 ms, the provider saw 0 requests; scratch install outside the repository)",
      command: "kimi -p session, kimi doctor",
    },
    t3: {
      status: "rehearsed",
      note: "Kimi Code 2.6.3, 2026-11-18, production stack (realmlive account, Podman 5.7.1), cold attach with no warm-up and a new project directory: a kimi -p session against a loopback provider that refuses every request launched realm mcp --host kimi-code, the wire shows initialize, notifications/initialized and tools/list and the six Realm tools; the host command took 37405 ms because Kimi Code keeps retrying its model request, so the drive ended it after the boot was observed (the 25000 ms bound applies to the command drive of kimi only); the provider saw 6 requests, all carrying the one fixed placeholder key and from loopback peers; Kimi Code forwards its whole environment to the server, so the name of the placeholder key reaches realm mcp; the validator tier passed 2 of 2 the same day; no model turn and no tool call (GAP-31-02); the network use of the CLI is not measured (GAP-43-02); evidence kept outside the repository",
    },
    deferral: null,
  }),
  // Deferred, owner-approved 2026-11-17 (25-CONTEXT D-25-02, OQ-25-03): deferred-hosts.md, "zcode".
  zcode: record({
    id: "zcode",
    family: "none",
    suites: [],
    snippet: "deferred-hosts.md",
    live: null,
    t2: null,
    t3: DEFERRED_T3,
    deferral: { reason: "the native config is owned by a GUI application and cannot be observed", openQuestion: "OQ-25-03" },
  }),
  // Source: contract page, Phase 25 table (T2: pi mcp list, launches, skips below pi 1.3.0, no result recorded) and OQ-25-09.
  pi: record({ id: "pi", family: "json-merge", suites: [WAVE2_SUITE], snippet: "pi.md", live: "pi", t2: null, t3: WAVE2_T3, deferral: null }),
  // Source: 40-CONTEXT D-40-02 and D-40-07 (the Phase 40 evidence E-40-02 to E-40-05). Live stays null (D-40-07: the test has a file of its own), so the T2
  // text names the gate and the test file. Ran 2026-11-18 in an isolated home with a stub realm (no production stack): PASS. T3: Phase 48 window
  // 2026-11-19 (48-03): passed cold, Muse Code 1.4.24; the runtime tier is proven under owner decision OD-48-1 (plan 48-04).
  "muse-code": record({
    id: "muse-code",
    family: "json-merge",
    suites: ["test/host/muse-code-recipe.test.ts"],
    snippet: "muse-code.md",
    live: null,
    t2: {
      date: "2026-11-18",
      version: "1.4.23",
      result: "PASS; covers 1.4.23 only; the real recipe install equals the snippet, the entry stayed value-identical after muse mcp add, exec launched it with mcp --host muse-code and listed six tools, uninstall removed the seed-only file (gate REALM_LIVE_MUSE=1, test/integration/host-live-muse.test.ts)",
      command: "realm host install muse-code, muse mcp list/get, muse mcp add, muse exec --provider echo, realm host uninstall (launches), gated test/integration/host-live-muse.test.ts, REALM_LIVE_MUSE=1",
    },
    t3: {
      status: "rehearsed",
      note: "Muse Code 1.4.24, 2026-11-19, production stack (realmlive account, Podman 5.7.1), cold attach with no warm-up and a new project directory: muse exec --provider echo --trust-workspace returned after 5891 ms against the 300000 ms failure bound, the wire shows initialize, notifications/initialized and tools/list and the six Realm tools, the host left before the realm was ready by design, zero live sessions and an empty presence directory afterwards, clean before and after; the validator tier passed the same day; evidence kept outside the repository",
    },
    deferral: null,
  }),
  // Source: Phase 88 (HITL 2026-12-10) as amended by the session-wide lane. The muse.ai SSH profile as a config-only host: unproven tier, no live run claimed, so
  // T2 is null (not run) and T3 is the wave-2 `none-defined` cell. Suites: the purpose-built ssh-forced-command suite for the row.
  "muse-ssh": record({
    id: "muse-ssh",
    family: "ssh-forced-command",
    suites: ["test/host/muse-ssh-recipe.test.ts"],
    snippet: "muse-ssh.md",
    live: null,
    t2: null,
    t3: WAVE2_T3,
    deferral: null,
  }),
  // Source: 40-CONTEXT D-40-02 (E-40-06). Its live tier is the wave-2 table (D-40-07). Ran 2026-11-18 in an isolated home with a stub realm: PASS.
  // T3: 48-01 blocker B-48-02 (no credential-free command starts the registered server), recorded as a gap.
  "prime-agent": record({
    id: "prime-agent",
    family: "json-merge",
    suites: ["test/host/prime-agent-recipe.test.ts"],
    snippet: "prime-agent.md",
    live: "prime-agent",
    t2: {
      date: "2026-11-18",
      version: "0.10.2",
      result: "PASS; covers 0.10.2 only; the host's own add left Realm's entry value-identical (status installed)",
      command: "prime-agent mcp list, prime-agent mcp get realm (parse only), prime-agent mcp add, gated wave 2 validator tier, REALM_LIVE_PRIME_AGENT=1",
    },
    t3: {
      status: "gap",
      note: "B-48-02: no credential-free command starts the registered server on Prime Agent 0.10.2 (observed 2026-11-19, Phase 48 plan 48-01): mcp list, get, add, remove, status and doctor read or write the file and start nothing, and a start needs a model tool call, so no production tier can be run without a model credential",
    },
    deferral: null,
  }),
  // Source: 40-CONTEXT D-40-02 (E-40-07 to E-40-09). Its live tier is the wave-2 table (D-40-07). Ran 2026-11-18 in an isolated home with a stub realm: PASS.
  // T3: Phase 50 window 2026-11-19 (50-WINDOW.md): production passed cold after the GAP-48-03 harness fix (create <grok-home>/.grok in
  // productionOverrides); the both-files attribution and the Claude-alone control failed on the mandatory audit assertion (cold doctor leaves early).
  "grok-build": record({
    id: "grok-build",
    family: "toml-table",
    suites: ["test/host/grok-build-recipe.test.ts"],
    snippet: "grok-build.md",
    live: "grok-build",
    t2: {
      date: "2026-11-18",
      version: "1.0.77",
      result: "PASS; covers 1.0.77 only; the host's own add left the Realm table byte-identical (status installed)",
      command: "grok mcp list, grok mcp doctor (launches), grok mcp add, gated wave 2 validator tier, REALM_LIVE_GROK_BUILD=1",
    },
    t3: {
      status: "rehearsed",
      note: "Grok Build 1.0.77, 2026-11-19, production stack (realmlive account, Podman 5.7.1), cold attach with no warm-up and a new project directory: grok mcp doctor exited 0 after 525 ms against the 300000 ms failure bound, printed the checks [command found, server started, handshake OK, N tools discovered], the wire shows initialize, notifications/initialized and tools/list and the six Realm tools, the recorder restored HOME, attribution diagnostic left before the realm was ready by design (audit no attach line, no presence directories, 0 attached boot reports), clean before and after (0 containers, empty workspace, no daemon, real Grok config.toml and Claude file absent before and after); the both-files attribution failed the mandatory audit (host command 303 ms, the same complete wire, audit no attach line, no presence directories, 0 attached boot reports) and the Claude-alone control failed the same audit (402 ms, the same complete wire, presence claude-active, audit no attach line, 0 attached boot reports), both the cold case the harness predicts; evidence kept outside the repository",
    },
    deferral: null,
  }),
  // Claude Duet (realm-audit Q13): a host id for attribution and receipts; no MCP configuration file is documented for it.
  duet: record({
    id: "duet",
    family: "none",
    suites: [],
    snippet: "deferred-hosts.md",
    live: null,
    t2: null,
    t3: DEFERRED_T3,
    deferral: { reason: "no MCP configuration file is documented for Claude Duet; it launches realm mcp --host duet itself", openQuestion: "OQ-DUET-01" },
  }),
});

// The source text without block comments and without full-line double-slash comments, so a source check never matches a comment (a lesson of
// Phase 24: a grep over raw source found a define call inside a comment). A trailing comment on a code line stays.
export function codeOnly(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
}
