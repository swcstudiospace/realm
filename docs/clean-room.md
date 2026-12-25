# Clean-room verification sandboxes

Realm 20, E14 (SPE-51412). `realm verify-clean` runs one verification command in a one-shot, ephemeral sandbox built
from a copy of a checkpoint or a git ref of the bound workspace, and returns a self-verifying receipt.

```
realm verify-clean --workspace <absolute path> (--checkpoint <id> | --ref <git ref>) [--gate] [--timeout-ms <ms>]
    [--builder-exit <n>] [--builder-output-digest <sha256>] [--host <host id>] -- <argv...>
realm verify-clean --verify <receipt file>
```

The first form needs the daemon (`realm up` for the workspace's control socket) and prints the receipt as JSON on
stdout. It exits 0 only when the command exited 0 and, when a builder result was named, agrees with it; a non-zero exit, a
timeout or a disagreement exits 1 with the receipt still printed; a refusal exits 1 with the catalogue code on stdout. The second form recomputes a receipt's digest and prints the verdict;
exit 0 only when it is valid.

## What the room is

- **A copy, never the workspace.** A checkpoint is copied from the checkpoint store and verified against its manifest
  (every path, type, mode, size, link target and sha256); a git ref is read with `git archive` (objects only, nothing is
  written to the repository or its worktree) and extracted by a bounded extractor that refuses absolute and `..` paths,
  hard links, devices, a path named twice and anything below a link it made. The copy lives under
  `<workspace root>/.realm-clean-rooms/<room id>`, because the compute driver mounts only directories inside the
  configured workspace root. Staging is refused with `POLICY_DENIED` while the requesting workspace, or the workspace of
  any live session, contains that directory (a workspace that is the root itself): the copy would be written into it, or
  that session would mount it and could read another project's copy or change a copy before its sandbox starts. Point
  `workspaceRoot` at a parent of your projects. A session that binds the root after a copy was staged is not seen by this
  check; a copy lives only for its room's own bound.
  A session bound at the root itself never snapshots or resets another session's staged copy: the checkpoint scans, the
  restore moves and the Great Reset workspace digest leave `.realm-clean-rooms` out.
- **Egress denied.** The room's handle is built from the daemon policy with no `egressAllow` rule and without the
  `confinement` key, so no per-phase egress contract is built for it (a merged overlay would otherwise replace the empty
  `egressAllow` in the rendered sandbox policy) and the sandbox's network policy allows nothing. A break-glass grant is
  keyed by session id and the room's id is fresh, so none applies to a room unless the owner approves one for that id.
- **No git credentials.** `gitCredentials` is off and `brokers` is dropped for the room: no broker, no relay, no helper answer.
- **No host secrets.** `credentialAllow` is empty and no shell form is allowed; the room's capability tokens are its own.
- **The isolation is derived, not asserted.** After the room's sandbox is created and before the command runs, the daemon
  derives the receipt's isolation from what the room was actually built with: the egress rules of its policy, whether its
  handle holds a per-phase egress contract, whether `gitCredentials` is enabled, whether its handle brokers anything and
  whether `credentialAllow` is empty. Any of them not isolated ends the call with `POLICY_DENIED`, the sandbox is torn down
  and no command runs and no receipt is issued.
- **The call is exec-equivalent, so it is gated like an exec.** Under capability tokens (the default `enforce`) the
  `verify-clean` frame carries the caller's `token`, which is checked as the `exec` tool: the host profile must grant
  `exec.argv`, the token must verify for the session, and a missing or invalid token is `POLICY_DENIED` (audited like a
  refused tool call). `realm verify-clean --host <id>` attaches as that host and presents its token; the token is never
  printed. A caller is also limited to two rooms in flight at once (by verified host and key id; by the bound session
  with tokens off), so one caller cannot occupy the daemon's sandbox cap; a third concurrent call is `POLICY_DENIED`.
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

`src/core/clean-room-receipt.ts` (contract `realm-clean-room-receipt` version `1.1`): the workspace session id and the
room id; the source (checkpoint id and manifest digest, or ref, **the commit the ref resolved to** and the digest of that
commit's archive: the ref is resolved once with `git rev-parse` and the archive is of that commit, so the ref moving later
changes nothing the receipt cites); the isolation (`egress: denied`, `gitCredentials: off`, `hostSecrets: none`, accepted
only when derived from the applied room as above); `gate` (true when the call was a ref-only gate); `comparison` (null, or
the builder's claimed exit code and optional output digest, whether each matched the room's own result, and `matches`); a digest and a count of the command (the
argv text is not in the receipt); the outcome (`exited` with an exit code, or `timeout` with none); a digest over the
bounded stdout and stderr, their byte count and whether the runner cut them (the output itself is not in the receipt);
the duration; start and finish times; `tornDown: true`; and the canonical content digest. The digest proves the body is
unchanged since issuance, as for the binding receipt: a forged body with a recomputed digest still verifies, so the
receipt is evidence for the loop that asked for it, not a credential.

## Gate mode and the builder comparison

A checkpoint is the builder's whole tree: untracked files, gitignored files, `.env`, `node_modules` and `dist` all come
with it, so a command that passes from a checkpoint can depend on something the commit does not contain. `--gate` refuses a
checkpoint source (`POLICY_DENIED`, before anything is audited or built) and accepts only a git ref, so the room holds only
what the named commit tracks and the receipt records `gate: true`. `--builder-exit <n>` (and optionally
`--builder-output-digest`, the `outputDigest` of the builder's own receipt) names what the builder says the command
produced; the receipt's `comparison` records whether the clean room agrees, and the CLI exits 1 on a disagreement. A
builder that passed where the clean room failed is exactly a mismatch.

## Audit

One admission line and one result line (`verify.clean`) in the bound workspace's audit file, written before anything is
built; the result line carries the outcome code and, on success, the receipt digest and the output byte count. The room's
own exec calls land in the room's session audit file under its sandbox session id.

## Limits

- `git archive` honours the repository's `export-ignore` attributes and rewrites `export-subst` ones (from the committed
  `.gitattributes` and from `.git/info/attributes`, which a builder with write access to the repository can set), so a ref
  verifies the files the archive includes, as rewritten; the receipt's archive digest names that content.
- The archive is taken under the daemon's own git configuration: the workspace's `.git/config`, and any filter driver it defines, is not in force; a filter it configures counts as required, so a file under it that no host driver can produce fails the archive. A repository with object alternates, with a local `include.path`, `includeIf.*`, `extensions.worktreeConfig` or enabled `commit.gpgsign`, or whose `.git` leads outside the bound root (other than a registered linked worktree), is refused.
- A checkpoint-sourced receipt is not a pristine-tree claim; use `--gate` for that.
- A git archive is held in memory up to 128 MiB and a checkpoint copy runs under the checkpoint library's own bounds.
- The command is bounded by the exec path's 30 s, so long test suites do not fit; split them or run them in a bound session.
