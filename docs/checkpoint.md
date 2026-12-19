# Workspace checkpoints (`realm checkpoint`)

A checkpoint is a full copy of a project's workspace tree, taken and restored on the host. Restore keeps the workspace root directory: it is the same directory afterwards, with the same device and inode. It replaces the entries under that directory with the entries of the checkpoint.

The command is RES-04 (decision D19-6 and D19-9, `docs/integration/runtime-decision.md`).

## Commands

```
realm checkpoint create --workspace <absolute dir> --id <checkpoint-id>
realm checkpoint restore --workspace <absolute dir> --id <checkpoint-id>
realm checkpoint boundary --workspace <absolute dir> --phase <phase> [--label <label>] [--receipt <absolute file>] [--fence <fencing token>]
realm checkpoint boundary --workspace <absolute dir> --phase <phase> [--label <label>] [--iteration <iteration>] [--receipt <absolute file>]
realm checkpoint restore --workspace <absolute dir> --phase <phase> [--label <label>] [--iteration <iteration>]
realm checkpoint lineage (--workspace <absolute dir> | --session <session-id>) [--json]
realm checkpoint verify (--workspace <absolute dir> | --session <session-id>) [--head <hash>]
```

`create` and `restore` are described first; [Phase-boundary snapshots](#phase-boundary-snapshots) and [Lineage](#lineage) describe the other three.

- Both flags are required. Each is given once, in either order.
- `--workspace` is an absolute path. It is resolved to its real path, so a symbolic link to the project names the same session as the project itself.
- `--id` must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`.

A usage error changes nothing. It is reported with exit code 2 when:

- a flag is missing, given twice, or unknown, or a word is extra;
- `--workspace` is relative;
- `--id` is outside the pattern above;
- the state directory cannot be resolved. The runtime config file must be present and valid. The message on stderr names the requirement.

## Output and exit codes

| Exit | Meaning | Output |
| --- | --- | --- |
| 0 | The checkpoint was created, or the workspace was restored. | One JSON line on stdout: `{"command":"create","checkpointId":"<checkpoint-id>","entries":<count>}`. `command` is `create` or `restore`. |
| 1 | A refusal. | The catalogue code on stdout, one line. The reason on stderr. |
| 2 | A usage error. | A usage message on stderr. Nothing is written. |

`entries` counts every path under the workspace root: files, directories and symbolic links. The root itself is not counted.

## Refusals

Each refusal is a catalogue code. The retry column is the catalogue's `retryable` value.

| Code | Retry | What it means |
| --- | --- | --- |
| `REALM_NOT_ACTIVE` | yes | The sandbox could not be proven stopped. The daemon cannot answer: the control socket is absent or refuses the connection for a project that still has a registry entry, or the daemon is silent, answers with an error or drops the connection. For an unregistered project with no daemon, Podman holds a container in any state named `realm-<session id>` or carrying its matching sandbox-name label, cannot be reached, or cannot complete either bounded check with a valid result. See [Stopped projects](#stopped-projects). The code is also what `realm up` gets when a checkpoint holds the session lock. A checkpoint is never refused with this code because of a lock. |
| `LOCK_CONFLICT` | yes | One of these holds. The sandbox is not in the unbound state, so it counts as running. A sandbox start holds the session's lock. Another checkpoint operation holds it. A snapshot saw a workspace entry change during the copy. See [Quiescence](#quiescence). |
| `POLICY_DENIED` | no | The workspace path does not resolve. Or, for a project with no registry entry, the path is outside the policy `workspaceRoots` or outside the configured workspace root. Or the workspace is not the directory that was pinned: it was moved, replaced, or reached through a link. Or the state directory lies inside the workspace root. Or, on restore, the state directory is on a different filesystem from the workspace. |
| `SCHEMA_INVALID` | no | On create, the checkpoint id is already used. On restore, the checkpoint is unknown, its manifest cannot be read or is invalid, or its tree does not match its manifest. A restore refused for the last reason moves nothing. Or, for a project with no registry entry, the policy file cannot be loaded. |
| `PATH_ESCAPE` | no | A source file was swapped for a symbolic link between the scan and the copy. (A link in the workspace that resolves outside the workspace root is recorded as a link with a warning, not refused.) |
| `WRITE_NOT_ATOMIC` | yes | A copy, scan or move failed for a reason outside the catalogue, for example a full disk or a permission error. Or a checkpoint directory could not be created. Or, on restore, the tree did not match its manifest after the move. In that case the tree is moved back. |
| `TOOL_TIMEOUT` | yes | A copy, scan or move step ran for more than five minutes. See [Limits](#limits). |
| `CLEANUP_FAILED` | no | Cleanup failed after the operation. See [Limits](#limits): exit 1 can follow completed work. |

## Quiescence

A checkpoint is taken or restored only while the workspace's sandbox is stopped, and no sandbox start runs at the same time. The one exception is the daemon's phase-boundary snapshot, which is stop-free: see [Phase-boundary snapshots](#phase-boundary-snapshots).

- A sandbox in any daemon state other than unbound counts as running. That covers connecting, active, error and stopping. Both create and restore refuse it with `LOCK_CONFLICT`. Create checks the state before the copy and again after it. Restore checks it before the copy, after the copy, and after the entries move in.
- A sandbox start, `realm up` through its create or hydrate path, holds the session's checkpoint lock while it runs. The lock stays held until the start settles, including any start still in flight. A checkpoint that finds the lock held is refused with `LOCK_CONFLICT` at once. It does not wait.
- A checkpoint holds the same lock for its whole run. A start that finds it held is refused with `REALM_NOT_ACTIVE`. Retry the start after the checkpoint finishes.
- A host process that changes a file and then reverts it during a snapshot is refused with `LOCK_CONFLICT`. The snapshot records the device, inode, size, modification time and change time of every entry before the copy and again after it. A revert still moves the change time, so the difference is seen. These stamps are compared only between those two scans. They are not stored.

## What is captured

The workspace tree below the root: regular files with their content, directories, and symbolic links. Each entry's permission bits are recorded and restored. The root directory itself is not copied, and restore keeps it.

Nothing is filtered by content. The state directory, where the runtime keeps its secrets, is excluded by placement: the state root must lie outside the workspace root, and the library refuses otherwise. Any file inside the workspace is copied, including a credential kept there.

Restore replaces the workspace contents. The current entries under the root are moved aside, the checkpoint's entries move in, and the moved-aside entries are deleted once the restore commits. Anything created in the workspace after the checkpoint is lost.

## Where checkpoints live

```
<state-dir>/checkpoints/<session-id>/<checkpoint-id>/
    manifest.json      the entry list: path, type, mode, size, link target or SHA-256
    tree/              the copy of the workspace tree
<state-dir>/checkpoints/<session-id>/lineage.jsonl
                       the session's lineage graph (see Lineage)
```

- `<state-dir>` is the state directory from the runtime config.
- `<session-id>` is derived from the workspace's real path.
- The `checkpoints` directory, the session directory and each checkpoint directory have mode 0700. `manifest.json` has mode 0600.
- The state directory lies outside every workspace root, as above.

## Stopped projects

`realm down` removes the project's registration, and a stopped project usually has no daemon. Create and restore still work for it. When the workspace has no registry entry, the command pins the workspace itself, in memory, with the rules `realm up` applies to a project it has not seen:

- the real path must lie under the policy file's `workspaceRoots`, and inside the configured workspace root, or the command refuses with `POLICY_DENIED`;
- the session id must be the one the real path derives, or the command refuses with `SCHEMA_INVALID`;
- a policy file or runtime config that cannot be loaded refuses. A runtime config that cannot be loaded is a usage error, exit code 2.

The pin lives only for the command. Nothing is written to the registry and nothing is removed, so there is nothing to clean up, and a command that crashes leaves no registration behind. The library still verifies the pinned directory before every copy and move, so a directory swapped in after the pin is refused with `POLICY_DENIED`.

The sandbox is proven stopped before anything is written, and the proof is repeated on every check the library makes. In order:

1. The daemon answers, and the session's state is `unbound`.
2. There is no daemon, meaning the control socket is absent or refuses the connection, and the entry was pinned in memory. Podman must report no container named `realm-<session id>` and an empty listing for `openshell.ai/sandbox-name=realm-<session id>`. The label query includes containers in every state, even when their actual names differ.
3. A daemon that exists but did not answer, because it timed out, replied with an error or dropped the connection, is never read as "no daemon". The command refuses with `REALM_NOT_ACTIVE` and does not ask Podman.

Each Podman call is bounded separately; the full name and label proof repeats on every library check. A present name, a nonempty label listing, or an unsuccessful, timed-out, malformed or incomplete response refuses with `REALM_NOT_ACTIVE`, without exposing engine output. An engine omission that is not visible in its response cannot be detected by this proof. A silent daemon also refuses with `REALM_NOT_ACTIVE`; a daemon that answers with a state other than `unbound` gives `LOCK_CONFLICT`. Policy and pinning refusals are unchanged.

A project that still has a registry entry is handled as before: the daemon's status call is the only proof, and a daemon that is absent refuses with `REALM_NOT_ACTIVE`. A registration left behind with no daemon, for example by a crash, is therefore refused. Run `realm up` and then `realm down` to clear it, then retry.

## Limits

- **Hard links become separate files.** After a restore, each name that was a hard link is its own file with the same content.
- **Ownership, extended attributes and ACLs are not preserved.** Restored entries belong to the user who runs the command.
- **File times are not restored.** The library sets no times, and restored entries are new inodes.
- **Special files are skipped and reported.** A socket, named pipe or device file in the tree is not captured: it is left out of the manifest and the copy, and the create returns a `POLICY_DENIED: <path>` warning for it. A restore does not bring it back (it is removed with the moved-aside originals). A planted special file therefore cannot block a snapshot, a boundary or a reset; it stays visible as a warning.
- **Symbolic links are recreated, not followed.** A link is recreated with its target text. A link whose target resolves outside the workspace root is recorded as the link it is and reported as a `PATH_ESCAPE: <path>` warning; it is never followed, so nothing outside the root is read or copied. A link whose target loops, cannot be read, or runs through a file is recorded by its literal target.
- **The clean-room staging directory is not workspace content.** `<workspace root>/.realm-clean-rooms` (see `docs/clean-room.md`) is left out of every scan, copy and restore move, and so out of the manifest and the Great Reset workspace digest. A restore neither moves it aside nor deletes it.
- **A snapshot is durable before it is complete.** Every copied file and directory is synced, then the manifest is written to a temporary file, synced, renamed to `manifest.json` and the directories synced, and only then does the lineage node get written. A crash leaves no manifest (a partial, removed by the next create of that id) or a whole one, never a torn one. The restore commit marker is synced the same way.
- **A restore that crashes is recovered by the next operation.** The crash leaves a work directory named `.restore-<random>` in the session directory. The next create or restore for that session recovers it under the lock, after the sandbox check passes and before its own work.
- **A create that crashes leaves a partial checkpoint.** A crash before the manifest is written leaves the checkpoint directory without `manifest.json`. A create with the same id removes that directory under the session lock, then runs. Restore for that id refuses with `SCHEMA_INVALID`, because there is no manifest.
- **A temporary lock file is not swept.** A crash between writing the owner record and publishing the lock leaves a file named `.lock.tmp-<random>` in the session directory. No reader opens it, and the library does not remove it. It can be removed by hand.
- **The state directory must share the workspace's filesystem.** A restore refuses with `POLICY_DENIED` otherwise.
- **Each copy, scan or move step is bounded to five minutes.** A step that runs longer fails with `TOOL_TIMEOUT`. The command then waits for that step to finish before it removes a partial checkpoint or rolls back a restore. A step that never returns therefore also stops the command.
- **Exit 1 can follow completed work, with `CLEANUP_FAILED`.** Three cases:
  - The checkpoint lock could not be removed after the operation. The create or restore itself completed. Until this process exits, the lock still names it. After it exits, the next operation takes the lock over.
  - A restore committed, and its work directory could not be removed. The restore completed. The next operation removes the work directory.
  - A restore failed partway and its rollback could not put the original tree back in full. The restore did not complete. The work directory is kept, and the next operation recovers the original tree.

## Phase-boundary snapshots

`realm checkpoint boundary` takes a snapshot at a phase boundary that a loop declares. It is a thin layer over the checkpoint library above: the copy, the manifest, the lock, the quota gate and every refusal are the library's, and the library's semantics are unchanged.

- `--phase` is required and `--label` is optional. Both must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`. `--workspace` is an absolute path, as for `create`.
- The checkpoint id is derived from the phase and the label (`bnd-` and 24 hex digits), so the snapshot is **idempotent per session, phase and label**: a repeat takes nothing and returns the snapshot it made, with `"reused":true`, even while the sandbox is running. A repeat is refused with `SCHEMA_INVALID` if its checkpoint is gone from the disk or its manifest no longer matches the lineage node, because it would not be the snapshot it claims to be. Use another label for a second snapshot at the same phase. The `bnd-` id form is reserved: a plain `create` that names it is refused with `SCHEMA_INVALID` before anything is written, because a checkpoint with that id is never evicted by the quota gate.
- The sandbox must be stopped, exactly as for `create`. A running sandbox is refused with `LOCK_CONFLICT`, and a sandbox that cannot be proven stopped with `REALM_NOT_ACTIVE`. The boundary does not stop or start a sandbox.
- With a daemon, the command sends the daemon's `snapshot-boundary` control request (selection, `phase`, and optionally `label` and `receiptDigest`). The daemon proves the session stopped from its own controller. Without a daemon the command takes the snapshot in its own process, under the Podman proof described in [Stopped projects](#stopped-projects). A daemon's refusal is the command's result; it is not retried in the process.
- `--receipt` names a binding receipt as `realm preflight` prints it. It is verified at the boundary seam before anything is recorded: a well-formed receipt whose own digest holds (`SCHEMA_INVALID` for a malformed or altered one), signed by the key this state directory trusts, for the `muse-ssh` host and the two-probe check set, naming the selected project's workspace and session, and inside its window with a clock-skew leeway of 30 seconds (`POLICY_DENIED` for any other refusal: forged, foreign-signed, expired, another project's). Its digest is recorded on the node as provenance. The snapshot runs only while the sandbox is stopped, so the binding instance and the live binding, the two facts of `realm preflight --verify` that need a running session, are not checked here; a receipt must therefore still be inside its window (at most one hour) at the boundary. Every verdict, accepted or refused, is a `binding.verify` audit pair and an event, and a verdict the audit chain cannot record is `AUDIT_WRITE_FAILED`.
- One JSON line on stdout, exit 0: `{"command":"boundary","checkpointId":"…","nodeId":"…","phase":"…","label":"…","parents":["…"],"contentDigest":"…","receiptDigest":"…","seq":<n>,"hash":"…","reused":false}`. `label` and `receiptDigest` appear only when given. `hash` is the node's chain hash; a loop that pins it can later detect a truncated lineage (see [Lineage](#lineage)).
- **Atomic.** The checkpoint is published whole by the library, then the lineage node is written. If the node cannot be written, the checkpoint the call just took is removed, so a failed boundary leaves no checkpoint and no node. If a crash falls between the two, the checkpoint stays without a node, and the next call for the same phase and label adopts it with the digest read back from the disk.
- `--iteration` is optional and has the same shape. The checkpoint id is derived from the phase, the label and the iteration (`bnd-` and 24 hex digits), so the snapshot is **idempotent per session, phase, label and iteration**: a repeat takes nothing and returns the snapshot it made, with `"reused":true`, even while the sandbox is running. A loop that re-enters a phase names the attempt with `--iteration` and gets a new snapshot of the state it is in now. A repeat is refused with `SCHEMA_INVALID` if its checkpoint is gone from the disk or its manifest no longer matches the lineage node, because it would not be the snapshot it claims to be. The `bnd-` id form is reserved: a plain `create` that names it is refused with `SCHEMA_INVALID` before anything is written, because a checkpoint with that id is never evicted by the quota gate.
- **A repeat reports staleness.** It compares the workspace with the snapshot it returns and adds `"stale":true|false` to its result; a stale repeat also carries the warning `STALE_BOUNDARY: …` on stderr. A repeat whose comparison could not be made carries no `stale` member and a warning naming the code. Staleness is information, never a refusal: the repeat still returns the first snapshot.
- **The daemon's boundary is stop-free.** A loop holds a live binding at every phase seam, so the daemon takes the snapshot without requiring the sandbox to be stopped. The library copies the workspace directory and refuses the snapshot with `LOCK_CONFLICT` when any entry's device, inode, size, mtime or ctime changed between its scans before and after the copy (see [Quiescence](#quiescence)), so a snapshot that commits is of a tree no writer touched; a busy workspace is retried after its writers pause. It also refuses with `LOCK_CONFLICT` while a crashed restore's work directory is unrecovered, because that recovery moves entries and needs a stopped sandbox. A quota that would need to evict while the session is active is refused, since an active session keeps its data. **Without a daemon** the command takes the snapshot in its own process under the stopped-sandbox proof of [Stopped projects](#stopped-projects): a running sandbox is refused with `LOCK_CONFLICT`, and one that cannot be proven stopped with `REALM_NOT_ACTIVE`. The boundary never stops or starts a sandbox.
- **Rewind.** `realm checkpoint restore --phase <phase> [--label <label>] [--iteration <iteration>]` resolves the boundary through the lineage to its checkpoint and restores it exactly as `restore --id` does: the sandbox must be stopped, so rewinding a live session is `realm down`, `realm checkpoint restore --phase …`, `realm up`. A key the lineage holds no boundary for is `SCHEMA_INVALID`. Only the live segment of a rotated lineage is searched (see [Lineage](#lineage)).
- With a daemon, the command sends the daemon's `snapshot-boundary` control request (selection, `phase`, and optionally `label`, `iteration` and `receiptDigest`). A daemon's refusal is the command's result; it is not retried in the process.
- `--receipt` names a binding receipt as `realm preflight` prints it. It must be a well-formed receipt whose own digest holds and whose workspace and session are the selected project's (`SCHEMA_INVALID` for a malformed or altered receipt, `POLICY_DENIED` for another project's). Its digest is recorded on the node as provenance. Its expiry is not checked, because a receipt issued at the start of a phase may have expired by the end of it.
- One JSON line on stdout, exit 0: `{"command":"boundary","checkpointId":"…","nodeId":"…","phase":"…","label":"…","parents":["…"],"contentDigest":"…","receiptDigest":"…","seq":<n>,"hash":"…","reused":false}`. `label`, `iteration` and `receiptDigest` appear only when given, and `stale` only on a repeat. `hash` is the node's chain hash; a loop that pins it can later detect a truncated lineage (see [Lineage](#lineage)).
- **Atomic.** The checkpoint is published whole by the library, then the lineage node is written, as a child of the lineage head at the time of the snapshot. If the node cannot be written, the checkpoint the call just took is removed under the session lock, and only while no node of the lineage names it (a racing call may have written one); a lock held elsewhere or a lineage that cannot be read leaves the checkpoint where it is, for the retry to adopt. So a failed boundary leaves no checkpoint and no node unless another call's node owns the checkpoint. If a crash falls between the two, the checkpoint stays without a node, and the next call for the same phase and label adopts it with the digest read back from the disk.
- **Retention.** The quota gate never evicts a boundary snapshot or the snapshot a reset node names (the lineage depends on it, and a reset rollback restores from it), whichever entry calls the library with a quota: the held set is read from the session's lineage file. Such snapshots never fill a per-session or whole-state cap: a boundary or pre-reset snapshot (a reset takes its pre-reset snapshot through the same boundary path, phase `reset`, so the same reservation applies) is refused with `POLICY_DENIED` unless the held snapshots, the new one included, still leave room for two evictable checkpoints (the newest, which is never evicted, and the next create), each estimated at the new snapshot's size, under `maxCheckpointsPerSession`, `maxCheckpointBytesPerSession` and `maxStateBytes` (for the whole-state cap, the state with every evictable checkpoint of the session removed). So repeated boundary calls cannot lock out plain creates; the operator removes old boundary checkpoint directories or raises the cap. A plain `create` snapshot stays evictable, oldest first, but only after the new snapshot has committed (a snapshot that fails leaves every older one in place), and each eviction writes one audit line, `checkpoint.evict`, naming the checkpoint id. A removal or audit line that fails after the commit is a warning on the result (`CLEANUP_FAILED` or `AUDIT_WRITE_FAILED`), never an error for the committed snapshot. The lineage graph itself records no tombstone for an evicted checkpoint: it is reported as `unavailable` by `verify`, which cannot tell a quota eviction from a deletion.
- Each successful call, a repeat included, writes one audit line, `checkpoint.boundary`, carrying the content digest and no workspace content.

## Lineage

Every session has a lineage graph in `lineage.jsonl`, beside its checkpoints. A node stands for a point in the workspace's history; an edge is the parent relation.

| Node kind | Written by | Parents |
| --- | --- | --- |
| `boundary` | `realm checkpoint boundary` | the lineage head when the snapshot was taken |
| `create` | `realm checkpoint create` and the `checkpoint_create` tool | the lineage head when the snapshot was taken |
| `continuation` | a rotation of the lineage (see below) | none (the root of the live segment) |
| `restore` | `realm checkpoint restore` and the `checkpoint_restore` tool | the node it restored |
| `adopted` | a restore of a checkpoint older than the lineage | none (a root) |
| `reset` | a committed Great Reset (`docs/reset.md`); its checkpoint is the pre-reset snapshot, its label the reset id | the lineage head |

- **A restore never rewrites history.** It appends a new `restore` node whose parent is the node it restored, with that node's content digest. The next snapshot then has the restore node as its parent, so a path from any node back to the root shows every restore it passed through. A restore that committed is never undone because its node could not be written: the failure is one `warning:` line on stderr and the exit code stays 0.
- **A create that cannot be recorded is undone.** If the node cannot be written, the checkpoint the create just took is removed (under the session lock, and only while no node names it) and the create fails, so there is no checkpoint outside the lineage. A create is also refused, before it copies anything, when the existing lineage does not verify.
- **Node ids.** A node's id is its checkpoint id; a checkpoint id that is created again gets the checkpoint id with `:<seq>`, and a restore is `restore:<seq>`. Only the newest node of a checkpoint id is compared with the disk.
- **The file is append-only and hash-chained.** Each line is one node in canonical JSON (keys sorted, no whitespace). It carries `seq` (1-based), `prev` (the hash of the line before it, 64 zeros for the first) and `hash`, the sha256 over the node's canonical body under the domain `realm-lineage-record`. Editing, deleting, reordering or inserting a line breaks the chain at a named line. A write publishes the old file plus one line as a whole new file (temporary file, sync, rename, directory sync) under the session lock, so a failed write leaves the old file intact and no temporary file.
- **What the hash does not prove.** The hash proves self-consistency, not authorship: whoever can write the file can rewrite the whole chain, and a truncated tail still chains on its own. The head is therefore anchored outside the directory: every published node also writes one audit line, `checkpoint.lineage` (the node's chain hash in `sha256`, its seq in `bytes`), into the session's audit chain. `verify` reports an `anchor-mismatch` when the newest anchor found in the audit file's tail window (the last 20000 lines or 8 MiB) is not in the lineage with the hash it was anchored with: a lineage that was deleted or cut back is a finding once one existed, and an absent lineage verifies as empty only while no anchor was written. A process that can rewrite both the audit file and the lineage is not stopped by this; that is the audit chain's own limit. A loop can also record the `hash` of the last node it wrote (the `head` of `lineage` and `verify`) and pass it back as `verify --head`.
- **Rotation.** A lineage file that would pass 16 MiB is not refused. It is archived whole as `lineage.archive-<seq of its head>.jsonl` beside it (kept; Realm never deletes it), and the live file starts again with a `continuation` node: its seq follows the archived head's, its `prev` is the archived head's hash (the chain runs across the files), and it carries that head's checkpoint id and content digest. The node that triggered the rotation is the continuation's child, and both nodes are anchored. Queries, `lineage` and the boundary lookup see only the live segment; `verify` also checks the archive the continuation names (`archive-mismatch` when it is missing, does not verify as a chain or ends at another hash).
- **Content digest.** A node records the sha256 of its checkpoint's `manifest.json`, which is the content identity of the copy. `verify` recomputes it from the disk. It covers the manifest, not the copied tree; a restore compares the tree with the manifest.

### `realm checkpoint lineage`

Prints the graph. `--session <session-id>` names the session directly; `--workspace` derives it as `create` does. No daemon and no sandbox are consulted. With `--json`, one line: `{"command":"lineage","sessionId":"…","head":"<hash>|null","records":<n>,"nodes":[…],"edges":[{"from":"<parent id>","to":"<node id>"}]}`. Without it, a header line (`session <id> head <hash>`) and one tab-separated line per node: `seq`, id, kind, `parents=<ids>`, `phase[/label]`, the first 12 digits of the content digest, and the creation time. A lineage that fails any check is refused with `SCHEMA_INVALID`; run `verify` for the reason.

### `realm checkpoint verify`

Checks the whole lineage and prints one JSON line, `{"command":"verify","sessionId":"…","ok":<bool>,"records":<n>,"head":"<hash>|null","issues":[…],"unavailable":[…]}`. Exit 0 when `ok`, exit 1 otherwise. Each issue is `{"kind":"…"}` with the 1-based `seq` and node `id` where known. The kinds:

| Kind | What it means |
| --- | --- |
| `malformed` | A line is not a valid node, has an unknown key, or the file ends without a newline (a cut tail). |
| `bad-sequence` | A line's `seq` is not its position. |
| `broken-chain` | A line's `prev` is not the hash of the line before it: a line was deleted, inserted or reordered. |
| `bad-hash` | A line's `hash` does not match its fields: the line was edited. |
| `duplicate-id` | Two nodes have the same id. |
| `dangling-parent` | A node names a parent that is not in the file. |
| `forward-parent` | A node names a parent that comes after it. |
| `cycle` | The parent relation has a cycle, which a valid append never makes. |
| `digest-mismatch` | A checkpoint's `manifest.json` no longer hashes to its node's digest, or a restore node's digest differs from the node it restored. |
| `unreadable-checkpoint` | A checkpoint's manifest exists but cannot be read. |
| `head-mismatch` | `--head` was given and the last node's hash is another (a truncated or replaced tail). An empty lineage's head is 64 zeros. |
| `anchor-mismatch` | The audit chain anchored a node (its `seq` is the issue's) that the lineage lacks or holds with another hash: the lineage vanished, was cut back or was replaced. |
| `archive-mismatch` | The archive that the live file's continuation node names is missing, does not verify, or ends at another hash. |

`unavailable` lists checkpoint ids whose directory or manifest is gone from the disk, for example evicted by a quota. That is history, not a failure, and does not change the exit code. An absent lineage verifies as empty only when the audit chain holds no anchor for it.
