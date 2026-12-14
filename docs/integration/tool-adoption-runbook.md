# Tool adoption runbook: why a surface is not in the realm, and what to fix first

Purpose. Adopting Realm under an existing agent tool (a host plugin, an MCP or ACP client, or an SDK surface) fails in a small number of recurring shapes. Each shape looks like "Realm is broken" from the surface, and each has a different cause, a different owner, and a different fix. This runbook names the shapes, the evidence that separates them, and the order to repair them in. One rule holds for every row: a surface is covered only when it holds a live session for the workspace it is editing, and nothing in this runbook lets an operator claim coverage for a surface without that session. The guard is a guard, not containment.

Read `docs/integration/omp-lifecycle-runbook.md` first for its host-safety prerequisites. In particular, starting a daemon (which `realm heal` may do through its ensure seam, and `realm up` always may) reaps every Realm sandbox on the Podman socket it uses. Do not run the repair steps below on a host where another session's sandbox must survive, and never signal a process you did not start.

## Symptom to cause

| Symptom on the surface | Cause | Evidence to read | Repair, in order |
| --- | --- | --- | --- |
| Tool calls refuse with `REALM_NOT_ACTIVE`, or a host write goes through while Realm reports active for another directory | Unbound cwd: the surface runs in a working directory that has no session. A session binds one workspace root (pinned by realpath), under the configured `workspaceRoot` ceiling and the policy `workspaceRoots`; a different directory, however close, is a different bind | `realm status --workspace <cwd>` names no active session for that directory; `realm heal --workspace <cwd>` reports the `workspace-binding` finding failing ("no session record for the workspace") | `realm up --workspace <cwd>` (heal's attach seam does the same bounded `up`). If `up` refuses `POLICY_DENIED` with cause `PATH_ESCAPE`, the directory is outside the policy roots or the configured ceiling: fix the directory choice or the configuration (`realm init` writes both from the same workspace), never the policy mode |
| Realm is active and the guarded surface is contained, but another surface (an SDK call, a subagent, a second tool in the same host) edits the host directly | Guard-exempt surface: that surface has no session/guard link at all. Coverage is per surface and per session, not per host and not per machine | The surface has no Realm session of its own; heal leaves `workspace-binding` in its remaining failures and prints the notice "guard not containment for this surface: the workspace has no session/guard link, so this surface is not healable and is not claimed healed" | Route the surface through a linked transport (the host plugin, `realm mcp`, or `realm acp`) so its calls arrive on a session. There is no heal repair and no configuration that covers a surface with no link; do not record the workspace as adopted until the surface itself is linked |
| The session is bound but stuck in `error`; every exec fails and doctor's `agentos` item reports `AGENTOS_CRASH_LOOP` with no further distinction | Crash-loop error session: something the supervisor needs before the workload starts is broken, so every exec dies the same way and the code names the loop, not the cause. The proven instance is the untraversable workspace root below | `realm doctor --workspace <cwd>`: read every failing item, not only `agentos`. `workspace-traversable` failing names the root mode and path (worked example below); `agentos` failing alone points at the gateway or driver behind it (`OPENSHELL_GATEWAY_LOST` distinguishes a lost gateway) | Fix the named cause first, then restart the session (`realm down`, `realm up`; heal's restart seam re-ups once per round). Restarting before the cause is fixed only re-enters the loop and burns heal's three repair rounds on a diagnosis that cannot change |
| `up` or an attach refuses with `LOCK_CONFLICT`, or a workspace stays claimed after its owner process died | Stale binding claims: a cross-process binding lock outlived the process that took it | Heal's `binding-claims` finding fails; the claim's owner process is gone (that is what "provably dead" means, and it must be provable, not assumed) | Let heal's reap seam reap provably-dead claims only, then attach again. Never delete lock or claim files by hand and never reap a claim whose owner might be alive: a live claim reaped early admits two writers to one bind. Repair order is diagnose, reap dead claims, attach, restart — in that order, because an attach attempted against a stale claim fails for a reason that looks like a live conflict |
| Inside the realm, `git` or `pnpm` reports command not found (or corepack cannot create its home/cache), or a pnpm install fails with `EACCES` against the npm registry | One of two independent halves is missing: the tool is not baked into the sandbox image, or the policy `egressAllow` does not allow `registry.npmjs.org:443` / `github.com:443` so the install or fetch cannot leave the realm. `git` missing is image-only; a corepack home failure is the pre-Phase-99 image (no `/sandbox` home) | Doctor's `dev-tools` item (last in the report): it passes only when the policy `egressAllow` covers both hosts, and its detail names the in-image requirement, so a pass does not prove the tools are in the image; a warn names the missing host:port, or that no policy file was evaluated | Repair in order: (1) rebuild the image with the dev tools baked in (`npm run build:image`), re-pin the new digest in `config.json` `image`, then `realm down` and `realm up` — an egress fix cannot install a missing binary; (2) if `dev-tools` warns, add the missing rules to the policy file yourself (`{"host": "registry.npmjs.org", "port": 443}` and `{"host": "github.com", "port": 443}`) — heal never edits the policy file — then restart the session; (3) verify inside the realm with one real call (`git --version`, `pnpm --version`, a tiny `pnpm install`) |

## Diagnosis order

Run these in order; each step's answer decides whether the next is meaningful.

