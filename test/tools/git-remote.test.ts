import { test } from "node:test";
import assert from "node:assert/strict";
import type { GitCredentialsPolicy } from "../../src/contract/validate.js";
import { hasControlCharacter, isAllowlistedRemote, parseGitRemote } from "../../src/tools/git-remote.js";

// The remote URL judgement on its own: which spellings name a host and repository, which are
// refused outright, and how an operator's allowlist entries are matched against them.

const REPO = "owner/repo";

function credentials(hosts: readonly string[], repos: readonly string[] = [REPO]): GitCredentialsPolicy {
  return { enabled: true, source: "gh", hosts: [...hosts], repos: [...repos], ttlSeconds: 60 };
}

void test("control characters are C0 and DEL only", () => {
  assert.equal(hasControlCharacter("a\u0000"), true);
  assert.equal(hasControlCharacter("a\u001f"), true);
  assert.equal(hasControlCharacter("a\u007f"), true);
  assert.equal(hasControlCharacter(" ~é"), false);
});

void test("remote URLs normalise to a lowercase host and owner/name", () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["  HTTPS://GitHub.com/Owner/Repo.git/  ", "github.com", REPO],
    ["https://github.com:443/owner/repo", "github.com", REPO],
    ["ssh://git@github.com:22/owner/repo.git", "github.com", REPO],
    ["git+ssh://git@github.com/owner/repo", "github.com", REPO],
    ["ssh+git://git@git_host.example.com./owner/repo", "git_host.example.com", REPO],
    ["git@github.com:owner/repo.git", "github.com", REPO],
    ["https://github.com/owner/repo.git.git", "github.com", "owner/repo.git"],
    ["https://github.com/owner/re%2Dpo", "github.com", "owner/re-po"],
    ["https://8.8.8.8/owner/repo", "8.8.8.8", REPO],
    ["https://172.32.0.1/owner/repo", "172.32.0.1", REPO],
    ["https://100.128.0.1/owner/repo", "100.128.0.1", REPO],
    ["https://192.0.3.1/owner/repo", "192.0.3.1", REPO],
    ["https://198.20.0.1/owner/repo", "198.20.0.1", REPO],
  ];
  for (const [url, host, repo] of cases) {
    assert.deepEqual(parseGitRemote(url), { host, repo }, url);
  }
});

void test("IPv6 hosts are reported in one canonical spelling", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["2001:0DB8:0:0:0:0:0:1", "2001:db8::1"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2:3:4:5:6"],
    ["2001:db8:0:1:1:1:1:1", "2001:db8:0:1:1:1:1:1"],
    ["2001:db8:0:1:0:0:0:1", "2001:db8:0:1::1"],
    ["2001:0:0:1:0:0:1:1", "2001::1:0:0:1:1"],
    ["2001:db8::", "2001:db8::"],
    ["2001:db8::203.0.113.9", "2001:db8::cb00:7109"],
    ["64:ff9b::808:808", "64:ff9b::808:808"],
  ];
  for (const [written, host] of cases) {
    assert.deepEqual(parseGitRemote(`ssh://git@[${written}]:22/owner/repo`), { host, repo: REPO }, written);
    assert.deepEqual(parseGitRemote(`git@[${written}]:owner/repo`), { host, repo: REPO }, written);
  }
});

void test("malformed and non-public IPv6 hosts are refused", () => {
  const hosts = [
    "",
    ":",
    "1::2::3",
    ":1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:",
    "1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7::8",
    "12345::1",
    "g::1",
    "fe80::1%25eth0",
    "1.2.3.4",
    "::1.2.3",
    "1.2.3.4:5.6.7.8",
    "2001:db8::01.2.3.4",
    "2001:db8::256.1.1.1",
    "fc00::1",
    "fd00:ec2::254",
    "64:ff9b::a9fe:a9fe",
    "::10.0.0.1",
    "::ffff:10.0.0.1",
  ];
  for (const host of hosts) {
    assert.equal(parseGitRemote(`ssh://git@[${host}]/owner/repo`), undefined, host);
    assert.equal(parseGitRemote(`git@[${host}]:owner/repo`), undefined, host);
  }
});

void test("non-public IPv4 and loopback host names are refused", () => {
  const hosts = [
    "localhost",
    "api.localhost",
    "0.0.0.0",
    "10.1.2.3",
    "127.0.0.2",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "192.0.0.8",
    "192.0.2.1",
    "198.18.0.1",
    "198.19.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "2130706433",
  ];
  for (const host of hosts) {
    assert.equal(parseGitRemote(`https://${host}/owner/repo`), undefined, host);
  }
});

