# Clean-room verification sandboxes

Realm 20, E14 (SPE-51412). `realm verify-clean` runs one verification command in a one-shot, ephemeral sandbox built
from a copy of a checkpoint or a git ref of the bound workspace, and returns a self-verifying receipt.

```
realm verify-clean --workspace <absolute path> (--checkpoint <id> | --ref <git ref>) [--timeout-ms <ms>] -- <argv...>
realm verify-clean --verify <receipt file>
```

The first form needs the daemon (`realm up` for the workspace's control socket) and prints the receipt as JSON on
stdout. It exits 0 only when the command exited 0; a non-zero exit or a timeout exits 1 with the receipt still printed;
a refusal exits 1 with the catalogue code on stdout. The second form recomputes a receipt's digest and prints the verdict;
exit 0 only when it is valid.

## What the room is

- **A copy, never the workspace.** A checkpoint is copied from the checkpoint store and verified against its manifest
  (every path, type, mode, size, link target and sha256); a git ref is read with `git archive` (objects only, nothing is
  written to the repository or its worktree) and extracted by a bounded extractor that refuses absolute and `..` paths,
  hard links, devices, a path named twice and anything below a link it made. The copy lives under
  `<workspace root>/.realm-clean-rooms/<room id>`, because the compute driver mounts only directories inside the
  configured workspace root. A bound workspace that contains that directory (the workspace is the root itself) is
  refused with `POLICY_DENIED`: the copy would be written into it. Point `workspaceRoot` at a parent of your projects.
- **Egress denied.** The room's handle is built from the daemon policy with no `egressAllow` rule and without the
  `confinement` key, so no per-phase egress contract is built for it (a merged overlay would otherwise replace the empty
  `egressAllow` in the rendered sandbox policy) and the sandbox's network policy allows nothing. A break-glass grant is
  keyed by session id and the room's id is fresh, so none applies to a room unless the owner approves one for that id.
- **No git credentials.** `gitCredentials` is off and `brokers` is dropped for the room: no broker, no relay, no helper answer.
- **No host secrets.** `credentialAllow` is empty and no shell form is allowed; the room's capability tokens are its own.
- **One command**, through the existing exec path (`dispatcher.call({ exec: { argv } })`), under that path's 30 s bound.
  `--timeout-ms` may lower it (default 25 s, maximum 30 s). Writes inside the room land in the copy, which is discarded.

## The cap

The room reserves one slot in the daemon's one admission ledger, as a session does. A warm slot is evicted before the
request is refused; at the cap with nothing to evict the request fails closed with the existing capacity refusal
(`POLICY_DENIED`, `(N of M sandboxes active)`). The room's slot is released only after its teardown is proven.

## Teardown

The room is destroyed and its copy removed on success, on a failing or timed-out command and on a failed start. A
teardown that cannot be proven fails the call with `CLEANUP_FAILED` and issues no receipt; the cap slot stays held as
unproven until the daemon's next start reaps it. A daemon that crashes mid-room leaves the room adopted as an ordinary
session whose workspace is under `.realm-clean-rooms`; `realm down --workspace <that path>` ends it. A stage that
outlives its 120 s bound fails the call with `TOOL_TIMEOUT`; the copy it finishes later is removed when the stage settles,
and the daemon start removes any `.realm-clean-rooms/*` copy that no adopted or kept session owns, before it serves.

## The receipt

`src/core/clean-room-receipt.ts` (contract `realm-clean-room-receipt` version `1.0`): the workspace session id and the
room id; the source (checkpoint id and manifest digest, or ref and archive digest); the isolation
(`egress: denied`, `gitCredentials: off`, `hostSecrets: none`, fixed literals); a digest and a count of the command (the
argv text is not in the receipt); the outcome (`exited` with an exit code, or `timeout` with none); a digest over the
bounded stdout and stderr, their byte count and whether the runner cut them (the output itself is not in the receipt);
the duration; start and finish times; `tornDown: true`; and the canonical content digest. The digest proves the body is
unchanged since issuance, as for the binding receipt: a forged body with a recomputed digest still verifies, so the
receipt is evidence for the loop that asked for it, not a credential.

## Audit

One admission line and one result line (`verify.clean`) in the bound workspace's audit file, written before anything is
built; the result line carries the outcome code and, on success, the receipt digest and the output byte count. The room's
own exec calls land in the room's session audit file under its sandbox session id.

## Limits

- `git archive` honours the repository's `export-ignore` attributes, so a ref whose attributes omit files verifies the
  files the archive includes.
- A git archive is held in memory up to 128 MiB and a checkpoint copy runs under the checkpoint library's own bounds.
- The command is bounded by the exec path's 30 s, so long test suites do not fit; split them or run them in a bound session.
