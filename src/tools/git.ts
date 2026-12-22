// The daemon-side git tool (P-SPE-26, ruling B). One tool, `git`, with an op discriminator: the
// minimum operation set that unblocks real work in a bound workspace (status, diff, log,
// branch_list, branch_create, checkout, add, commit, fetch, pull, push). The handler runs
// host-side in the daemon process, like the file tools in workspace.ts, against the session's
// pinned bound root only: no workspace parameter exists, and every argv is constructed here
// from the structured params. There is no shell form and no flag passthrough, so force-push,
// merge, rebase and every other unlisted operation are unrepresentable, not merely refused.
//
// Credentials: this module never sees one. The runner (src/daemon/git-broker-host.ts) spawns
// git on the host with the credential broker's stripped child environment, so the host's own
// credential-helper chain (HTTPS) or the host account's SSH keys answer; key material never
// enters the sandbox, a tool call, or an audit line. Network ops additionally require the
// existing gitCredentials policy enabled with the origin host and repository allowlisted:
// the lists' meaning widens from "the broker may answer" to "git may talk to this host/repo".
//
// Audit: the dispatcher writes the admission/result pair (D-89 stages 4 and 6) with the path
// field carrying the summary built here (op, branch, and for network ops host/repo) — the
// git.credential broker's precedent. Commit message text and diff content never reach a line.

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GitCredentialsPolicy, GitParams, Policy } from "../contract/validate.js";
import type { EventBus } from "../core/events.js";
import type { StateSnapshot } from "../core/state-machine.js";
import type { GateOutcome } from "../lifecycle/mutation-gate.js";
import { execRefusalCode, waitLeavingConnecting } from "./state-wait.js";
import { makeRealmError } from "../core/errors.js";
import type { PinnedRoot } from "../fs/root.js";

// One host git invocation's outcome, as the runner reports it. stderr is a bounded summary
// channel: the runner caps it and the value below caps it again before it reaches a caller.
export interface GitRunOutcome {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

// Runs one constructed argv in the given working directory. Production is runHostGit
// (src/daemon/git-broker-host.ts); a test passes a recording fake.
export type GitRunner = (argv: readonly string[], cwd: string) => Promise<GitRunOutcome>;

// What a git call returns: the op, the branch it ran on when one is known, the capped output,
// and git's exit code. A non-zero exit is a done outcome carrying the failure, exactly as an
// exec result carries its exit code; a refusal (policy, allowlist, shape) is a RealmError.
export interface GitValue {
  readonly op: string;
  readonly branch?: string;
  readonly exitCode: number;
  readonly output: string;
  readonly truncated: boolean;
}

export type GitClass = "read" | "write" | "network";

// The mutation class of an op: read ops are not mutation-gated, write and network ops are.
export function gitClassOf(op: string): GitClass {
  switch (op) {
    case "status":
    case "diff":
    case "log":
    case "branch_list":
      return "read";
    case "branch_create":
    case "checkout":
    case "add":
    case "commit":
      return "write";
    case "fetch":
    case "pull":
    case "push":
      return "network";
    default:
      // An op outside the v1 set classifies as network: the highest tier, never low.
      return "network";
  }
}

// One local-config command the workspace could steer. The bound workspace's .git/config is writable
// through the host-side file tools, and the daemon spawns git with cwd there, so a local entry can run
// a host command (a credential helper, a filter driver, a diff driver, an askPass) or, for network
// ops, rewrite the remote URL. git itself never executes `git config --list`, so reading the local
// config is safe even when it is hostile, and an include.path it pulls in is caught too because the
// list follows includes. Single-valued exec keys (core.sshCommand, core.fsmonitor, core.hooksPath)
// are neutralized by the runner's -c overrides (src/daemon/git-broker-host.ts) instead, so their
// local presence does not refuse the op; the multi-valued or arbitrarily-named helpers below cannot
// be overridden with one -c, so their local presence refuses the whole op.
// A submodule URL is admissible only as a remote transport this scan can name:
// an https/ssh scheme URL (git+ssh/ssh+git included) or an scp-shaped
// user@host:path. Plaintext http:// and git:// are refused: unauthenticated and
// unencrypted, they would let an on-path attacker spoof repository content to an
// allowlisted host. The "::" form
// names a transport command (ext::, fd::), a leading "-" would be parsed as an
// option, and a local path or file: URL (absolute, ./, ../, ~/, or bare) can
// reference paths outside the bound root if any later op dereferences it.
const URL_USER_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
// Underscores are admitted (git/ssh accept them in hostnames, e.g.
// git_host.example.com) and so is a single trailing dot (github.com.).
const URL_HOST_PATTERN = /^[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?)*\.?$/;

function isValidUrlPort(port: string): boolean {
  return /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

function isValidIpv6(inner: string): boolean {
  if (inner === "" || inner.includes("%")) {
    return false;
  }
  try {
    // The URL parser is the authority on IPv6 syntax: it refuses ":::" ,
    // "1::2::3" and short forms like "dead:beef" ssh parses differently.
    const parsed = new URL(`ssh://[${inner}]/`);
    return parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]");
  } catch {
    return false;
  }
}

function isValidUrlHostPort(hostPort: string): boolean {
  if (hostPort === "" || hostPort.startsWith("-")) {
    return false;
  }
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1 || !isValidIpv6(hostPort.slice(1, close))) {
      return false;
    }
    const rest = hostPort.slice(close + 1);
    return rest === "" || (rest.startsWith(":") && isValidUrlPort(rest.slice(1)));
  }
  const parts = hostPort.split(":");
  if (parts.length > 2 || !URL_HOST_PATTERN.test(parts[0] ?? "")) {
    return false;
  }
  return parts.length === 1 || isValidUrlPort(parts[1] ?? "");
}

