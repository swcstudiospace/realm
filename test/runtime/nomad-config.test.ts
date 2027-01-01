import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import { loadNomadConfig } from "../../src/runtime/nomad-config.js";

// Long-lived test-only TLS material (CA, client certificate, matching client key).
const CA_CERT = `-----BEGIN CERTIFICATE-----
MIIDHzCCAgegAwIBAgIULLLlhneYO7VDRmqjaFEmQbA+2QswDQYJKoZIhvcNAQEL
BQAwHjEcMBoGA1UEAwwTUmVhbG0gVGVzdCBOb21hZCBDQTAgFw0yMDAxMDEwMDAw
MDBaGA8yMTIwMDEwMTAwMDAwMFowHjEcMBoGA1UEAwwTUmVhbG0gVGVzdCBOb21h
ZCBDQTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBALPO/kAyASKiKH2N
ndVY4y5v9oZqGOr9/n0V2PNZZsEIm7a91b69DpP08wBIG8HNNIJ3XCnp9SG3svDF
8QNf9yl1tdSLjtHYhaE/3JYkMxJRwayfHYpKUfdGHd85iGjJJW2eK+Pu7/q7RRjT
I8sLH6/muJISgHb/kyIhP3qNrZ9nlPMQEBd9/I32YJfRvTsYmYytI6Wz14dkG9Dq
fZv926Az2tqTWVIXmHL18rAt7clZMhzuPq/WsqVjctYHJS45ysog2alI8Wm7YqLf
UjmioadPxCSy+NUmnj/mmjA3vzyesifuoGAfdqprP8mQG8AmPOqiuDcwAJSCouBi
25vkJQcCAwEAAaNTMFEwHQYDVR0OBBYEFKuEJ5Uu63MuMN7yFHBKIRAoCDcgMB8G
A1UdIwQYMBaAFKuEJ5Uu63MuMN7yFHBKIRAoCDcgMA8GA1UdEwEB/wQFMAMBAf8w
DQYJKoZIhvcNAQELBQADggEBAIlkep9GqYrGH0FDr8Gwm2/PfV3cI890mh+oFBAX
+CbTTPpz49H5LePZnb6wleejRhVDH40jv0h8pFZzsxIwSXKSU1QPZPExnxif/IRm
D0grpHIZMntSkAOTXBUzCaSuPrKJE9JC+gc1N9lJaxzWsGBzrKzp69FlWh+DizU4
dtNtWq8kjLunMMIBY8YeSEjmVCxF4HO7HkTaIiGNh5cmHX1OEU+ApJzja1pRUP5s
JRmS57Fy3Xqrw0YowQ77HkHM5SvbyXw/kM1QbFy2TUgKy5qizZgaVaETXLz4CEvC
PrqwVSLbObzBjUqLc3RFRtzptLBvR2Ae2nizPJHsNjN3blU=
-----END CERTIFICATE-----
`;

const CLIENT_CERT = `-----BEGIN CERTIFICATE-----
MIIDUzCCAjugAwIBAgIUeIqIhLbv9ZFsB01b4aQ2JRtMX0AwDQYJKoZIhvcNAQEL
BQAwHjEcMBoGA1UEAwwTUmVhbG0gVGVzdCBOb21hZCBDQTAgFw0yMDAxMDEwMDAw
MDBaGA8yMTIwMDEwMTAwMDAwMFowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjAN
BgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAm+2HBp//jt/UBVopV/A966EYNjOV
Rv1Y+pNKDg21W3IiuQJd0T3IouV3vCDIm/tod9KC3RKZMKAqi7/HH4JxxtEXO/rt
0LHJ6Iqk9qYMD2yuvVDJ9kcxx+wFMFKa0nqH4pM2q6Iuja2JftMHRskdn6wFP+l0
3USSJUICtYDfTJBHHpnLYdEj8GB88MOK8IA0y6L8AULPsHqVuxiH+Twart7HTLZT
BGy3nSHMgh3I2IQFbRDUib06K5Bqxt9eFHQ9xOKjX5xOEUdHyp+5jJuUTEaMw6do
xPcyNrDzUbexB4doNw97BfC1oNqEoSnbAmo8nMyvNQo4AWLJN/t7Cym7YwIDAQAB
o4GQMIGNMCwGA1UdEQQlMCOHBH8AAAGHEAAAAAAAAAAAAAAAAAAAAAGCCWxvY2Fs
aG9zdDAdBgNVHSUEFjAUBggrBgEFBQcDAQYIKwYBBQUHAwIwHQYDVR0OBBYEFMaa
qmWJq5kY3GHDExoDSp81VqsEMB8GA1UdIwQYMBaAFKuEJ5Uu63MuMN7yFHBKIRAo
CDcgMA0GCSqGSIb3DQEBCwUAA4IBAQBaDw8shmul+J4WHQx1fqlwgPM2/kE53EW9
L/Sfd16+O07IGWxSN7Z4jB/Y0m7VPUFIBBiR9AzcLt06GFezQxN69Y/x+qvmTIa5
UcTEao7x0rkeX5rIgi8xPE/b4mG3J+2N0VId6MIl44HnjuJAwUyl0TUfK3/ht9TD
OsESOllzJcw6ZABFATr4EQmnssc9VKOzwxjiPpQuQSpmvOs8gsEbhGhrw3JekuGK
bdrn/vDYfTNKlgCtFRUxoH5BiHcMkFBlQ4LPJrMSWf4M2Hd/ztOOmU39Lh6lAcLw
E8s7SsY25Q87WkinBdYcTp7dmGey67CMyhE2LhgXv9pWJyg1Wnq+
-----END CERTIFICATE-----
`;