1. `realm status --workspace <cwd>` — is there a session for this directory at all, and in what state?
2. `realm doctor --workspace <cwd>` — read the failing items. Doctor runs locally when no daemon answers and says so; the item list is the same.
3. `realm heal --workspace <cwd> --dry-run` — the typed repairs heal would apply, and the findings (`workspace-binding`, `attach-refusal`, `binding-claims`) that need a daemon seam.
4. `realm heal --workspace <cwd>` — apply. Heal re-diagnoses after each round and stops at three; a repair the pinned helpers refuse (a symlink, a foreign owner) is reported as refused with its fixed detail and is never worked around.
5. `realm doctor --workspace <cwd>` again, then one real tool call through the surface, with `realm status` reading active. A green doctor with no call through the surface proves the realm is healthy, not that the surface is adopted.

`realm doctor --fix` is not a substitute for step 4: its safe subset touches only the state directory and its `run` and `sessions` children, and it never chmods a workspace. The only workspace-mode repair Realm performs is heal's one-bit repair in the worked example.

## Worked example: the untraversable workspace root (2026-12-14, live)

Evidence. A production session crash-looped: every supervisor exec died, and the session reported only `AGENTOS_CRASH_LOOP`. The workspace root on the host had mode 0770, owned by `root:root`. The sandbox runs its workload as the sandbox user (uid 1001 in the pinned image), which is neither that owner nor provably in that group, so the sandbox user could not traverse the directory bind-mounted at `/workspace` — every exec failed to `cd` into its workdir before the workload started. A comparable healthy workspace root was 0755. After the operator set the root to 0755 and ran `realm up`, the same session came up active.

What the tools now say. Doctor's `workspace-traversable` item (second to last in the report; `dev-tools` follows it) evaluates the bound root — the `--workspace` root when one is named, else `config.json` `workspaceRoot` — and fails a 0770 root with a detail naming the mode, the path, and the consequence (every supervisor exec fails to cd into `/workspace` and the session reports `AGENTOS_CRASH_LOOP`). Its fix text is `realm heal`. With no bound root configured the item warns that it was not evaluated rather than passing.

The provable bit. Traversal needs execute permission only, not read. Host-side, the one bit that proves the sandbox user can traverse is other-execute: the sandbox gid is not known on the host, so group-execute (the `7` in 0770's middle) proves nothing, and a 0770 root fails the check even though its group may in fact contain the sandbox user. Other-execute grants named lookup and `cd` through the root; it does not grant listing the root, and nothing inside the workspace changes mode.

The repair. `realm heal` sets other-execute on the bound root only — 0770 becomes 0771 — through the doctor's pinned helpers: the parent and the root are pinned with `O_DIRECTORY|O_NOFOLLOW`, identity and owner are verified, and the mode changes by `fchmod` on the pinned descriptor, preserving every other bit. It never recurses, never creates the root, and never changes ownership. A symlinked root refuses (bind the real directory; bound roots are pinned by realpath), as does a foreign-owned or unreadable root; the refusal is reported, not bypassed. Heal then re-diagnoses: the item passes, and only then is a session restart worth attempting.

Operator sequence for this case:

```sh
realm doctor --workspace <cwd>   # workspace-traversable fails: mode 770, path, AGENTOS_CRASH_LOOP
realm heal --workspace <cwd>     # set-workspace-other-execute applied; re-diagnosis passes
realm up --workspace <cwd>       # the session starts against the now-traversable root
realm status --workspace <cwd>   # active
```

Do not substitute a hand-run recursive `chmod -R`, and do not loosen the root further than the repair does: the one bit is the whole requirement, and every additional bit is exposure the sandbox never needed.

## Git and pnpm inside the realm (Phase 99, diagnosed 2026-12-14)

Evidence. In two live realms, `git` and `pnpm` reported command not found, `curl` was missing, and a registry fetch failed with `EACCES`. Corepack was present but its first use failed because `HOME` (`/sandbox`) did not exist, and a first-use download would have needed network egress in any case. The policy template carried no `egressAllow`, so every registry or git fetch was denied even where a tool existed.

Two halves, fixed independently. The tools themselves are baked into the sandbox image (git, pnpm pinned through corepack's offline cache, curl, jq, ripgrep, openssh-client, and a `/sandbox` home owned by the sandbox user); a policy change cannot install a missing binary, so a realm running an older image digest keeps the command-not-found symptom until the image is rebuilt and re-pinned. Egress is the policy half: `realm init` templates now write `egressAllow` for `registry.npmjs.org:443` and `github.com:443`, and existing installs keep their policy file (init never overwrites), so a pre-Phase-99 policy needs the two rules added by hand.

What the tools now say. Doctor's `dev-tools` item (last in the report) evaluates the host-provable half only. It passes when the policy `egressAllow` covers both hosts, and its pass detail names the image requirement — the tools are baked into the image and cannot be probed host-side, so a pass never proves `git` exists inside the realm. It warns, never fails, when no policy file is configured or exists (existing installs), when the policy is present but a required host is missing (the detail names the missing host:port), and when the policy cannot be loaded (the `policy-file` item names that fault). Heal has no repair for this item: editing `egressAllow` into the policy file is manual-only, because heal never edits the policy file or its mode.

Operator sequence for this case:

```sh
realm doctor   # dev-tools warns naming the missing host:port, or passes on egress alone
npm run build:image   # rebuild the image with the dev tools baked in, if the digest predates them
# re-pin the rebuilt digest in config.json "image", and add any missing egressAllow rules to the policy file yourself
realm down
realm up
```

Then verify inside the realm with one real call through the surface (`git --version`, `pnpm --version`, and a tiny `pnpm install` in a scratch project). A green `dev-tools` item plus a missing binary means the image half is still outstanding; an egress `EACCES` with the tools present means the policy half is.