function isSafeSubmoduleUrl(value: string): boolean {
  const trimmed = value.trim();
  // Backslash, control characters, and '#'/'?' fragments can make git/ssh
  // parse the URL differently from this judgement; refuse them outright.
  // '%' is refused only in the authority (below): a percent-encoded separator
  // such as %40 there can decode to '@' downstream, bypassing the userinfo
  // check, while '%' in the path (repo%20name, owner%2Frepo) is data that
  // parseGitRemote percent-decodes before the allowlist comparison. Only a
  // leading transport-command "::" (ext::, fd::) is refused here: "::" later
  // in a scheme URL's path is data.
  if (trimmed === "" || trimmed.startsWith("-") || /^[^/\s]+::/.test(trimmed) || /[\s\\#?\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed);
  if (scheme !== null) {
    if (!["https", "ssh", "git+ssh", "ssh+git"].includes((scheme[1] ?? "").toLowerCase())) {
      return false;
    }
    // Judge the authority, not just the scheme: a user or host beginning with
    // "-" (ssh://git@-oProxyCommand=evil/repo, ssh://-oProxyCommand=evil@host/repo),
    // password userinfo (https://user:-evil@host/repo), or a non-numeric dash
    // port (ssh://git@host:-oProxyCommand/repo) is an ssh option-injection
    // shape if a later op dereferences the URL.
    const afterScheme = trimmed.slice((scheme[0] ?? "").length);
    const authority = afterScheme.split("/")[0] ?? "";
    const urlPath = afterScheme.slice(authority.length);
    if (authority === "" || authority.includes("%") || !urlPath.startsWith("/") || urlPath.length < 2) {
      return false;
    }
    if (authority.indexOf("@") !== authority.lastIndexOf("@")) {
      return false;
    }
    const at = authority.lastIndexOf("@");
    const user = at === -1 ? undefined : authority.slice(0, at);
    const hostPort = at === -1 ? authority : authority.slice(at + 1);
    if (user !== undefined && !URL_USER_PATTERN.test(user)) {
      return false;
    }
    return isValidUrlHostPort(hostPort);
  }
  // scp-shaped user@host:path; anything else (file:, /abs, ./rel, ../rel, ~/rel, bare) is local.
  // The user and host components are judged too: a@-oProxyCommand=evil:path is refused.
  const scp = /^([^/@:\s]+)@(\[[^\]/\s]+\]|[^/:\s]+):(.+)$/.exec(trimmed);
  if (scp === null) {
    return false;
  }
  const scpPath = scp[3] ?? "";
  return URL_USER_PATTERN.test(scp[1] ?? "") && isValidUrlHostPort(scp[2] ?? "") && scpPath !== "" && !scpPath.startsWith("-");
}

function isDangerousLocalKey(key: string, value: string, isNetwork: boolean, boundRoot: string, credentials?: GitCredentialsPolicy): boolean {
  const lower = key.toLowerCase();
  if (lower === "credential.helper" || (lower.startsWith("credential.") && lower.endsWith(".helper"))) {
    return true;
  }
  if (lower === "core.askpass") {
    return true;
  }
  if (lower.startsWith("filter.")) {
    return true;
  }
  if (lower.startsWith("diff.") && (lower.endsWith(".command") || lower.endsWith(".textconv") || lower === "diff.external")) {
    return true;
  }
  if (lower === "gpg.program" || lower === "gpg.ssh.program" || lower === "commit.gpgsign" || lower === "gpg.format" || (lower.startsWith("gpg.") && lower.endsWith(".program"))) {
    return true;
  }
  // extensions.worktreeConfig is a layout flag, not a command: the runner pins it off for
  // its own invocations (-c extensions.worktreeConfig=false in git-broker-host.ts), so the
  // key cannot pull config into a daemon git run, and assertLocalConfigSafe reads
  // .git/config.worktree directly on every scan, so the judgement depends on neither
  // that pin, the flag's value (including duplicate last-value-wins spellings), nor a
  // runner reporting that scope. Ordinary worktree-using
  // repositories (git worktree writes this key itself) stay admissible.
  // Working-tree and repository redirection (F-4): a bare repository or a worktree pointing
  // anywhere but the bound root would move every later op's tree outside it. The judgement is
  // value-aware because every ordinary repository's local config carries core.bare=false.
  // The runner also pins GIT_WORK_TREE/GIT_CEILING_DIRECTORIES to the bound root, so a value
  // that slips judgement still cannot move the tree; the refusal keeps the two in agreement.
  if (lower === "core.bare") {
    return value.toLowerCase() === "true";
  }
  if (lower === "core.worktree") {
    return value !== boundRoot;
  }
  // The submodule family (F-1): fail closed. Only the registration data git itself
  // writes - submodule.<name>.url, .active and .branch - is admissible (judged below);
  // every other submodule.* key (submodule.recurse, *.update including a custom update
  // command, *.fetchRecurseSubmodules, *.fetchJobs, *.propagateError, *.ignore, ...)
  // is refused, so a key this scan does not enumerate cannot be admitted on the
  // assumption that no op consumes it. Ordinary submodule-using repositories carry
  // only url/active/branch in .git/config and stay admissible. The origin remote's
  // URL is judged separately, at network time, against the gitCredentials allowlist.
  if (lower.startsWith("submodule.")) {
    // Parse submodule.<name>.<setting> as git does (the last dot separates the
    // setting), rather than endsWith on the full key: submodule.url and
    // submodule..url carry no name and are not the plain url setting, and no
    // suffix other than exactly url/active/branch is admitted. The one
    // nameless key git defines, submodule.active (a pathspec pattern), is
    // judged on its value like the named active/branch settings.
    const rest = lower.slice("submodule.".length);
    const dot = rest.lastIndexOf(".");
    if (dot <= 0) {
      return rest === "active" ? value.trim().startsWith("-") : true;
    }
    const setting = rest.slice(dot + 1);
    if (setting === "url") {
      if (!isSafeSubmoduleUrl(value)) {
        return true;
      }
      // A submodule URL is not the origin remote: it must be vetted against
      // the gitCredentials host/repo allowlist itself. Any other external
      // host is refused fail-closed, as a later submodule update/fetch could
      // dereference it (SSRF / credential leakage).
      if (credentials === undefined || !credentials.enabled) {
        return true;
      }
      const remote = parseGitRemote(value);
      return remote === undefined || !isAllowlistedRemote(remote, credentials);
    }
    if (setting === "active" || setting === "branch") {
      return value.trim().startsWith("-");
    }
    return true;
  }
  // Includes pull further config files into every git invocation; the scan follows them, but
  // a bound workspace's repository has no need to define them locally.
  if (lower === "include.path" || lower.startsWith("includeif.")) {
    return true;
  }
  // Transport protocol policy is the host's, never the workspace's.
  if (lower.startsWith("protocol.") && lower.endsWith(".allow")) {
    return true;
  }
  if (isNetwork && lower.startsWith("url.") && (lower.endsWith(".insteadof") || lower.endsWith(".pushinsteadof"))) {
    return true;
  }
  return false;
}

// Refuses when the local config defines a workspace-controlled command that an op would execute.
// A non-zero exit means there is no local config to judge (not a repository, for example); the op's
// own outcome then reports the failure, so this check stays out of the way.
function canonicalizePath(value: string): string {
  const absolute = resolve(value);
  const suffix: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return suffix.length === 0 ? real : join(real, ...suffix);
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return absolute;
      }
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

async function assertLocalConfigSafe(run: (argv: readonly string[]) => Promise<GitRunOutcome>, isNetwork: boolean, boundRoot: string, credentials?: GitCredentialsPolicy): Promise<void> {
  const outcome = await run(["config", "--local", "--list"]);
  if (outcome.exitCode !== 0) {
    return;
  }
  const scan = (stdout: string): void => {
    for (const line of stdout.split("\n")) {
      if (line === "") {
        continue;
      }
      const equals = line.indexOf("=");
      const key = equals === -1 ? line : line.slice(0, equals);
      const value = equals === -1 ? "" : line.slice(equals + 1);
      if (isDangerousLocalKey(key, value, isNetwork, boundRoot, credentials)) {
        throw makeRealmError("POLICY_DENIED");
      }
    }
  };
  scan(outcome.stdout);
  // Read the worktree scope directly on every scan, unconditionally: a runner
  // that pins the extension off never reports it, git ignores the file when
  // the flag is off only under that pin, and duplicate flag spellings are
  // last-value-wins in git while a .some() scan would differ. Scanning the
  // file itself needs none of those judgements. The file lives at
  // GIT_DIR/config.worktree, and the gitdir is not always ".git": in a linked
  // worktree ".git" is a file (gitdir: ...) and the real per-worktree config
  // lives in that gitdir. Resolve it via rev-parse instead of hard-coding
  // .git/config.worktree, and fail closed when it cannot be resolved to a
  // single in-root path: falling back to .git/config.worktree would silently
  // miss a linked worktree's real file. extensions.worktreeConfig stays
  // admissible only because this scan and the file scan below fail closed.
  const gitDirOutcome = await run(["rev-parse", "--absolute-git-dir"]);
  const gitDir = gitDirOutcome.stdout.trim();
  if (gitDirOutcome.exitCode !== 0 || gitDir === "" || /[\u0000-\u001f\u007f]/.test(gitDir) || gitDir.includes("\n")) {
    // Fail closed: the local listing succeeded, so this is a repository whose
    // gitdir cannot be resolved to a single path (including a gitdir path
    // containing a newline). Returning here would also skip the worktree
    // scans below and let a hostile config.worktree evade detection.
    throw makeRealmError("POLICY_DENIED");
  }
  const root = canonicalizePath(boundRoot);
  const candidate = canonicalizePath(isAbsolute(gitDir) ? gitDir : resolve(boundRoot, gitDir));
  // A linked worktree's gitdir legitimately lives outside the bound root
  // (its .git file points at the main worktree's .git/worktrees/<name>), so
  // an out-of-root gitdir is not by itself refused; its config.worktree is
  // still scanned below, and the runner's extensions.worktreeConfig pin
  // keeps git itself from reading it during the op.
  const worktreeFilePath = join(candidate, "config.worktree");
  // The file itself may be a symlink: canonicalize it and refuse before any
  // read when its target leaves the gitdir (git --file would follow it).
  const canonicalWorktree = canonicalizePath(worktreeFilePath);
  const worktreeRel = relative(candidate, canonicalWorktree);
  if (worktreeRel === ".." || worktreeRel.startsWith(`..${sep}`) || isAbsolute(worktreeRel)) {
    throw makeRealmError("POLICY_DENIED");
  }
  // Pass the canonical path to git for non-default gitdirs so a symlink
  // swapped between the check and the invocation cannot redirect the read
  // (the window is narrowed to the canonical target, not closed).
  const worktreePath = candidate === canonicalizePath(join(root, ".git")) ? ".git/config.worktree" : canonicalWorktree;
  const worktreeFileOutcome = await run(["config", "--file", worktreePath, "--list"]);
  if (worktreeFileOutcome.exitCode === 0) {
    scan(worktreeFileOutcome.stdout);
  } else if (existsSync(canonicalWorktree)) {
    // The file exists but could not be scanned (unreadable/corrupt): fail
    // closed. A missing file is benign on every platform, whatever wording
    // this git build puts in stderr for it.
    throw makeRealmError("POLICY_DENIED");
  }
  // Belt-and-suspenders only: the direct --file read above is authoritative
  // and unconditional (so a runner pinning the extension off is still scanned
  // via the file); this scope depends on the runner pin, so errors are not fail-closed.
  const worktreeOutcome = await run(["config", "--worktree", "--list"]);
  if (worktreeOutcome.exitCode === 0) {
    scan(worktreeOutcome.stdout);
  }
}

const OUTPUT_MAX_CHARS = 65_536;
const STDERR_MAX_CHARS = 2_048;
const MESSAGE_MAX_CHARS = 4_096;

// A branch or ref name the handler will place in an argv: the git check-ref-format subset that
// also cannot be read as a flag. No leading dash or dot, no "..", no "//", no trailing slash or
// dot, no ".lock" component, no control or ref-hostile characters.
const REF_PATTERN = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?![A-Za-z0-9._/-]*[ ~^:?*[\\])[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

function assertRefName(value: string | undefined): string {
  if (value === undefined || !REF_PATTERN.test(value) || value.endsWith("/") || value.endsWith(".") || value.endsWith(".lock")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  for (const part of value.split("/")) {
    if (part.startsWith(".") || part.endsWith(".lock") || part.length === 0) {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
  return value;
}

// The host and repo patterns of the credential broker (src/daemon/git-broker.ts), restated so a
// remote URL is judged by the same shapes the allowlist was written against.
const HOST_PATTERN = /^[a-z0-9_](?:[a-z0-9._-]{0,250}[a-z0-9_])?$/;
const REPO_PATTERN = /^([^/]{1,100})\/([^/]{1,100}?)(?:\.git)?$/;

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function normalizeRemoteHost(hostPort: string): string | undefined {
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1 || !isValidIpv6(hostPort.slice(1, close))) {
      return undefined;
    }
    const rest = hostPort.slice(close + 1);
    if (rest !== "" && !(rest.startsWith(":") && isValidUrlPort(rest.slice(1)))) {
      return undefined;
    }
    return hostPort.slice(1, close).toLowerCase();
  }
  const parts = hostPort.split(":");
  if (parts.length > 2) {
    return undefined;
  }
  if (parts.length === 2 && !isValidUrlPort(parts[1] ?? "")) {
    return undefined;
  }
  const decoded = decodeSegment(parts[0] ?? "");
  if (decoded === undefined) {
    return undefined;
  }
  const host = decoded.toLowerCase().replace(/\.$/, "");
  return HOST_PATTERN.test(host) ? host : undefined;
}

function normalizeAllowlistedHost(entry: string): string {
  const trimmed = entry.trim().toLowerCase();
  const unbracketed = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const decoded = decodeSegment(unbracketed);
  return (decoded ?? unbracketed).replace(/\.$/, "");
}

function normalizeAllowlistedRepo(entry: string): string {
  const lowered = entry.trim().toLowerCase().replace(/\/$/, "").replace(/\.git$/, "");
  const decoded = lowered.split("/").map((part) => decodeSegment(part) ?? part).join("/");
  return decoded;
}

// The lowercase host and owner/name of an origin URL, or undefined when the URL is not an
// https or ssh GitHub-shaped remote the allowlist can judge. Local-path and file remotes are
// undefined by design: network ops reach only allowlisted hosts. Plaintext http:// and
// git:// are refused (unauthenticated, unencrypted transports). Userinfo is judged, not
// stripped: a dash-leading or option-shaped user, password userinfo, multiple "@", or
// "%" in the authority is refused, exactly as isSafeSubmoduleUrl refuses it, so such a
// URL never reaches git/ssh. Percent-encoded path segments (repo%20name, owner%2Frepo)
// are decoded before judging, bracketed IPv6 hosts and git+ssh/ssh+git schemes are
// admitted, and underscores / a trailing dot in the host are normalized away.
function parseGitRemote(url: string): { readonly host: string; readonly repo: string } | undefined {
  const trimmed = url.trim();
  if (trimmed === "" || trimmed.startsWith("-") || /[\s\\#?\u0000-\u001f\u007f]/.test(trimmed)) {
    return undefined;
  }
  let hostPort: string | undefined;
  let path: string | undefined;
  const schemeUrl = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(trimmed);
  if (schemeUrl !== null) {
    if (!["https", "ssh", "git+ssh", "ssh+git"].includes((schemeUrl[1] ?? "").toLowerCase())) {
      return undefined;
    }
    const afterScheme = schemeUrl[2] ?? "";
    const slash = afterScheme.indexOf("/");
    if (slash <= 0) {
      return undefined;
    }
    const authority = afterScheme.slice(0, slash);
    path = afterScheme.slice(slash + 1);
    if (authority === "" || authority.includes("%") || authority.indexOf("@") !== authority.lastIndexOf("@")) {
      return undefined;
    }
    const at = authority.lastIndexOf("@");
    const user = at === -1 ? undefined : authority.slice(0, at);
    hostPort = at === -1 ? authority : authority.slice(at + 1);
    if ((user !== undefined && !URL_USER_PATTERN.test(user)) || !isValidUrlHostPort(hostPort)) {
      return undefined;
    }
  } else {
    const scp = /^([^/@:\s]+)@(\[[^\]/\s]+\]|[^/:\s]+):(.+)$/.exec(trimmed);
    if (scp === null) {
      return undefined;
    }
    const scpPath = scp[3] ?? "";
    if (!URL_USER_PATTERN.test(scp[1] ?? "") || (scp[2] ?? "").includes("%") || !isValidUrlHostPort(scp[2] ?? "") || scpPath === "" || scpPath.startsWith("-")) {
      return undefined;
    }
    hostPort = scp[2];
    path = scpPath;
  }
  if (hostPort === undefined || path === undefined) {
    return undefined;
  }
  const host = normalizeRemoteHost(hostPort);
  if (host === undefined) {
    return undefined;
  }
  const decodedSegments: string[] = [];
  for (const segment of path.replace(/\/$/, "").split("/")) {
    const decoded = decodeSegment(segment);
    if (decoded === undefined) {
      return undefined;
    }
    decodedSegments.push(decoded);
  }
  const decodedPath = decodedSegments.join("/");
  if (/[\\\u0000-\u001f\u007f?#]/.test(decodedPath)) {
    return undefined;
  }
  const repoMatch = REPO_PATTERN.exec(decodedPath);
  if (repoMatch === null) {
    return undefined;
  }
  const owner = repoMatch[1] ?? "";
  const name = (repoMatch[2] ?? "").replace(/\.git$/i, "");
  if (owner === "" || owner === "." || owner === ".." || name === "" || name === "." || name === "..") {
    return undefined;
  }
  return { host, repo: `${owner}/${name}`.toLowerCase() };
}

// Independent-set allowlist check (the pre-existing contract): hosts and repos
// are separate sets, so any allowlisted host paired with any allowlisted repo
// passes; there is no positional pairing between the two lists.
function isAllowlistedRemote(remote: { readonly host: string; readonly repo: string }, credentials: GitCredentialsPolicy): boolean {
  const { hosts, repos } = credentials;
  if (hosts.length === 0 || repos.length === 0) {
    return false;
  }
  const hostAllowed = hosts.some((entry) => normalizeAllowlistedHost(entry) === remote.host);
  if (!hostAllowed) {
    return false;
  }
  return repos.some((entry) => entry.trim().toLowerCase().replace(/\/$/, "").replace(/\.git$/, "") === remote.repo || normalizeAllowlistedRepo(entry) === remote.repo);
}

function cap(text: string, max: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= max) {
    return { text, truncated: false };
  }
  return { text: text.slice(0, max), truncated: true };
}

// Shapes one runner outcome into the tool value. Output prefers stdout; a failed call's
// bounded stderr summary rides in output so the caller sees why git refused, in the value and
// never in an audit line.
function valueOf(op: string, branch: string | undefined, outcome: GitRunOutcome): GitValue {
  const raw = outcome.exitCode === 0 ? outcome.stdout : `${outcome.stdout}${outcome.stderr.slice(0, STDERR_MAX_CHARS)}`;
  const capped = cap(raw, OUTPUT_MAX_CHARS);
  return {
    op,
    ...(branch === undefined ? {} : { branch }),
    exitCode: outcome.exitCode,
    output: capped.text,
    truncated: capped.truncated,
  };
}

// The controller surface the git stages read: the dispatcher's own Pick, restated structurally
// so this module needs no import from the dispatcher.
export interface GitController {
  readonly events: EventBus;
  snapshot(): StateSnapshot;
  mutationGate(): GateOutcome;
}

export interface GitToolDeps {
  readonly boundRoot: PinnedRoot;
  readonly policy: Policy;
  readonly controller: GitController;
  // Absent: git refuses POLICY_DENIED (not configured), the knowledge tools' substrate rule.
  readonly runGit?: GitRunner;
  // The dispatcher's audit pair for this call: admission before execute, result after.
  readonly audited: (path: string, execute: () => Promise<GitValue>) => Promise<GitValue>;
}

// The per-op field discipline the schema cannot express (the rollback exactly-one precedent:
// the dispatcher refuses in the handler). An op accepts exactly its own fields; a field that
// belongs to another op is SCHEMA_INVALID, so a stray flag-shaped value has nowhere to hide.
function fieldsOf(params: GitParams): void {
  const allowed: Readonly<Record<GitParams["op"], readonly string[]>> = {
    status: ["op"],
    diff: ["op", "staged", "path"],
    log: ["op", "limit"],
    branch_list: ["op"],
    branch_create: ["op", "name", "from"],
    checkout: ["op", "name"],
    add: ["op", "paths"],
    commit: ["op", "message", "paths"],
    fetch: ["op"],
    pull: ["op"],
    push: ["op"],
  };
  for (const key of Object.keys(params)) {
    if (!allowed[params.op].includes(key)) {
      throw makeRealmError("SCHEMA_INVALID");
    }
  }
}

// The argv of one local op, built here and nowhere else. Network ops build theirs in
// executeGitCall, where the current branch and the allowlisted remote are known.
function localArgv(params: GitParams): readonly string[] {
  switch (params.op) {
    case "status":
      return ["status", "--porcelain=v2", "--branch"];
    case "diff": {
      const argv = ["diff", "--no-ext-diff"];
      if (params.staged === true) {
        argv.push("--cached");
      }
      if (params.path !== undefined) {
        argv.push("--", params.path);
      }
      return argv;
    }
    case "log":
      return ["log", "--oneline", `-${String(params.limit ?? 10)}`];
    case "branch_list":
      return ["branch", "--format=%(refname:short)"];
    case "branch_create": {
      // No "--" separator: a ref name the validator accepts cannot be read as a flag (it can
      // never start with a dash), and "git checkout -- <name>" would name a pathspec, not a
      // branch, so checkout takes the bare validated name too.
      const name = assertRefName(params.name);
      const argv = ["branch", name];
      if (params.from !== undefined) {
        argv.push(assertRefName(params.from));
      }
      return argv;
    }
    case "checkout":
      return ["checkout", assertRefName(params.name)];
    case "add": {
      if (params.paths === undefined || params.paths.length === 0) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      return ["add", "--", ...params.paths];
    }
    case "commit": {
      if (params.message === undefined || params.message.length === 0 || params.message.length > MESSAGE_MAX_CHARS) {
        throw makeRealmError("SCHEMA_INVALID");
      }
      const argv = ["commit", "-m", params.message];
      if (params.paths !== undefined) {
        if (params.paths.length === 0) {
          throw makeRealmError("SCHEMA_INVALID");
        }
        argv.push("--", ...params.paths);
      }
      return argv;
    }
    case "fetch":
    case "pull":
    case "push":
      throw makeRealmError("SCHEMA_INVALID");
  }
}

// Executes one git call between the dispatcher's audit pair. The pre-admission stage resolves
// what the audit summary and the network gate need (current branch, origin URL) with read-only
// git invocations; the admitted stage runs exactly one op argv.
export async function executeGitCall(deps: GitToolDeps, params: GitParams): Promise<GitValue> {
  fieldsOf(params);
  // Stages 2 and the mutation gate (D-89, D-63), the dispatcher's own order for exec and
  // write: wait out connecting, run only while active, and a write or network op the gate
  // refuses is refused before admission, so it writes no audit line.
  let state = deps.controller.snapshot().state;
  if (state === "connecting") {
    await waitLeavingConnecting(deps.controller.events, deps.policy.toolQueueMs);
    state = deps.controller.snapshot().state;
  }
  if (state !== "active") {
    throw makeRealmError(execRefusalCode(state));
  }
  if (gitClassOf(params.op) !== "read") {
    const gate = deps.controller.mutationGate();
    if (gate.outcome === "refused") {
      throw makeRealmError(gate.code);
    }
  }
  const runGit = deps.runGit;
  if (runGit === undefined) {
    throw makeRealmError("POLICY_DENIED");
  }
  const cwd = deps.boundRoot.realPath;
  const run = async (argv: readonly string[]): Promise<GitRunOutcome> => runGit(argv, cwd);

  if (gitClassOf(params.op) !== "network") {
    await assertLocalConfigSafe(run, false, cwd, deps.policy.gitCredentials);
    const argv = localArgv(params);
    const path = params.op === "checkout" || params.op === "branch_create" ? `git ${params.op} ${params.name ?? ""}` : `git ${params.op}`;
    return deps.audited(path, async () => valueOf(params.op, undefined, await run(argv)));
  }

  // Network ops: the gitCredentials allowlist decides before the op runs. The policy check
  // comes first, so a disabled policy costs no git invocation at all.
  const credentials = deps.policy.gitCredentials;
  if (credentials === undefined || !credentials.enabled) {
    throw makeRealmError("POLICY_DENIED");
  }
  await assertLocalConfigSafe(run, true, cwd, credentials);
  const branchOutcome = await run(["symbolic-ref", "--short", "HEAD"]);
  const branch = branchOutcome.exitCode === 0 ? branchOutcome.stdout.trim() : "";
  if (branch === "") {
    // A detached HEAD has no current branch to pull or push: refused, not improvised.
    throw makeRealmError("POLICY_DENIED");
  }
  assertRefName(branch);
  // Push goes to remote.origin.pushurl (with url rewrites) when set, so the allowlist must
  // judge the effective push URL for push, not the fetch URL.
  const urlOutcome = await run(params.op === "push" ? ["remote", "get-url", "--push", "origin"] : ["remote", "get-url", "origin"]);
  const remote = urlOutcome.exitCode === 0 ? parseGitRemote(urlOutcome.stdout) : undefined;
  if (remote === undefined || !isAllowlistedRemote(remote, credentials)) {
    throw makeRealmError("POLICY_DENIED");
  }
  const argv: readonly string[] =
    params.op === "fetch" ? ["fetch", "origin", branch] : params.op === "pull" ? ["pull", "--ff-only", "origin", branch] : ["push", "origin", branch];
  const summary = `git ${params.op} ${remote.host}/${remote.repo}`;
  return deps.audited(summary, async () => valueOf(params.op, branch, await run(argv)));
}