void test("URLs that are not a judgeable https or ssh remote are refused", () => {
  const urls = [
    "",
    "   ",
    "-uploadpack=evil",
    "https://github.com/owner/re po",
    "https://github.com/owner\\repo",
    "https://github.com/owner/repo?ref=x",
    "https://github.com/owner/repo#frag",
    "https://github.com/owner/repo\u0001",
    "file:///owner/repo",
    "/local/owner/repo",
    "github.com:owner/repo",
    "https://github.com",
    "https:///owner/repo",
    "https://a@b@github.com/owner/repo",
    "https://git%68ub.com/owner/repo",
    "https://@github.com/owner/repo",
    "https://-github.com/owner/repo",
    "https://git@/owner/repo",
    "https://github.com:0/owner/repo",
    "https://github.com:65536/owner/repo",
    "https://github.com:1:2/owner/repo",
    "https://github.com:22/owner/repo",
    "ssh://git@[2001:db8::1/owner/repo",
    "ssh://git@[2001:db8::1]x/owner/repo",
    "ssh://git@[2001:db8::1]:0/owner/repo",
    "git@gh%41.com:owner/repo",
    "git@-github.com:owner/repo",
    "-git@github.com:owner/repo",
    "git@github.com:-owner/repo",
  ];
  for (const url of urls) {
    assert.equal(parseGitRemote(url), undefined, JSON.stringify(url));
  }
});

void test("repository paths that are not exactly owner/name are refused", () => {
  const paths = [
    "repo",
    "owner/repo/extra",
    "owner//repo",
    "/repo",
    "./repo",
    "owner/..",
    "owner/%2e%2e",
    "owner/..git",
    "owner/...git",
    "owner/a%2Fb",
    "owner/a%252Fb",
    "owner/%zz",
    "owner/a%00",
    "owner/a%3Ab",
    "owner/a%40b",
    "owner/a%3Bb",
    `${"o".repeat(101)}/repo`,
  ];
  for (const path of paths) {
    assert.equal(parseGitRemote(`https://github.com/${path}`), undefined, path);
  }
});

void test("allowlist host entries match ports, case, brackets and one trailing dot", () => {
  const name = { host: "github.com", repo: REPO };
  for (const entry of ["github.com", " GitHub.com. ", "github.com:443"]) {
    assert.equal(isAllowlistedRemote(name, credentials([entry])), true, entry);
  }
  const address = { host: "2001:db8::1", repo: REPO };
  for (const entry of ["2001:db8::1", "[2001:DB8:0:0:0:0:0:1]", "[2001:db8::1]:2222"]) {
    assert.equal(isAllowlistedRemote(address, credentials([entry])), true, entry);
  }
});

void test("allowlist host entries never widen to a different or malformed host", () => {
  const name = { host: "github.com", repo: REPO };
  for (const entry of ["gitlab.com", "github.com:abc", "github.com:0", "github.com..", "2001:db8::1", "[github.com"]) {
    assert.equal(isAllowlistedRemote(name, credentials([entry])), false, entry);
  }
  const address = { host: "2001:db8::1", repo: REPO };
  for (const entry of ["github.com", "[2001:db8::1", "2001:db8::2", "a:b:c", "fc00::1"]) {
    assert.equal(isAllowlistedRemote(address, credentials([entry])), false, entry);
  }
});

void test("a non-public or unparseable remote host is refused even when allowlisted", () => {
  for (const host of ["localhost", "127.0.0.1", "::1", "fd00::1", "not:an:address"]) {
    assert.equal(isAllowlistedRemote({ host, repo: REPO }, credentials([host])), false, host);
  }
});

void test("an empty host or repository list allows nothing", () => {
  const remote = { host: "github.com", repo: REPO };
  assert.equal(isAllowlistedRemote(remote, credentials([])), false);
  assert.equal(isAllowlistedRemote(remote, credentials(["github.com"], [])), false);
});

void test("allowlist repository entries normalise case, .git and benign escapes, never separators", () => {
  const remote = { host: "github.com", repo: REPO };
  for (const entry of [" Owner/Repo.git/ ", "owner/re%70o", "owner/repo%2Egit"]) {
    assert.equal(isAllowlistedRemote(remote, credentials(["github.com"], [entry])), true, entry);
  }
  for (const entry of ["owner%2Frepo", "owner/%zz", "owner/repo%20", "owner/repo%00", "owner/other"]) {
    assert.equal(isAllowlistedRemote(remote, credentials(["github.com"], [entry])), false, entry);
  }
});
