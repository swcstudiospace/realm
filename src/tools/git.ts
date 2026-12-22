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

import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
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
const URL_HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)*\.?$/;
// F-3: one shared cap for both host layers, judged after stripping at most
// one trailing dot (github.com.. keeps a dot and fails both patterns), so
// isValidUrlHostPort and normalizeRemoteHost cannot drift apart on length.
const MAX_REMOTE_HOST_LENGTH = 253;
function stripOneTrailingDot(host: string): string {
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

function isValidUrlPort(port: string): boolean {
  return /^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

function ipv6Groups(inner: string, depth = 0): number[] | undefined {
  // F-3: lowercase once here so every caller (canonicalIpv6, the allowlist
  // side, the remote side) parses case identically, rather than relying
  // on the group regex's case-insensitivity at some call sites only.
  inner = inner.toLowerCase();
  // F-5: bound the embedded-IPv4 folding recursion (one fold is the only
  // legitimate nesting; deeper dotted forms are not an IPv6 spelling).
  if (depth > 1) {
    return undefined;
  }
  // Own parser, not new URL(): the URL parser accepts forms ssh/git judge
  // differently (and the "[dead:beef]" case must be refused deterministically).
  // A trailing embedded IPv4 (::ffff:127.0.0.1) folds into its two hex
  // groups, so the unspecified/loopback/link-local/mapped refusals layered
  // on in isValidIpv6 judge the folded groups on both the remote and the
  // allowlist side. Zone ids are not admitted.
  if (inner === "" || inner === ":" || inner.includes("%")) {
    return undefined;
  }
  if (inner.includes(".")) {
    const embedded = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(inner);
    if (embedded === null) {
      return undefined;
    }
    const octetParts = [embedded[2], embedded[3], embedded[4], embedded[5]];
    // Leading zeros ("001", "09") are not a canonical octet spelling: refuse
    // rather than folding them to the same groups as "1"/"9".
    if (octetParts.some((part) => /^0\d+$/.test(part ?? ""))) {
      return undefined;
    }
    const octets = octetParts.map((part) => Number(part ?? ""));
    if (octets.some((octet) => octet > 255)) {
      return undefined;
    }
    const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    return ipv6Groups(`${embedded[1] ?? ""}${hi}:${lo}`, depth + 1);
  }
  const halves = inner.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const group = /^[0-9a-f]{1,4}$/i;
  const head = (halves[0] ?? "").split(":").filter((part) => part !== "");
  const tail = halves.length === 2 ? (halves[1] ?? "").split(":").filter((part) => part !== "") : [];
  if ((halves.length === 1 && inner.startsWith(":")) || (halves.length === 1 && inner.endsWith(":"))) {
    return undefined;
  }
  // A single leading/trailing colon or a ":::" run is not a "::" compression:
  // filtering empty groups above must not mask "1::2:" or "1:::2" as valid.
  if (inner.includes(":::") || (inner.startsWith(":") && !inner.startsWith("::")) || (inner.endsWith(":") && !inner.endsWith("::"))) {
    return undefined;
  }
  if (halves.length === 2 && ((halves[0] ?? "").endsWith(":") || (halves[1] ?? "").startsWith(":"))) {
    return undefined;
  }
  if (!head.every((part) => group.test(part)) || !tail.every((part) => group.test(part))) {
    return undefined;
  }
  if (halves.length === 1 ? head.length !== 8 : head.length + tail.length > 7) {
    return undefined;
  }
  const missing = 8 - head.length - tail.length;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"), ...tail].map((part) => Number.parseInt(part, 16));
  if (groups.length !== 8 || groups.some((value) => Number.isNaN(value))) {
    return undefined;
  }
  return groups;
}

// F-3: non-public IPv4 ranges (unspecified/loopback, private, link-local
// incl. cloud IMDS 169.254/16, CGNAT, benchmarking, documentation,
// 192.0.0.0/24, multicast/reserved) are refused like loopback: admitting
// them, even allowlisted, would hand credentials to metadata/private
// endpoints. Judged on canonical octets, so embedded spellings agree.
function isRefusedIpv4Octets(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

// The unspecified/loopback addresses, link-local fe80::/10, and
// IPv4-mapped ::ffff:0:0/96 are refused even if an operator allowlists
// them: handing broker credentials to a loopback/link-local/mapped host
// is never a legitimate remote. Judged on the folded groups, so embedded
// spellings (::ffff:127.0.0.1, fe80::127.0.0.1) are refused exactly like
// their hex forms, on the remote side and the allowlist side alike.
function isRefusedIpv6Groups(groups: readonly number[]): boolean {
  if (groups.every((value) => value === 0)) {
    return true; // ::
  }
  if (groups.slice(0, 7).every((value) => value === 0) && groups[7] === 1) {
    return true; // ::1 loopback
  }
  if (((groups[0] ?? 0) & 0xffc0) === 0xfe80) {
    return true; // fe80::/10 link-local
  }
  if (((groups[0] ?? 0) & 0xfe00) === 0xfc00) {
    return true; // fc00::/7 unique-local (incl. fd00::/8 IMDSv6)
  }
  if (groups.slice(0, 5).every((value) => value === 0) && groups[5] === 0xffff) {
    return true; // ::ffff:0:0/96 IPv4-mapped
  }
  // Translation prefixes that embed an IPv4 in the last 32 bits (NAT64
  // 64:ff9b::/96 and the deprecated IPv4-compatible ::/96): an embedded
  // non-public IPv4 (loopback, private, link-local/IMDS, CGNAT, doc,
  // unspecified) is refused like a non-public host name, in hex or dotted
  // spelling alike (e.g. 64:ff9b::a9fe:a9fe of 169.254.169.254).
  const embeddedA = ((groups[6] ?? 0) >> 8) & 0xff;
  const embeddedB = (groups[6] ?? 0) & 0xff;
  const embeddedC = ((groups[7] ?? 0) >> 8) & 0xff;
  if (isRefusedIpv4Octets(embeddedA, embeddedB, embeddedC)) {
    const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((value) => value === 0);
    const ipv4Compatible = groups.slice(0, 6).every((value) => value === 0);
    // F-5: the IPv4-mapped prefix gets the same embedded-non-public refusal
    // as NAT64/compatible explicitly (it is also refused wholesale above),
    // so dotted and hex spellings of a mapped doc/private address are
    // judged alike on both sides.
    const ipv4Mapped = groups.slice(0, 5).every((value) => value === 0) && groups[5] === 0xffff;
    if (nat64 || ipv4Compatible || ipv4Mapped) {
      return true;
    }
  }
  return false;
}

function isValidIpv6(inner: string): boolean {
  const groups = ipv6Groups(inner);
  return groups !== undefined && !isRefusedIpv6Groups(groups);
}

// Canonical compressed spelling (longest zero run >= 2, leftmost on ties,
// no leading zeros) so allowlist matching is not spelling-sensitive:
// "2001:0db8::1", "2001:db8:0:0:0:0:0:1" and "[2001:DB8::1]" all agree.
function canonicalIpv6(inner: string): string | undefined {
  const groups = ipv6Groups(inner);
  if (groups === undefined) {
    return undefined;
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < groups.length; i++) {
    if (groups[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen++;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  const hex = (part: number): string => part.toString(16);
  if (bestLen < 2) {
    return groups.map(hex).join(":");
  }
  const left = groups.slice(0, bestStart).map(hex).join(":");
  const right = groups.slice(bestStart + bestLen).map(hex).join(":");
  return `${left}::${right}`;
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
  // F-7: cap the host here too (253 after one trailing dot, as
  // normalizeRemoteHost does), so isValidUrlHostPort alone never admits an
  // overlong hostname parseGitRemote would refuse.
  const hostName = parts[0] ?? "";
  const decodedHost = decodeSegment(hostName);
  if (hostName.includes("%") || decodedHost === undefined || decodedHost.includes("%") || !URL_HOST_PATTERN.test(decodedHost) || stripOneTrailingDot(decodedHost).length > MAX_REMOTE_HOST_LENGTH || stripOneTrailingDot(hostName).length > MAX_REMOTE_HOST_LENGTH) {
    return false;
  }
  if (!(parts.length === 1 || isValidUrlPort(parts[1] ?? ""))) {
    return false;
  }
  // F-4: this layer must not admit a host normalizeRemoteHost (the broker
  // shape: lower-cased, one trailing dot stripped, HOST_PATTERN, loopback/
  // non-public refusals) would refuse — uppercase, trailing-dot, underscore
  // and IPv4-like spellings are judged by that one normalization here too.
  return normalizeRemoteHost(hostPort) !== undefined;
}

// F-3/F-4: exactly owner/name raw segments (no empty segment from "//"),
// decoded here so this judgement alone never admits an encoded separator
// (%2F/%5C/%20/%3A/%40) or an encoded dot segment (%2e%2e) that
// parseGitRemote would refuse after decoding.
function hasExactOwnerRepoSegments(rawPath: string): boolean {
  const segments = rawPath.replace(/\/$/, "").split("/");
  if (segments.length !== 2 || segments.some((part) => part === "")) {
    return false;
  }
  // F-10: an encoded dot (%2e) decodes to '.' as data (owner/repo%2Egit);
  // only a decoded "." / ".." segment is refused below, consistently on
  // the remote, submodule and allowlist sides.
  const decoded = segments.map((part) => decodeSegment(part));
  if (decoded.some((part) => part === undefined || part === "." || part === ".." || /[/\\\s:@;\u0000-\u001f\u007f?#]/.test(part ?? "") || /%(?:2e|2f|5c|3a|40)/i.test(part ?? ""))) {
    return false;
  }
  const owner = decoded[0] ?? "";
  const name = (decoded[1] ?? "").replace(/\.git$/i, "");
  return owner.length >= 1 && owner.length <= 100 && name.length >= 1 && name.length <= 100;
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
  if (trimmed === "" || trimmed.startsWith("-") || /^(?:[A-Za-z][A-Za-z0-9+.-]*|)::/.test(trimmed) || /[\s\\#?\u0000-\u001f\u007f]/.test(trimmed)) {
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
    // Require exactly owner/name: '/a', '//owner/repo' (empty segment) and
    // '/a/b/c' do not match parseGitRemote's REPO_PATTERN, and encoded
    // separators/dot segments are refused decoded (F-3/F-4).
    if (!hasExactOwnerRepoSegments(urlPath.slice(1))) {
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
  // Exactly owner/name, matching parseGitRemote's REPO_PATTERN (F-3/F-4).
  return URL_USER_PATTERN.test(scp[1] ?? "") && !(scp[2] ?? "").includes("%") && isValidUrlHostPort(scp[2] ?? "") && scpPath !== "" && !scpPath.startsWith("-") && hasExactOwnerRepoSegments(scpPath);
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
  // F-8: refuse a truthy extensions.worktreeConfig outright (defense in
  // depth). The unconditional config.worktree scan below and the runner's
  // -c extensions.worktreeConfig=false pin make a truthy flag unnecessary
  // to admit, and fail-closed refusal of the flag itself keeps a swapped-in
  // config.worktree unread even if that pin ever regresses in another
  // runner. A valueless key (value "" from --list, "true" in-process) and
  // every git-true spelling (true/yes/on/nonzero integer) count as truthy.
  if (lower === "extensions.worktreeconfig") {
    // F-7: fail closed — dangerous unless clearly git-false
    // (false/no/off or a zero integer in any zero spelling). Every other
    // spelling (valueless, true/yes/on, nonzero, 0x1, t/y/enable, 0.0)
    // is refused rather than admitted on an incomplete truthy table.
    const flagValue = value.trim().toLowerCase();
    return !(flagValue === "false" || flagValue === "no" || flagValue === "off" || (/^[+-]?\d+$/.test(flagValue) && Number.parseInt(flagValue, 10) === 0));
  }
  // Working-tree and repository redirection (F-4): a bare repository or a worktree pointing
  // anywhere but the bound root would move every later op's tree outside it. The judgement is
  // value-aware because every ordinary repository's local config carries core.bare=false.
  // The runner also pins GIT_WORK_TREE/GIT_CEILING_DIRECTORIES to the bound root, so a value
  // that slips judgement still cannot move the tree; the refusal keeps the two in agreement.
  if (lower === "core.bare") {
    // F-7: judge git booleans identically on both scan paths — dangerous
    // unless clearly false. A valueless key (implicit true, "" via --list)
    // and true/yes/on/nonzero spellings all refuse.
    const bareValue = value.trim().toLowerCase();
    return !(bareValue === "false" || bareValue === "no" || bareValue === "off" || (/^[+-]?\d+$/.test(bareValue) && Number.parseInt(bareValue, 10) === 0));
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
      if (rest !== "active") {
        return true;
      }
      const pathspec = value.trim();
      return pathspec.startsWith("-") || pathspec.startsWith("/") || pathspec.startsWith(":") || pathspec.split("/").some((part) => part === ".." || part.startsWith("-") || part === "");
    }
    // The name becomes a path under .git/modules in later submodule
    // handling, so traversal-shaped names (a ".." or "." segment, an empty
    // segment, a leading separator, an absolute name) fail closed even when
    // the URL itself is allowlisted.
    const submoduleName = rest.slice(0, dot);
    if (
      submoduleName.startsWith("-") ||
      submoduleName.startsWith("/") ||
      submoduleName.startsWith("\\") ||
      isAbsolute(submoduleName) ||
      submoduleName.split(/[/\\]/).some((part) => part === "" || part === "." || part === "..")
    ) {
      return true;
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
      const settingValue = value.trim();
      // F-7/F-9: separators, ref-hostile and option-shaped segments are
      // refused anywhere in the value, not only leading: a segment such as
      // "--upload-pack=evil" after a slash, or "x:y", must not be admitted
      // as a branch/pathspec a later op could consume as an option/refspec.
      return settingValue.startsWith("-") || settingValue.startsWith("/") || settingValue.startsWith(":") || settingValue.startsWith("\\") || settingValue.includes("..") || /[\s\\:;#~\^?*[\]"=]/.test(settingValue) || settingValue.split("/").some((part) => part === "" || part === "." || part === ".." || part.startsWith("-") || part.startsWith(".") || part.endsWith(".lock")) || settingValue.endsWith("/") || settingValue.endsWith(".");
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

// Parse a gitconfig value as git does: unquoted ';'/'#' start a comment
// that ends the value, double-quoted segments are literal (comment chars
// included) and concatenate with unquoted segments, and backslash escapes
// (\n, \t, \b, \\, \", \;, \#) yield the escaped character. Leading/trailing
// whitespace is discarded. An unterminated quote or a bad escape is a
// gitconfig error, so it fails closed (POLICY_DENIED) rather than guessing.
// F-5: only unquoted edge whitespace is discarded; whitespace inside quotes
// is preserved exactly as git keeps it, so an exact-comparison key cannot be
// trimmed into a different (safe-looking) value by this parser.
function parseWorktreeConfigValue(raw: string): string {
  const chars: string[] = [];
  const quoted: boolean[] = [];
  const push = (text: string, wasQuoted: boolean): void => {
    for (const c of text) {
      chars.push(c);
      quoted.push(wasQuoted);
    }
  };
  let inQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === undefined) {
        throw makeRealmError("POLICY_DENIED");
      }
      i++;
      // F-5: git decodes \n/\t/\b (and \; /\#) only outside quotes; inside
      // quotes only \" and \\ are escapes, other sequences stay literal.
      if (inQuote) {
        push(next === '"' || next === "\\" ? next : `\\${next}`, true);
      } else if (next === "n") push("\n", false);
      else if (next === "t") push("\t", false);
      else if (next === "b") push("\b", false);
      else if (next === '"' || next === "\\" || next === ";" || next === "#") push(next, false);
      else throw makeRealmError("POLICY_DENIED");
      continue;
    }
    if (inQuote) {
      if (ch === '"') inQuote = false;
      else push(ch, true);
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      continue;
    }
    if (ch === ";" || ch === "#") {
      break;
    }
    push(ch, false);
  }
  if (inQuote) {
    throw makeRealmError("POLICY_DENIED");
  }
  let start = 0;
  let end = chars.length;
  while (start < end && quoted[start] === false && /\s/.test(chars[start] ?? "")) start++;
  while (end > start && quoted[end - 1] === false && /\s/.test(chars[end - 1] ?? "")) end--;
  return chars.slice(start, end).join("");
}

// F-7: scan a config.worktree's raw gitconfig text in-process (section +
// key lines flattened to --list keys, plus already-flattened key=value lines).
// This judgement reads by fd (O_NOFOLLOW at the call site), so it does not
// depend on the path string a later `git config --file` open re-resolves.
function scanWorktreeConfigText(content: string, isNetwork: boolean, boundRoot: string, credentials?: GitCredentialsPolicy): void {
  let section = "";
  let subsection: string | undefined;
  const check = (key: string, value: string): void => {
    if (isDangerousLocalKey(key, value, isNetwork, boundRoot, credentials)) {
      throw makeRealmError("POLICY_DENIED");
    }
  };
  // F-3: gitconfig lines end at LF, CRLF, or a bare CR, and a backslash at
  // end-of-line (odd trailing run, so "\\" is an escaped backslash, not a
  // continuation) joins the next physical line into one logical line the
  // value parser then judges whole. A trailing backslash on the final line
  // stays and fails closed in parseWorktreeConfigValue.
  const logicalLines: string[] = [];
  for (const physical of content.split(/\r\n|\r|\n/)) {
    const prevIndex = logicalLines.length - 1;
    const prev = prevIndex >= 0 ? (logicalLines[prevIndex] ?? "") : undefined;
    const trailingBackslashes = prev === undefined ? 0 : (/\\+$/.exec(prev)?.[0].length ?? 0);
    if (prev !== undefined && trailingBackslashes % 2 === 1) {
      // F-4: a continuation inside a comment or quoted segment (or on a
      // blank line) cannot be joined safely: git's lexical state differs
      // there and joining could hide the next line's key. Fail closed.
      let inQuote = false;
      let inComment = false;
      for (let i = 0; i < prev.length; i++) {
        const c = prev[i] ?? "";
        if (c === "\\") { i++; continue; }
        if (inQuote) { if (c === '"') inQuote = false; continue; }
        if (c === '"') { inQuote = true; continue; }
        if (c === ";" || c === "#") { inComment = true; break; }
      }
      if (inQuote || inComment || prev.trim().replace(/\\+$/, "").trim() === "") {
        throw makeRealmError("POLICY_DENIED");
      }
      logicalLines[prevIndex] = `${prev.slice(0, -1)}${physical}`;
    } else {
      logicalLines.push(physical);
    }
  }
  for (const rawLine of logicalLines) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) {
      continue;
    }
    const sectionMatch = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*(?:[#;].*)?$/.exec(line);
    if (sectionMatch !== null) {
      section = (sectionMatch[1] ?? "").toLowerCase();
      // F-12: git unescapes only \" and \\ in subsection names; any other
      // backslash is literal, so 'a\nb' stays 'a\nb' here as in git.
      subsection = sectionMatch[2]?.replace(/\\(["\\])/g, "$1");
      continue;
    }
    // F-6: a '[' line that did not match the section grammar above is a
    // malformed header (e.g. '[filter "x"] garbage', '[a]b'): fail closed
    // instead of judging it as a key under the previous section.
    if (line.startsWith("[")) {
      throw makeRealmError("POLICY_DENIED");
    }
    // Fail closed on any line that is neither a section header nor a
    // key assignment (e.g. a malformed section, a valueless "key value"
    // line, or a stray continuation): git would treat it as a config
    // error or a different key, never as benign data to skip.
    const withValue = /^([A-Za-z0-9][A-Za-z0-9.-]*)\s*=\s*(.*)$/.exec(line);
    // F-5: a valueless key must stand alone on the (trimmed) line.
    // 'name # comment' / 'name ; comment' and 'bare#x' are not admitted
    // as value "true": git does not judge those shapes as a bare key, so
    // they fail closed below instead of being judged benign/dangerous
    // under a value git would never produce.
    const valueless = withValue === null ? /^([A-Za-z0-9][A-Za-z0-9.-]*)$/.exec(line) : null;
    if (withValue === null && valueless === null) {
      throw makeRealmError("POLICY_DENIED");
    }
    const rawKey = (withValue ?? valueless)?.[1] ?? "";
    // F-5: inside a section a dotted key is a gitconfig error (dots are the
    // section/key separator, never part of a key name), so fail closed
    // instead of judging a flattened key git would never produce here.
    // A dotted key with no section is an already-flattened --list line.
    if (rawKey.includes(".") && section !== "") {
      throw makeRealmError("POLICY_DENIED");
    }
    const value = withValue === null ? "true" : parseWorktreeConfigValue(withValue[2] ?? "");
    const key = rawKey.includes(".")
      ? rawKey.toLowerCase()
      : subsection !== undefined
        ? `${section}.${subsection}.${rawKey.toLowerCase()}`
        : section === ""
          ? rawKey.toLowerCase()
          : `${section}.${rawKey.toLowerCase()}`;
    check(key, value);
  }
}

// Bounded first-line read shared by the commondir/gitdir proof and the
// main-config scan: lstat (no symlink, regular file, small size cap),
// O_NOFOLLOW open, dev/ino rechecked, first line only. Module-level so
// every caller in this file resolves the same name (F-3/F-8).
function readFirstLineBounded(path: string): string | undefined {
  const MAX_BYTES = 8192;
  let before: ReturnType<typeof lstatSync>;
  try {
    before = lstatSync(path);
  } catch {
    return undefined;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.size > MAX_BYTES) {
    return undefined;
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  let raw: string;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > MAX_BYTES) {
      return undefined;
    }
    const buffer = Buffer.alloc(Math.max(opened.size, 1));
    let offset = 0;
    while (offset < opened.size) {
      const read = readSync(fd, buffer, offset, opened.size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    raw = buffer.subarray(0, offset).toString("utf8");
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
  const newline = raw.indexOf("\n");
  return (newline === -1 ? raw : raw.slice(0, newline)).replace(/\r$/, "");
}

// F-4: a linked worktree's commondir file names its main gitdir (relative to
// the worktree gitdir). Proof requires that content to resolve back to a
// gitdir whose worktrees/<name> is exactly this candidate, and that main
// gitdir to sit inside the bound root or carry a real gitdir layout.
// An out-of-root main additionally requires the reciprocal binding git itself
// writes for a genuine linked worktree: the candidate carries HEAD and a
// gitdir file naming this bound root's .git file, and that .git file names
// the candidate back. HEAD/config/objects/refs alone are plantable by a
// workspace attacker in an arbitrary directory (e.g. /tmp), so they never
// admit an out-of-root gitdir on their own.
function linkedWorktreeMainGitDir(candidate: string, root: string): string | undefined {
  const content = readFirstLineBounded(join(candidate, "commondir"));
  if (content === undefined || content === "" || content.startsWith("-") || /[\u0000-\u001f\u007f]/.test(content)) {
    return undefined;
  }
  const mainLexical = isAbsolute(content) ? resolve(content) : resolve(candidate, content);
  const main = canonicalizePath(mainLexical);
  // F-3: candidate must be exactly <main>/worktrees/<basename> lexically
  // on canonical strings; canonicalizing the join would let a symlinked
  // worktrees dir alias a planted fake main onto the real candidate.
  if (dirname(candidate) !== join(main, "worktrees")) {
    return undefined;
  }
  // F-3: an in-root main needs the same reciprocal proof as an out-of-root
  // one; a planted commondir under <root>/.git/worktrees/ must not redirect
  // the main-config scan to a wrong in-root gitdir.
  // Layout proof (F-3, round 7): HEAD and config in the main gitdir and
  // HEAD in the candidate must be regular files reached without a symlink
  // (lstat): a symlinked HEAD/config following statSync to a benign planted
  // file would satisfy this layout even with reciprocal proof, hiding the
  // real main config the scan must judge. objects/refs/worktrees may be
  // symlinked directories (a shared object store is a genuine layout) and
  // keep the following type check.
  const follows = (path: string, kind: "file" | "dir"): boolean => {
    try {
      const stat = statSync(path);
      return kind === "file" ? stat.isFile() : stat.isDirectory();
    } catch {
      return false;
    }
  };
  const isRegularFile = (path: string): boolean => {
    try {
      return lstatSync(path).isFile();
    } catch {
      return false;
    }
  };
  const mainIsValidGitDir =
    isRegularFile(join(main, "HEAD")) && isRegularFile(join(main, "config")) && follows(join(main, "objects"), "dir") && follows(join(main, "refs"), "dir");
  if (!mainIsValidGitDir) {
    return undefined;
  }
  if (!follows(main, "dir") || !follows(join(main, "worktrees"), "dir") || !follows(candidate, "dir")) {
    return undefined;
  }
  void mainLexical;
  if (!isRegularFile(join(candidate, "HEAD"))) {
    return undefined;
  }
  // F-3: no in-root shortcut. A planted in-root candidate with a crafted
  // commondir and regular HEAD/config/objects/refs (all plantable inside
  // the workspace) must not redirect the main-config scan to an
  // attacker-chosen in-root gitdir; the reciprocal proof below, anchored
  // at the bound root's .git file, is required in-root too.
  const gitdirContent = readFirstLineBounded(join(candidate, "gitdir"));
  if (gitdirContent === undefined || gitdirContent === "" || /[\u0000-\u001f\u007f]/.test(gitdirContent)) {
    return undefined;
  }
  // The candidate's gitdir file must name exactly the bound root's .git
  // file (canonicalized, so a symlinked bound root or .git still matches),
  // and that file must name this candidate back. Reciprocal proof through
  // any other .git file the gitdir file happens to name is rejected.
  const boundDotGitLexical = join(root, ".git");
  const boundDotGit = canonicalizePath(boundDotGitLexical);
  // F-3: anchor the reciprocal binding to a .git *file* at the bound root.
  // A main worktree's .git is a directory; candidate/gitdir naming that
  // directory is not a gitdir: file binding, judged by type here rather
  // than inferred from the bounded read failing on a directory below.
  if (!isRegularFile(boundDotGitLexical)) {
    return undefined;
  }
  const gitdirTarget = canonicalizePath(isAbsolute(gitdirContent) ? gitdirContent : resolve(candidate, gitdirContent));
  if (gitdirTarget !== boundDotGit) {
    return undefined;
  }
  const dotGitContent = readFirstLineBounded(boundDotGit);
  if (dotGitContent === undefined || !dotGitContent.startsWith("gitdir:")) {
    return undefined;
  }
  const dotGitTarget = dotGitContent.slice("gitdir:".length).trim();
  if (
    dotGitTarget === "" ||
    /[\u0000-\u001f\u007f]/.test(dotGitTarget) ||
    canonicalizePath(isAbsolute(dotGitTarget) ? dotGitTarget : resolve(dirname(boundDotGitLexical), dotGitTarget)) !== candidate
  ) {
    return undefined;
  }
  return main;
}

async function assertLocalConfigSafe(run: (argv: readonly string[]) => Promise<GitRunOutcome>, isNetwork: boolean, boundRoot: string, credentials?: GitCredentialsPolicy): Promise<void> {
  const outcome = await run(["config", "--local", "--list"]);
  const scan = (stdout: string): void => {
    for (const line of stdout.split("\n")) {
      if (line === "") {
        continue;
      }
      const equals = line.indexOf("=");
      const key = equals === -1 ? line : line.slice(0, equals);
      // F-7: a valueless --list entry is git's implicit true; judge it as
      // "true" exactly as the in-process scan does, never as "".
      const value = equals === -1 ? "true" : line.slice(equals + 1);
      if (isDangerousLocalKey(key, value, isNetwork, boundRoot, credentials)) {
        throw makeRealmError("POLICY_DENIED");
      }
    }
  };
  // F-7: in-process fd read of an existing config.worktree (O_NOFOLLOW on the
  // canonical path, dev/ino rechecked against lstat, realpath rechecked after
  // the read). A missing file is a no-op; an existing but unreadable or
  // swapped/non-regular file fails closed. The git --file scan below still
  // runs, so a swapped-in file at that point is judged by its --list output.
  const scanWorktreeFileInProcess = (canonicalWorktree: string): void => {
    let before: ReturnType<typeof lstatSync>;
    try {
      before = lstatSync(canonicalWorktree);
    } catch {
      return;
    }
    if (before.isSymbolicLink() || !before.isFile() || before.size > 16_777_216) {
      throw makeRealmError("POLICY_DENIED");
    }
    let fd: number;
    try {
      fd = openSync(canonicalWorktree, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch {
      throw makeRealmError("POLICY_DENIED");
    }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > 16_777_216) {
        throw makeRealmError("POLICY_DENIED");
      }
      const buffer = Buffer.alloc(Math.max(opened.size, 1));
      let offset = 0;
      while (offset < opened.size) {
        const read = readSync(fd, buffer, offset, opened.size - offset, offset);
        if (read === 0) {
          break;
        }
        offset += read;
      }
      if (canonicalizePath(canonicalWorktree) !== canonicalWorktree) {
        throw makeRealmError("POLICY_DENIED");
      }
      scanWorktreeConfigText(buffer.subarray(0, offset).toString("utf8"), isNetwork, boundRoot, credentials);
    } finally {
      closeSync(fd);
    }
  };
  // F-3: also parse the main config in-process. The --list scan splits each
  // line at the first '=', so a subsection containing '=' (e.g. submodule
  // "x.active=y") shifts the judged key/value boundary and can smuggle an
  // evil submodule URL past the allowlist check as a benign setting. The
  // in-process section/subsection parse cannot shift that boundary.
  const scanMainConfigFileInProcess = (candidateGitDir: string): void => {
    let commonDir = candidateGitDir;
    // F-3: distinguish a missing commondir from one that is present but
    // unreadable by the bounded read (symlink, oversized, non-regular).
    // Git follows a symlinked commondir, so falling through to
    // candidate/config would silently skip the real main config this scan
    // exists to catch; a present-but-invalid commondir fails closed.
    const commondirPath = join(candidateGitDir, "commondir");
    let commondirPresent = false;
    try {
      lstatSync(commondirPath);
      commondirPresent = true;
    } catch {
      commondirPresent = false;
    }
    const commondir = commondirPresent ? readFirstLineBounded(commondirPath) : undefined;
    if (commondirPresent && commondir === undefined) {
      throw makeRealmError("POLICY_DENIED");
    }
    if (commondir !== undefined) {
      if (commondir === "" || commondir.startsWith("-") || /[\u0000-\u001f\u007f]/.test(commondir)) {
        throw makeRealmError("POLICY_DENIED");
      }
      const resolved = canonicalizePath(isAbsolute(commondir) ? resolve(commondir) : resolve(candidateGitDir, commondir));
      // F-10: bound the commondir resolution as linkedWorktreeMainGitDir
      // does. Inside the root it is the ordinary linked-worktree layout;
      // outside it is admitted only on that function's reciprocal proof
      // resolving to exactly this directory, never on the commondir text
      // alone redirecting the scan to an arbitrary planted file.
      const rootCanon = canonicalizePath(boundRoot);
      if (linkedWorktreeMainGitDir(candidateGitDir, rootCanon) !== resolved) {
        throw makeRealmError("POLICY_DENIED");
      }
      commonDir = resolved;
    }
    // F-4: judge presence on the lexical path first. A missing config is a
    // no-op, but an entry that is there — a symlink, including a dangling
    // one whose canonical target is missing — fails closed instead of
    // being silently skipped after canonicalization.
    const lexicalConfig = join(commonDir, "config");
    let entry: ReturnType<typeof lstatSync>;
    try {
      entry = lstatSync(lexicalConfig);
    } catch {
      return;
    }
    if (entry.isSymbolicLink()) {
      // F-3: a symlinked main config fails closed, never scanned via its
      // target: a planted link inside the gitdir/root to a benign file
      // would hide the real config git judges, and stat-following here
      // disagreed with the lstat layout proof in linkedWorktreeMainGitDir.
      throw makeRealmError("POLICY_DENIED");
    }
    scanWorktreeFileInProcess(canonicalizePath(lexicalConfig));
  };
  // F-9: the empty-listing path resolves the default candidate the same
  // bounded way (a .git directory, or a .git file's gitdir: target) and
  // demands the same in-root / linked-worktree admission before scanning
  // its main config, so a present main config is scanned (a missing one
  // alone is the pass-through) even when rev-parse failed.
  const scanDefaultMainConfigInProcess = (): string | undefined => {
    const earlyRoot = canonicalizePath(boundRoot);
    const dotGitLexical = join(boundRoot, ".git");
    try {
      lstatSync(dotGitLexical);
    } catch {
      return undefined;
    }
    const canonicalDotGit = canonicalizePath(dotGitLexical);
    let target: ReturnType<typeof lstatSync>;
    try {
      target = lstatSync(canonicalDotGit);
    } catch {
      throw makeRealmError("POLICY_DENIED");
    }
    let candidate: string;
    if (target.isDirectory()) {
      candidate = canonicalDotGit;
    } else if (target.isFile()) {
      const content = readFirstLineBounded(canonicalDotGit);
      // F-6/F-11: a present .git file that is unreadable/oversized/symlinked
      // or not a gitdir: file fails closed — never a pass-through that skips
      // the main/worktree scans and lets the op run. Only a missing .git
      // (handled above) keeps the non-repository pass-through.
      let lexicalDotGit: ReturnType<typeof lstatSync> | undefined;
      try { lexicalDotGit = lstatSync(dotGitLexical); } catch { lexicalDotGit = undefined; }
      if (lexicalDotGit?.isSymbolicLink() || content === undefined || !content.startsWith("gitdir:")) {
        throw makeRealmError("POLICY_DENIED");
      }
      const dotGitTarget = content.slice("gitdir:".length).trim();
      if (dotGitTarget === "" || dotGitTarget.startsWith("-") || /[\u0000-\u001f\u007f]/.test(dotGitTarget)) {
        throw makeRealmError("POLICY_DENIED");
      }
      candidate = canonicalizePath(isAbsolute(dotGitTarget) ? dotGitTarget : resolve(boundRoot, dotGitTarget));
    } else {
      throw makeRealmError("POLICY_DENIED");
    }
    const insideRoot = candidate === earlyRoot || candidate.startsWith(`${earlyRoot}${sep}`);
    const linkedProof = basename(dirname(candidate)) === "worktrees" && linkedWorktreeMainGitDir(candidate, earlyRoot) !== undefined;
    if (!insideRoot && !linkedProof) {
      throw makeRealmError("POLICY_DENIED");
    }
    scanMainConfigFileInProcess(candidate);
    return candidate;
  };
  if (outcome.exitCode !== 0) {
    // F-7: a failing --local must not skip the worktree judgement: scan the
    // default/resolved main config and config.worktree in-process (missing
    // files keep the pass-through to the op's own failure). The worktree
    // file lives in the resolved gitdir, which for a linked worktree is not
    // <boundRoot>/.git (that is a file); never hard-code .git/config.worktree.
    const defaultCandidate = scanDefaultMainConfigInProcess();
    if (defaultCandidate === undefined) {
      return;
    }
    const lexicalWorktree = join(defaultCandidate, "config.worktree");
    let worktreeEntry: ReturnType<typeof lstatSync> | undefined;
    try { worktreeEntry = lstatSync(lexicalWorktree); } catch { worktreeEntry = undefined; }
    if (worktreeEntry !== undefined) {
      if (worktreeEntry.isSymbolicLink()) throw makeRealmError("POLICY_DENIED");
      scanWorktreeFileInProcess(canonicalizePath(lexicalWorktree));
    }
    return;
  }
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
  // Strip exactly one trailing line terminator (rev-parse terminates its
  // one-line output); a second terminator or any internal newline/control
  // character fails closed below. Spaces are path characters, not trimmed.
  const rawGitDir = gitDirOutcome.stdout;
  const gitDir = rawGitDir.endsWith("\r\n") ? rawGitDir.slice(0, -2) : rawGitDir.endsWith("\n") || rawGitDir.endsWith("\r") ? rawGitDir.slice(0, -1) : rawGitDir;
  if (gitDirOutcome.exitCode !== 0 || gitDir === "" || /[\u0000-\u001f\u007f]/.test(gitDir) || gitDir.includes("\n") || gitDir.includes("\r")) {
    // A successful but empty local listing with a failing rev-parse is a
    // non-repository-shaped result (both-fail already returned above): let
    // the op report git's own failure instead of POLICY_DENIED. A non-empty
    // listing proves a repository, so an unresolvable gitdir fails closed
    // rather than skipping the worktree scans.
    if (outcome.stdout.trim() === "") {
      // F-9: an empty listing also must not skip a present main config:
      // scan it in-process (missing alone keeps the pass-through below).
      const defaultCandidate = scanDefaultMainConfigInProcess();
      // F-6: an empty local listing must not skip the worktree scan. When the
      // resolved gitdir's config.worktree exists on disk, scan it (in-process
      // and via --file) before letting the op report git's own failure; only
      // a genuinely missing file keeps the non-repository pass-through. The
      // gitdir is resolved through the bound root's .git file/commondir
      // proof, never hard-coded as .git/config.worktree (a linked worktree's
      // .git is a file, so that lexical path never finds its real file).
      if (defaultCandidate === undefined) {
        return;
      }
      const lexicalDefault = join(defaultCandidate, "config.worktree");
      const canonicalDefault = canonicalizePath(lexicalDefault);
      // lstat the lexical path, not existsSync on the canonical one: a
      // broken symlink at config.worktree canonicalizes to its missing
      // target, so existsSync alone would skip the scan entirely.
      let defaultEntryExists = false;
      try {
        lstatSync(lexicalDefault);
        defaultEntryExists = true;
      } catch {
        defaultEntryExists = false;
      }
      if (defaultEntryExists) {
        // The candidate was already admitted (in-root, or out-of-root only
        // on bound-root reciprocal linked proof); the worktree file must
        // stay inside that gitdir.
        const defaultRel = relative(defaultCandidate, canonicalDefault);
        if (defaultRel === ".." || defaultRel.startsWith(`..${sep}`) || isAbsolute(defaultRel) || !existsSync(canonicalDefault)) {
          throw makeRealmError("POLICY_DENIED");
        }
        scanWorktreeFileInProcess(canonicalDefault);
        // The in-process main-config scan already ran above (F-9), with
        // the candidate resolved through any .git file/commondir rather
        // than assumed to be .git/config.
        const defaultFileOutcome = await run(["config", "--file", canonicalDefault, "--list"]);
        if (defaultFileOutcome.exitCode === 0) {
          scan(defaultFileOutcome.stdout);
        } else {
          throw makeRealmError("POLICY_DENIED");
        }
      }
      return;
    }
    throw makeRealmError("POLICY_DENIED");
  }
  const root = canonicalizePath(boundRoot);
  const candidate = canonicalizePath(isAbsolute(gitDir) ? gitDir : resolve(boundRoot, gitDir));
  // Gitdir admission (F-4): the gitdir is runner-reported from a possibly
  // hostile .git file, so an arbitrary out-of-root path (e.g. /tmp/evil) must
  // not be trusted to define the scan location. Admission requires either
  // the gitdir inside the bound root, or proof of a genuine linked worktree:
  // <main-gitdir>/worktrees/<name> carrying git's own commondir file.
  const insideRoot = candidate === root || candidate.startsWith(`${root}${sep}`);
  const linkedWorktreeProof =
    basename(dirname(candidate)) === "worktrees" && linkedWorktreeMainGitDir(candidate, root) !== undefined;
  if (!insideRoot && !linkedWorktreeProof) {
    throw makeRealmError("POLICY_DENIED");
  }
  const worktreeFilePath = join(candidate, "config.worktree");
  // The file itself may be a symlink: canonicalize it and refuse before any
  // read when its target leaves the gitdir (git --file would follow it).
  const canonicalWorktree = canonicalizePath(worktreeFilePath);
  const worktreeRel = relative(candidate, canonicalWorktree);
  if (worktreeRel === ".." || worktreeRel.startsWith(`..${sep}`) || isAbsolute(worktreeRel)) {
    throw makeRealmError("POLICY_DENIED");
  }
  // Always pass the canonical path (also for the default .git case, F-5) so
  // a symlink swapped after canonicalization cannot redirect the read to a
  // path that was never checked. RESIDUAL F-7: the in-process O_NOFOLLOW
  // read above is authoritative for this judgement, but a parent-directory
  // swap between the git --file read and any later op consumption remains
  // exploitable by a hostile (workspace-writable) .git tree; closing it
  // needs the runner pin (extensions.worktreeConfig=false) to hold, which
  // production applies and tests fake.
  scanMainConfigFileInProcess(candidate);
  // F-15: a symlinked config.worktree is refused like a symlinked main config.
  let lexicalWtEntry: ReturnType<typeof lstatSync> | undefined;
  try { lexicalWtEntry = lstatSync(worktreeFilePath); } catch { lexicalWtEntry = undefined; }
  if (lexicalWtEntry?.isSymbolicLink()) {
    throw makeRealmError("POLICY_DENIED");
  }
  scanWorktreeFileInProcess(canonicalWorktree);
  const worktreeExistsBefore = existsSync(canonicalWorktree);
  // F-8: pin the file identity (dev/ino) the in-process scan judged; a
  // parent swap during the --file read that changes identity fails closed
  // on the recheck below instead of passing the path string alone to git.
  let worktreeBeforeStat: ReturnType<typeof lstatSync> | undefined;
  try { worktreeBeforeStat = lstatSync(canonicalWorktree); } catch { worktreeBeforeStat = undefined; }
  if (canonicalizePath(canonicalWorktree) !== canonicalWorktree) {
    throw makeRealmError("POLICY_DENIED");
  }
  const worktreeFileOutcome = await run(["config", "--file", canonicalWorktree, "--list"]);
  // F-10: re-canonicalize and re-scan in-process after the --file read, so
  // a parent/symlink swap between canonicalization and that read is caught
  // against the scanned file rather than the path string alone.
  if (existsSync(canonicalWorktree) && canonicalizePath(canonicalWorktree) !== canonicalWorktree) {
    throw makeRealmError("POLICY_DENIED");
  }
  if (worktreeBeforeStat !== undefined) {
    let worktreeAfterStat: ReturnType<typeof lstatSync> | undefined;
    try { worktreeAfterStat = lstatSync(canonicalWorktree); } catch { worktreeAfterStat = undefined; }
    if (worktreeAfterStat === undefined || worktreeAfterStat.dev !== worktreeBeforeStat.dev || worktreeAfterStat.ino !== worktreeBeforeStat.ino) {
      throw makeRealmError("POLICY_DENIED");
    }
  }
  if (existsSync(canonicalWorktree)) {
    scanWorktreeFileInProcess(canonicalWorktree);
  }
  if (worktreeFileOutcome.exitCode === 0) {
    scan(worktreeFileOutcome.stdout);
  } else if (worktreeExistsBefore || existsSync(canonicalWorktree)) {
    // The file existed before the run or exists after a failed scan
    // (unreadable/corrupt, or deleted/created in between): fail closed.
    // Checking only afterwards would admit a file deleted in that window.
    // A file missing on both sides is benign, whatever this git build's
    // stderr wording for it.
    throw makeRealmError("POLICY_DENIED");
  }
  // Belt-and-suspenders only: the direct --file read above is authoritative
  // and unconditional (so a runner pinning the extension off is still scanned
  // via the file, and a failed --file scan of an existing file already failed
  // closed above); this scope depends on the runner pin, so its errors are
  // not fail-closed. The production runner pins extensions.worktreeConfig=false
  // (src/daemon/git-broker-host.ts); extensions.worktreeConfig remains
  // admissible only under that pin plus the unconditional --file scan and the
  // gitdir admission above.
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
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)*$/;
const REPO_PATTERN = /^([^/]{1,100})\/([^/]{1,100}?)(?:\.git)?$/i;

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

function isLoopbackHostName(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0") {
    return true;
  }
  // F-10: a single canonical decimal label (e.g. an intranet host named
  // "12345") is a hostname, not an inet_aton IPv4 spelling, so it stays
  // admissible when allowlisted — except the single-number encodings of
  // the unspecified address (0) and loopback 127.0.0.0/8 (2130706433),
  // which remain refused. Hex/octal and dotted numeric forms below stay
  // refused as non-canonical IP spellings.
  if (/^(?:0|[1-9]\d*)$/.test(host)) {
    const numeric = Number(host);
    // F-4: the hostname exception ends at uint32. Beyond it a truncating
    // inet_aton parser wraps (4294967296 -> 0.0.0.0, +2130706433 ->
    // 127.0.0.1) and Number() loses precision on long digit strings, so
    // an out-of-range single numeric label is refused, not admitted.
    if (numeric > 4294967295) {
      return true;
    }
    if (numeric === 0) {
      return true;
    }
    // A full 32-bit single-number encoding of a non-public quad is refused;
    // a small single label (< 2^24, first octet 0) stays a hostname.
    if (numeric >= 16777216) {
      return isRefusedIpv4Octets(Math.floor(numeric / 16777216), Math.floor(numeric / 65536) % 256, Math.floor(numeric / 256) % 256);
    }
    return false;
  }
  // inet_aton numeric forms (127.1, 2130706433, 0x7f000001, 0177.0.0.1) are
  // interpreted as IPv4 by getaddrinfo-based resolvers. Refuse every
  // all-numeric host that is not a canonical dotted quad, and refuse
  // loopback/unspecified canonical quads; only canonical public quads pass.
  const parts = host.split(".");
  const numericPart = /^(?:0x[0-9a-f]+|\d+)$/i;
  if (parts.length >= 1 && parts.every((part) => numericPart.test(part))) {
    const canonical =
      parts.length === 4 && parts.every((part) => /^(?:0|[1-9]\d*)$/.test(part) && Number(part) <= 255);
    if (!canonical) {
      return true;
    }
    // F-3: every non-public range (0/8, 127/8, 10/8, 172.16/12,
    // 192.168/16, 169.254/16 incl. IMDS, 100.64/10, 198.18/15,
    // documentation, 192.0.0/24, multicast/reserved) is refused.
    return isRefusedIpv4Octets(Number(parts[0]), Number(parts[1]), Number(parts[2]));
  }
  return false;
}

function normalizeRemoteHost(hostPort: string): string | undefined {
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    // F-3: isValidIpv6 refuses ::1, ::, fe80::/10 and ::ffff:0:0/96 here too,
    // so an allowlisted bracketed loopback/link-local/mapped origin never parses.
    if (close === -1 || !isValidIpv6(hostPort.slice(1, close))) {
      return undefined;
    }
    const rest = hostPort.slice(close + 1);
    if (rest !== "" && !(rest.startsWith(":") && isValidUrlPort(rest.slice(1)))) {
      return undefined;
    }
    return canonicalIpv6(hostPort.slice(1, close));
  }
  const parts = hostPort.split(":");
  if (parts.length > 2) {
    return undefined;
  }
  if (parts.length === 2 && !isValidUrlPort(parts[1] ?? "")) {
    return undefined;
  }
  const decoded = decodeSegment(parts[0] ?? "");
  if (decoded === undefined || (parts[0] ?? "").includes("%") || decoded.includes("%")) {
    return undefined;
  }
  const host = stripOneTrailingDot(decoded.toLowerCase());
  return host.length <= MAX_REMOTE_HOST_LENGTH && HOST_PATTERN.test(host) && !isLoopbackHostName(host) ? host : undefined;
}

function allowlistBareHost(entry: string): string {
  // Strip brackets and an optional port so operator spellings
  // "[::1]", "::1", "[2001:db8::1]:2222", "2001:db8::1", and "github.com:443"
  // all reduce to the bare host. IPv6 comparison happens on parsed groups
  // (allowlistedHostMatches), not on a canonical spelling.
  const trimmed = entry.trim().toLowerCase();
  let host = trimmed;
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    // F-3: a missing close bracket ("[2001:db8::1") is malformed, not an
    // unbracketed IPv6 spelling: return it verbatim so it can never match
    // (it keeps '[', which ipv6Groups refuses) — fail-closed, never a
    // widening normalization.
    if (close === -1) {
      return trimmed;
    }
    host = trimmed.slice(1, close);
  } else if (trimmed.split(":").length === 2) {
    const [name, port] = trimmed.split(":");
    host = port !== undefined && isValidUrlPort(port) ? (name ?? "") : trimmed;
  }
  // F-5: never percent-decode an allowlist entry. Remotes refuse '%' in the
  // authority, so a '%' entry (github%2Ecom, zone ids) must stay encoded and
  // simply never match, rather than decoding into a different host; the
  // encoded spelling is returned as-is apart from F-12 below.
  // F-12: strip one trailing dot uniformly, ':' hosts included (exactly
  // one: "2001:db8::1.." keeps a dot and never parses).
  return stripOneTrailingDot(host);
}

// Allowlist-side IPv6 parse: ipv6Groups, whose trailing embedded IPv4
// (::ffff:203.0.113.9) folds into its two hex groups. Both sides now parse
// the same spellings; allowlistedHostMatches additionally refuses the
// folded groups isRefusedIpv6Groups refuses, so an operator entry can
// never denote an unspecified/loopback/link-local/mapped host (in hex or
// dotted spelling) even though folding alone would produce its groups.
function ipv6GroupsAllowlist(inner: string): number[] | undefined {
  return ipv6Groups(inner);
}

function allowlistedHostMatches(entry: string, remoteHost: string): boolean {
  const bare = allowlistBareHost(entry);
  if (bare.includes(":") || remoteHost.includes(":")) {
    if (!bare.includes(":") || !remoteHost.includes(":")) {
      return false;
    }
    const allowGroups = ipv6GroupsAllowlist(bare);
    const remoteGroups = ipv6Groups(remoteHost);
    // F-3: the folded allowlist groups get the same refusals as the remote
    // (an entry like ::ffff:127.0.0.1 must not denote a mapped host) --
    // defence in depth beside isAllowlistedRemote's remote-side check.
    return allowGroups !== undefined && remoteGroups !== undefined && !isRefusedIpv6Groups(allowGroups) && !isRefusedIpv6Groups(remoteGroups) && allowGroups.length === remoteGroups.length && allowGroups.every((value, index) => value === remoteGroups[index]);
  }
  return bare === remoteHost;
}

function normalizeAllowlistedRepo(entry: string): string {
  const lowered = entry.trim().toLowerCase().replace(/\/$/, "");
  // F-5: decode benign escapes (%2D) but never a separator: an entry segment
  // decoding to '/', '\', ':', '@', ';', whitespace or controls keeps its
  // encoded spelling, so 'a%2fb' cannot become 'a/b' and match a remote the
  // operator did not list.
  const joined = lowered
    .split("/")
    .map((part) => {
      // F-10: %2e decodes to '.' as data (repo%2Egit, stripped below);
      // a decoded "." / ".." segment never matches a remote repo this
      // normalization is compared against.
      const decoded = decodeSegment(part);
      return decoded === undefined || /[/\\\s:@;\u0000-\u001f\u007f?#]/.test(decoded) ? part : decoded;
    })
    .join("/");
  // Strip .git again after decoding so 'owner/repo%2Egit' matches the
  // remote's .git-stripped repo spelling.
  return joined.replace(/\.git$/, "");
}

// The lowercase host and owner/name of an origin URL, or undefined when the URL is not an
// https or ssh GitHub-shaped remote the allowlist can judge. Local-path and file remotes are
// undefined by design: network ops reach only allowlisted hosts. Plaintext http:// and
// git:// are refused (unauthenticated, unencrypted transports). Userinfo is judged, not
// stripped: a dash-leading or option-shaped user, password userinfo, multiple "@", or
// "%" in the authority is refused, exactly as isSafeSubmoduleUrl refuses it, so such a
// URL never reaches git/ssh. Percent-encoded path segments are decoded before
// judging (decoded whitespace/':'/'@'/';' are refused; encoded '-' etc. are
// data), bracketed IPv6 hosts and git+ssh/ssh+git schemes are admitted, and
// underscores inside labels / a trailing dot in the host are normalized away.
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
    // F-10: %2e decodes to '.' as data; decoded "." / ".." refused below.
    // F-5: '/' only separates owner/name before decoding; a decoded %2F
    // inside a segment is a smuggled separator, not a path split.
    if (decoded === undefined || decoded.includes("/") || decoded === "." || decoded === ".." || /%(?:2e|2f|5c|3a|40)/i.test(decoded)) {
      return undefined;
    }
    decodedSegments.push(decoded);
  }
  const decodedPath = decodedSegments.join("/");
  // Whitespace (incl. decoded %20), colon/@/semicolon and other separators
  // decoded from %XX are refused: only '/' splits owner/name, so a decoded
  // ':' or '@' cannot smuggle a second authority into the repo segment.
  if (/[\\\s:@;\u0000-\u001f\u007f?#]/.test(decodedPath)) {
    return undefined;
  }
  const repoMatch = REPO_PATTERN.exec(decodedPath);
  if (repoMatch === null) {
    return undefined;
  }
  const owner = repoMatch[1] ?? "";
  // REPO_PATTERN already consumed at most one trailing .git; do not strip again
  // (repo.git.git is the distinct repo.git repository, not repo).
  const name = repoMatch[2] ?? "";
  if (owner === "" || owner === "." || owner === ".." || name === "" || name === "." || name === "..") {
    return undefined;
  }
  return { host, repo: `${owner}/${name}`.toLowerCase() };
}

// Independent-set allowlist check (the pre-existing contract): hosts and repos
// are separate sets, so any allowlisted host paired with any allowlisted repo
// passes; there is no positional pairing between the two lists.
function isAllowlistedRemote(remote: { readonly host: string; readonly repo: string }, credentials: GitCredentialsPolicy): boolean {
  // F-3 defense in depth: an IPv6 remote host must pass the same refusals
  // (::1, ::, fe80::/10, ::ffff:0:0/96) even if it reached this check.
  if ((remote.host.includes(":") && !isValidIpv6(remote.host)) || isLoopbackHostName(remote.host)) {
    return false;
  }
  const { hosts, repos } = credentials;
  if (hosts.length === 0 || repos.length === 0) {
    return false;
  }
  const hostAllowed = hosts.some((entry) => allowlistedHostMatches(entry, remote.host));
  if (!hostAllowed) {
    return false;
  }
  // Single normalization path: an encoded entry denotes its decoded repo
  // only, never also its literal encoded spelling (the legacy equality).
  return repos.some((entry) => normalizeAllowlistedRepo(entry) === remote.repo);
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