const CLIENT_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCb7YcGn/+O39QF
WilX8D3roRg2M5VG/Vj6k0oODbVbciK5Al3RPcii5Xe8IMib+2h30oLdEpkwoCqL
v8cfgnHG0Rc7+u3QscnoiqT2pgwPbK69UMn2RzHH7AUwUprSeofikzaroi6NrYl+
0wdGyR2frAU/6XTdRJIlQgK1gN9MkEcemcth0SPwYHzww4rwgDTLovwBQs+wepW7
GIf5PBqu3sdMtlMEbLedIcyCHcjYhAVtENSJvTorkGrG314UdD3E4qNfnE4RR0fK
n7mMm5RMRozDp2jE9zI2sPNRt7EHh2g3D3sF8LWg2oShKdsCajyczK81CjgBYsk3
+3sLKbtjAgMBAAECggEACa2myxKk9lV5Sl3Bdtu1aYnlv/4tVACHWdeeP0dljDKw
6g02DTX0XVFjQFzukWlQ9NhZrBF/9a8zWi+XU02G9La8u58vIgbZsqKMa7d8byap
T/HoSe47A57oPDVxtlfJqxbFIXEfH5x3uNSuEnGK8lgR5AOAb/grdBQ9U85seHWG
oyUOHtkp9ybl5eXNQS6sBmIhGogusyGtpGsyqwWUXU6ilbaRiNmuarJ5Fc3SPscJ
DyLFIWw2ZP2NZv7Sp5Ekpt4O5bqQDZn1j323ow6k2jZqC3nX5V7rSaQ+FoCiWInx
fkbDSCM2MnIXMYwXkPs8u7gfCDzaycg8xw9DRkFcqQKBgQDL51+Fy9tPVFB5j5lm
vQu8TdIrHHKUQlTZrrr9zK/CT4zoyeB+te5lRvL5WycHR3xmte41EeFuPNELkRij
BMc1Xpe0+8+lcpvUGZ9Gx9jImI4pq+S0rdv/9zSlASGVzqA7CzHyOhuXIMNUp+/N
kT1rks6TI3s1r9UIEaWJiFXoKwKBgQDDxDdkRYZYqiWor3C+DTeqIabEaZgSMIXe
PFSI7tkZT3NFtZoUfh61vyFW5R8CTsEf5SOtD15ctQfzXHybgeQAVUGUW2EkKt9n
OS5m85CySUYQYpWL+mZJPFDo6ijoFBnDCtn8SLvEhH+tsazbD05V8f4wLzpiQu5E
w/LC5c/lqQKBgDjqI1KgXV3eRfw4ZfQ0bnMoMbLQ5PaXMUH1sMIpASI2vDk6KEyW
Ea35SNbrZ5BzlrjArXXowMjZduxImtzd95DhD214IDSpMe/ZGwlRvSP42S2uik8Y
fGENKoeoMiyzmSwB6vYW3B6qCXu2yIvTr5Y4Syrs63ZH1ynCazdhc8EzAoGAGKAy
J5bnU3fzzMhk8kNPYUNiawqtanxYGqCUMbV58ckgwwAZJcLHsi0c0IV55RxrBswY
NMjeIeNT4LUdp6IrQC95VGQ6UAZkm+OBhsnUxdiZy63bCgSxoTzJIMNz6d29b9+J
lEbB9/KC7SKQj+3Y+M68HuuR+JJazqOnggTOpiECgYEAyzW+JkpjCfd+qHAr4Lm3
RKa5HtlTLE1vRxdZvTj1tSOE0Vdb0/U0/2C1sfxXhrbQ9VRkA1E2+A6uEGSdsHp5
zY2A+epoIa8+tmo8ArtzlPmp4nM27UitLX0iOYpacppHQcLs1lNoFhIzvEMxLEeh
bgvjKWKNLGlgmumzdA5GKEk=
-----END PRIVATE KEY-----
`;

const TOKEN = "test-nomad-token";

const DEFAULT_FILES: Readonly<Record<string, string>> = {
  address: "https://127.0.0.1:4646\n",
  "ca.pem": CA_CERT,
  "client.pem": CLIENT_CERT,
  "client-key.pem": CLIENT_KEY,
  token: `${TOKEN}\n`,
};

function makeStateDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "realm-nomad-config-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeMaterial(stateDir: string, files: Partial<Record<string, string>> = {}): string {
  const dir = join(stateDir, "nomad");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const [name, content] of Object.entries({ ...DEFAULT_FILES, ...files })) {
    if (content === undefined) {
      continue;
    }
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return dir;
}

function assertCode(work: () => unknown, code: ErrorCode): void {
  assert.throws(work, (error: unknown) => error instanceof RealmError && error.code === code);
}

void test("FAB-13: valid 0600 state-directory material loads, trailing newlines removed, address normalized", (t) => {
  const stateDir = makeStateDir(t);
  writeMaterial(stateDir);
  const connection = loadNomadConfig(stateDir);
  assert.equal(connection.address, "https://127.0.0.1:4646");
  assert.equal(connection.caCert, CA_CERT);
  assert.equal(connection.clientCert, CLIENT_CERT);
  assert.equal(connection.clientKey, CLIENT_KEY);
  assert.equal(connection.token, TOKEN);
});

void test("FAB-13: a missing state directory or nomad directory refuses with SCHEMA_INVALID", (t) => {
  const stateDir = makeStateDir(t);
  assertCode(() => loadNomadConfig(stateDir), "SCHEMA_INVALID");
  assertCode(() => loadNomadConfig("relative/state"), "SCHEMA_INVALID");
});

void test("FAB-13: each missing connection file refuses with SCHEMA_INVALID", (t) => {
  for (const name of Object.keys(DEFAULT_FILES)) {
    const stateDir = makeStateDir(t);
    writeMaterial(stateDir);
    rmSync(join(stateDir, "nomad", name));
    assertCode(() => loadNomadConfig(stateDir), "SCHEMA_INVALID");
  }
});

void test("FAB-13: each connection file must be regular 0600; group/world access refuses", (t) => {
  for (const name of Object.keys(DEFAULT_FILES)) {
    for (const mode of [0o644, 0o640, 0o660, 0o400]) {
      const stateDir = makeStateDir(t);
      const dir = writeMaterial(stateDir);
      chmodSync(join(dir, name), mode);
      assertCode(() => loadNomadConfig(stateDir), "SCHEMA_INVALID");
    }
  }
});

void test("FAB-13: a symlinked file, a symlinked directory or a writable directory refuses", (t) => {
  const symlinkFileState = makeStateDir(t);
  const symlinkDir = writeMaterial(symlinkFileState);
  const realToken = join(symlinkDir, "real-token");
  writeFileSync(realToken, `${TOKEN}\n`, { mode: 0o600 });
  chmodSync(realToken, 0o600);
  rmSync(join(symlinkDir, "token"));
  symlinkSync(realToken, join(symlinkDir, "token"));
  assertCode(() => loadNomadConfig(symlinkFileState), "SCHEMA_INVALID");

  const outer = makeStateDir(t);
  const realNomad = join(outer, "real-nomad");
  mkdirSync(realNomad, { mode: 0o700 });
  chmodSync(realNomad, 0o700);
  for (const [name, content] of Object.entries(DEFAULT_FILES)) {
    const path = join(realNomad, name);
    writeFileSync(path, content, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  symlinkSync(realNomad, join(outer, "nomad"));
  assertCode(() => loadNomadConfig(outer), "SCHEMA_INVALID");

  const writableDirState = makeStateDir(t);
  const writableDir = writeMaterial(writableDirState);
  chmodSync(writableDir, 0o770);
  assertCode(() => loadNomadConfig(writableDirState), "SCHEMA_INVALID");
});

void test("FAB-13: malformed address, token or TLS material refuses with SCHEMA_INVALID", (t) => {
  const cases: readonly (Partial<Record<string, string>>)[] = [
    { address: "http://127.0.0.1:4646\n" },
    { address: "https://user:pass@127.0.0.1:4646\n" },
    { address: "https://127.0.0.1:4646/ui\n" },
    { address: "https://\n" },
    { address: "https://127.0.0.1:4646 extra\n" },
    { token: "\n" },
    { token: "bad token\n" },
    { token: "line1\nline2\n" },
    { "ca.pem": "not a certificate\n" },
    { "client.pem": "not a certificate\n" },
    { "client-key.pem": "not a key\n" },
    // A valid certificate that does not match the client key.
    { "client.pem": CA_CERT },
  ];
  for (const files of cases) {
    const stateDir = makeStateDir(t);
    writeMaterial(stateDir, files);
    assertCode(() => loadNomadConfig(stateDir), "SCHEMA_INVALID");
  }
});
