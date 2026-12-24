// The remote URL judgement of the daemon-side git tool: which https and ssh URLs name a repository the
// gitCredentials allowlist can judge. Loopback, private, link-local and other non-public hosts are never admitted.

import type { GitCredentialsPolicy } from "../contract/validate.js";

const URL_USER_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
// Underscores are admitted (git/ssh accept them in hostnames, e.g.
// git_host.example.com) and so is a single trailing dot (github.com.).
const URL_HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?)*\.?$/;
// F-3: one shared cap for both host layers, judged after stripping at most
// one trailing dot (github.com.. keeps a dot and fails both patterns), so
// isValidUrlHostPort and normalizeRemoteHost cannot drift apart on length.
const MAX_REMOTE_HOST_LENGTH = 253;
// True when text holds a C0 control character or DEL.
export function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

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
    // A full 32-bit single-number encoding of a non-public quad is refused.
    // A small single label (< 2^24) maps under inet_aton to 0.b.c.d, i.e.
    // the non-public 0/8 range (F-15), so it is refused as well rather
    // than admitted as a hostname a resolver may read as that address.
    if (numeric >= 16777216) {
      return isRefusedIpv4Octets(Math.floor(numeric / 16777216), Math.floor(numeric / 65536) % 256, Math.floor(numeric / 256) % 256);
    }
    return true;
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
    // F-8: anything after ']' other than an optional ":port" is malformed
    // ("[2001:db8::1]garbage", "[github.com]evil"): return verbatim so it
    // can never match, like the unbracketed branch's bad-port case.
    const rest = trimmed.slice(close + 1);
    if (rest !== "" && !(rest.startsWith(":") && isValidUrlPort(rest.slice(1)))) {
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
      return decoded === undefined || /[/\\\s:@;?#]/.test(decoded) || hasControlCharacter(decoded) ? part : decoded;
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
// "%" in the authority is refused, so such a
// URL never reaches git/ssh. Percent-encoded path segments are decoded before
// judging (decoded whitespace/':'/'@'/';' are refused; encoded '-' etc. are
// data), bracketed IPv6 hosts and git+ssh/ssh+git schemes are admitted, and
// underscores inside labels / a trailing dot in the host are normalized away.
export function parseGitRemote(url: string): { readonly host: string; readonly repo: string } | undefined {
  const trimmed = url.trim();
  if (trimmed === "" || trimmed.startsWith("-") || /[\s\\#?]/.test(trimmed) || hasControlCharacter(trimmed)) {
    return undefined;
  }
  let hostPort: string | undefined;
  let path: string;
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
    // The allowlist names hosts, not ports, so only the scheme's own port is judged: any other port
    // is another service on that host.
    const port = /:(\d+)$/.exec(hostPort)?.[1];
    if (port !== undefined && Number(port) !== ((schemeUrl[1] ?? "").toLowerCase() === "https" ? 443 : 22)) {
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
  if (hostPort === undefined) {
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
  if (/[\\\s:@;?#]/.test(decodedPath) || hasControlCharacter(decodedPath)) {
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
export function isAllowlistedRemote(remote: { readonly host: string; readonly repo: string }, credentials: GitCredentialsPolicy): boolean {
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
