import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpsServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RealmError, type ErrorCode } from "../../src/core/errors.js";
import type { BudgetsPolicy, Policy, RuntimeBackend } from "../../src/contract/validate.js";
import { runtimeBackendOf, runtimeStatusOf } from "../../src/runtime/backend.js";
import {
  NomadKataBackend,
  createNomadKataBackend,
  type NomadKataBackendOptions,
} from "../../src/runtime/nomad-kata.js";
import { readNomadGuestRecord } from "../../src/runtime/nomad-guest-record.js";

// Long-lived test-only TLS material (CA, client certificate/key and server certificate/key).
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

const SERVER_CERT = `-----BEGIN CERTIFICATE-----
MIIDUzCCAjugAwIBAgIUeIqIhLbv9ZFsB01b4aQ2JRtMX0EwDQYJKoZIhvcNAQEL
BQAwHjEcMBoGA1UEAwwTUmVhbG0gVGVzdCBOb21hZCBDQTAgFw0yMDAxMDEwMDAw
MDBaGA8yMTIwMDEwMTAwMDAwMFowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjAN
BgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAn8sq0Uip/SGacU0F3KzotiPH56LT
2y06XpCRAOB64w1przwNIIjix3v7wgna5NtugnnRXOpL3HJNHbJK9yAeHN8EqLR5
p2siaMHJXJpQKnzArLLz17aDozTzOGdoVEGpjrbpUqVtQjMggYFy37QxZ5yhIHA3
mWjPkJB1oRwB3fFGyY0tUElaQ4IGcGIL7ujKBGOv/1UzMo2dfav1gia4wetEwZqS
SHMQ+jvz6xh6V6sI5cgQY6CtNpW+rVYiLLgI1r9iDr82whFCWp3/TBrO6mICjrKi
1LoSUqvANsVoRUL4DQg1yM2SXhWgpIXfNe+WTdBBB8tfFVQtmaugiMV49QIDAQAB
o4GQMIGNMCwGA1UdEQQlMCOHBH8AAAGHEAAAAAAAAAAAAAAAAAAAAAGCCWxvY2Fs
aG9zdDAdBgNVHSUEFjAUBggrBgEFBQcDAQYIKwYBBQUHAwIwHQYDVR0OBBYEFCIr
qab5u1qfx4S0Ep1yYVoenrTmMB8GA1UdIwQYMBaAFKuEJ5Uu63MuMN7yFHBKIRAo
CDcgMA0GCSqGSIb3DQEBCwUAA4IBAQBaEFKvMwBAAqvmKaRpuFC6U6RobPmRtgdJ
O768fnAWm3getfxHmZwMlqqmK14kPFMe4CPPxkfasFCXqcOeGshR8+sH0Qb73Nu+
HUBvwEtiYowPW6ELXFoGI2anip19BrfZWbuZ8pKZxIXp+UrrvDNWCJzYp8I/8Y4w
NaVJY4JZFE7imZ9Fv+dRVPvSK6vetizSkOTzFxYexxCGkJIzli5dEerCB7c9c9MY
WNPanzB1zAzcvtLuFgCPn+8YPN0Vmt5QRJmO5oq5nv1a4bW2r65IPGHNMLwOq2vu
IP9k9BRzwPvSSVIoCvsMZ77WjgHvurXJYoOphS2Yc+7Zrf8iwG7M
-----END CERTIFICATE-----
`;

const SERVER_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvwIBADANBgkqhkiG9w0BAQEFAASCBKkwggSlAgEAAoIBAQCfyyrRSKn9IZpx
TQXcrOi2I8fnotPbLTpekJEA4HrjDWmvPA0giOLHe/vCCdrk226CedFc6kvcck0d
skr3IB4c3wSotHmnayJowclcmlAqfMCssvPXtoOjNPM4Z2hUQamOtulSpW1CMyCB
gXLftDFnnKEgcDeZaM+QkHWhHAHd8UbJjS1QSVpDggZwYgvu6MoEY6//VTMyjZ19
q/WCJrjB60TBmpJIcxD6O/PrGHpXqwjlyBBjoK02lb6tViIsuAjWv2IOvzbCEUJa
nf9MGs7qYgKOsqLUuhJSq8A2xWhFQvgNCDXIzZJeFaCkhd8175ZN0EEHy18VVC2Z
q6CIxXj1AgMBAAECggEAAWXQS9DYJc3tsSiEkNvVVESHWtwWgNAKNuoKTqjoAkTr
g/whPEPeQfLwbo/SAZb2xj7lCSxGehjo2kXlOHioMsXznzsm5kM+Y46wYXY7FcgO
EmSlU+F1kM+lgfyLkdMaNdSdQVsPk9jpI6DbfZ/wn7CjyyoYHmgniqLs2HorfQK7
+oFoX2KnLg21u4LpIqH2k2ZXmgF5lJBK36ooWyE7faBlYboxeEpbUagwFS36YNSr
/J0M/mNFXmdx/pqYILCjbU7rvlsVwpa4dw5DaG4yKXbIeQQf0JSTKoWtm8ThlMnk
vznI5EJchfKUN/zAGJLIJpy4ZJUdYn3z2JOQcJDmiQKBgQDSeJmyDzy/VwOl3LnR
2HYlM8ymMrIIxABCsVlWEQNb0AUiuL1qZCxVOal8Ev1BvMk089b1cnc1NXv+1cnr
QTe9EIfNLRwv6/tqppBI6Os/c8PiAIzjlhckXtJYlL7yEZ6po2aIjYbBQ2K2S4w/
04SCKrKU7/EQFMNCn6ku11MUGQKBgQDCXCqTksLkEfGT8ifh3pTv5p7aTo6VtGL1
OJqDLeOPeJektv7IxzbxVdZaNL5rQ+OVhS8FFlU69+rK329OkrykqrV+NKo7V9MO
LIb5ZidefeYqeDjNVQO5/qL5zHRi7E//wwtZ7OatPXx4cOF4Y0Ecq2EaX7+HVbYq
744ajXUHPQKBgQClRPo7beefwC4nIgnwE+/CCsjagNh4NaCWvjiOctGWWOSPfU2P
q5V8XskNmsOvyRSeNhNHrViaOaNiWnIx/4ZLOh3JKXEG2GEWQDDwb6W6r6bTYuc/
Fu6ZKrQ1xqeh4eAbCSpMdAWq4MU0rGI3BFr685hDh55dqFAjksgA9ihQkQKBgQCr
nQvvD/hLv1hKpNf4RTvG9CAxbInTv9pc4iT0TTGQPg/P3dDsYZKu13cUYVv9hI1Q
ObAB0u1gywUjKtSyUTiGQUFN9ZyWF38BFen8DuoWMh5oQ40MKNPIiAFJhfECY9xj
XcoJFfe84fyksC81yJX2hZCQ5BhOnCzkjm8wHNVHlQKBgQC8+UXQCujot3LstlMr
NebvSbgJJs1mMkao5dxIK0GsymZ4KzfURbd0D5hc9lT42IZsLk6FjYvOznEprPx9
6wXyxb3dVZWUMLo4oN5w7H6/2qWA6ayFJFioe3TfpFkgkNL4P1p0yg3F5Dm2Gpbq
3Pm+KA851GnldL9vKAuTFHPGVA==
-----END PRIVATE KEY-----
`;

const IMAGE = `ghcr.io/example/realm-agent@sha256:${"a".repeat(64)}`;
const TOKEN = "test-nomad-token";
const SESSION = "pabcdef123456";
const SESSION_B = "p123456abcdef";
const SANDBOX = `realm-${SESSION}`;

interface FakeAllocation {
  readonly ID: string;
  readonly JobID: string;
  ClientStatus: string;
  DesiredStatus: string;
  readonly ModifyIndex: number;
  readonly CreateIndex: number;
}

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly token: string | undefined;
  readonly body: string;
}

type FailureRule = (method: string, path: string) => number | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error("expected a JSON object");
  }
  return value;
}

function asArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error("expected a JSON array");
  }
  return value;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

// A fake Nomad HTTPS API server: mTLS with the same CA, client certificate, ACL token check,
// job/alloc state, and optional injected failures. Every route and refusal path the backend
// uses is served here.
class FakeNomadServer {
  readonly jobs = new Map<string, Record<string, unknown>>();
  readonly allocations = new Map<string, FakeAllocation[]>();
  readonly requests: RecordedRequest[] = [];
  autoAlloc = true;
  expectedToken = TOKEN;
  failureRule: FailureRule | undefined;
  port = 0;
  private server: HttpsServer | undefined;
  private allocCounter = 0;
  private evalCounter = 0;

  async start(): Promise<void> {
    const server = createServer(
      { key: SERVER_KEY, cert: SERVER_CERT, ca: CA_CERT, requestCert: true, rejectUnauthorized: true },
      (req, res) => {
        this.onRequest(req, res);
      },
    );
    this.server = server;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("fake Nomad did not bind a port");
    }
    this.port = address.port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) {
      return;
    }
    this.server = undefined;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      this.route(req, res, Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => {
      res.destroy();
    });
  }

  private route(req: IncomingMessage, res: ServerResponse, body: string): void {
    const method = req.method ?? "GET";
    const requestUrl = new URL(req.url ?? "/", "https://127.0.0.1");
    const rawToken = req.headers["x-nomad-token"];
    const token = typeof rawToken === "string" ? rawToken : undefined;
    const pathAndQuery = `${requestUrl.pathname}${requestUrl.search}`;
    this.requests.push({ method, path: pathAndQuery, token, body });
    const respond = (status: number, payload: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (token !== this.expectedToken) {
      respond(403, { Errors: ["Permission denied"] });
      return;
    }
    const forced = this.failureRule?.(method, pathAndQuery);
    if (forced !== undefined) {
      respond(forced, { Errors: ["injected failure"] });
      return;
    }
    const segments = requestUrl.pathname
      .split("/")
      .filter((part) => part !== "")
      .map((part) => decodeURIComponent(part));

    if (method === "POST" && segments[0] === "v1" && segments[1] === "jobs" && segments.length === 2) {
      const parsed = parseJson(body);
      if (!isRecord(parsed)) {
        respond(400, { Errors: ["invalid body"] });
        return;
      }
      const job = parsed["Job"];
      if (!isRecord(job) || typeof job["ID"] !== "string" || job["ID"] === "") {
        respond(400, { Errors: ["invalid job"] });
        return;
      }
      const jobId = job["ID"];
      this.jobs.set(jobId, job);
      if (this.autoAlloc && job["Stop"] !== true) {
        this.ensureRunningAllocation(jobId);
      }
      this.evalCounter += 1;
      respond(200, { EvalID: `eval-${String(this.evalCounter)}`, EvalCreateIndex: 1, JobModifyIndex: 1 });
      return;
    }

    if (method === "GET" && segments[0] === "v1" && segments[1] === "jobs" && segments.length === 2) {
      const prefix = requestUrl.searchParams.get("prefix") ?? "";
      const listed: Record<string, unknown>[] = [];
      for (const job of this.jobs.values()) {
        const id = job["ID"];
        if (typeof id === "string" && id.startsWith(prefix)) {
          listed.push({ ID: id, Name: job["Name"], Status: job["Stop"] === true ? "dead" : "running", Meta: job["Meta"] });
        }
      }
      respond(200, listed);
      return;
    }

    if (
      method === "GET" &&
      segments[0] === "v1" &&
      segments[1] === "job" &&
      segments[3] === "allocations" &&
      segments.length === 4
    ) {
      const jobId = segments[2];
      if (jobId === undefined || !this.jobs.has(jobId)) {
        respond(404, { Errors: ["job not found"] });
        return;
      }
      respond(200, this.allocations.get(jobId) ?? []);
      return;
    }

    if (method === "GET" && segments[0] === "v1" && segments[1] === "job" && segments.length === 3) {
      const jobId = segments[2];
      const job = jobId === undefined ? undefined : this.jobs.get(jobId);
      if (job === undefined) {
        respond(404, { Errors: ["job not found"] });
        return;
      }
      respond(200, job);
      return;
    }

    if (
      method === "POST" &&
      segments[0] === "v1" &&
      segments[1] === "job" &&
      segments[3] === "stop" &&
      segments.length === 4
    ) {
      const jobId = segments[2];
      const job = jobId === undefined ? undefined : this.jobs.get(jobId);
      if (jobId === undefined || job === undefined) {
        respond(404, { Errors: ["job not found"] });
        return;
      }
      this.jobs.set(jobId, { ...job, Stop: true });
      for (const allocation of this.allocations.get(jobId) ?? []) {
        allocation.DesiredStatus = "stop";
        allocation.ClientStatus = "complete";
      }
      this.evalCounter += 1;
      respond(200, { EvalID: `eval-${String(this.evalCounter)}` });
      return;
    }

    if (
      method === "POST" &&
      segments[0] === "v1" &&
      segments[1] === "allocation" &&
      segments[3] === "stop" &&
      segments.length === 4
    ) {
      const allocationId = segments[2];
      let found = false;
      if (allocationId !== undefined) {
        for (const list of this.allocations.values()) {
          for (const allocation of list) {
            if (allocation.ID === allocationId) {
              allocation.DesiredStatus = "stop";
              allocation.ClientStatus = "complete";
              found = true;
            }
          }
        }
      }
      if (!found) {
        respond(404, { Errors: ["allocation not found"] });
        return;
      }
      this.evalCounter += 1;
      respond(200, { EvalID: `eval-${String(this.evalCounter)}` });
      return;
    }

    if (method === "DELETE" && segments[0] === "v1" && segments[1] === "job" && segments.length === 3) {
      const jobId = segments[2];
      if (jobId === undefined || !this.jobs.has(jobId)) {
        respond(404, { Errors: ["job not found"] });
        return;
      }
      this.jobs.delete(jobId);
      this.allocations.delete(jobId);
      this.evalCounter += 1;
      respond(200, { EvalID: `eval-${String(this.evalCounter)}` });
      return;
    }

    respond(404, { Errors: ["not found"] });
  }

  private ensureRunningAllocation(jobId: string): void {
    const existing = this.allocations.get(jobId) ?? [];
    if (existing.some((allocation) => allocation.ClientStatus === "running" && allocation.DesiredStatus !== "stop")) {
      this.allocations.set(jobId, existing);
      return;
    }
    this.allocCounter += 1;
    const allocation: FakeAllocation = {
      ID: `alloc-${String(this.allocCounter)}`,
      JobID: jobId,
      ClientStatus: "running",
      DesiredStatus: "run",
      ModifyIndex: this.allocCounter,
      CreateIndex: this.allocCounter,
    };
    this.allocations.set(jobId, [...existing, allocation]);
  }
}

function policyOf(backend: RuntimeBackend, workspaceRoot: string, budgets?: BudgetsPolicy): Policy {
  return {
    mode: "fail-closed",
    workspaceRoots: [workspaceRoot],
    credentialAllow: [],
    egressAllow: [],
    shellEnabled: false,
    startupBudgetMs: 200_000,
    toolQueueMs: 2_000,
    isolation: { tier: "workspace", standardRoots: [] },
    threads: { mode: "exclusive" },
    runtime: { backend },
    ...(budgets === undefined ? {} : { budgets }),
  };
}

function writeNomadMaterial(stateDir: string, address: string): void {
  const dir = join(stateDir, "nomad");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const files: Readonly<Record<string, string>> = {
    address,
    "ca.pem": CA_CERT,
    "client.pem": CLIENT_CERT,
    "client-key.pem": CLIENT_KEY,
    token: `${TOKEN}\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    writeFileSync(path, content, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
}

interface Harness {
  readonly fake: FakeNomadServer;
  readonly root: string;
  readonly stateDir: string;
  readonly workspace: string;
  readonly backend: NomadKataBackend;
  backendWith(overrides?: Partial<NomadKataBackendOptions>): NomadKataBackend;
}

async function setup(
  t: TestContext,
  options: { readonly budgets?: BudgetsPolicy; readonly autoAlloc?: boolean; readonly startTimeoutMs?: number } = {},
): Promise<Harness> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "realm-nomad-kata-")));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const stateDir = join(root, "state");
  const workspace = join(root, "project");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const fake = new FakeNomadServer();
  fake.autoAlloc = options.autoAlloc ?? true;
  await fake.start();
  t.after(async () => {
    await fake.stop();
  });
  writeNomadMaterial(stateDir, `https://127.0.0.1:${String(fake.port)}\n`);
  const policy = policyOf("nomad-kata", workspace, options.budgets);
  const backendWith = (overrides: Partial<NomadKataBackendOptions> = {}): NomadKataBackend =>
    new NomadKataBackend({
      config: { image: IMAGE, stateDir },
      policy,
      requestTimeoutMs: 2_000,
      startTimeoutMs: options.startTimeoutMs ?? 500,
      pollIntervalMs: 5,
      ...overrides,
    });
  return { fake, root, stateDir, workspace, backend: backendWith(), backendWith };
}

async function assertCode(work: Promise<unknown>, code: ErrorCode): Promise<void> {
  await assert.rejects(work, (error: unknown) => error instanceof RealmError && error.code === code);
}

void test("FAB-12: create submits one Kata job with only-workspace mount, no bridge and limits; start, probe and status follow", async (t) => {
  const h = await setup(t, { budgets: { cpu: 1, memoryMb: 512, pids: 128, softRatio: 0.8 } });
  const created = await h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace });
  const workspaceReal = realpathSync(h.workspace);
  assert.match(created.containerId, /^realm-[0-9a-f]{24}$/);
  assert.equal(h.fake.jobs.size, 1);
  assert.equal(h.fake.requests.some((request) => request.token !== TOKEN), false);

  const job = asRecord(h.fake.jobs.get(created.containerId));
  assert.equal(job["ID"], created.containerId);
  const meta = asRecord(job["Meta"]);
  assert.equal(meta["realm.managed"], "true");
  assert.equal(meta["realm.session_id"], SESSION);
  assert.equal(meta["realm.workspace_root"], workspaceReal);

  const groups = asArray(job["TaskGroups"]);
  assert.equal(groups.length, 1);
  const group = asRecord(groups[0]);
  assert.equal(group["Networks"], undefined);
  assert.equal(group["Ports"], undefined);

  const tasks = asArray(group["Tasks"]);
  assert.equal(tasks.length, 1);
  const task = asRecord(tasks[0]);
  assert.equal(task["Driver"], "docker");
  const config = asRecord(task["Config"]);
  assert.equal(config["image"], IMAGE);
  assert.equal(config["runtime"], "kata-runtime");
  assert.equal(config["network_mode"], "none");
  assert.deepEqual(config["volumes"], [`${workspaceReal}:/workspace`]);
  assert.equal(config["mounts"], undefined);
  assert.equal(config["pids_limit"], 128);
  const resources = asRecord(task["Resources"]);
  assert.equal(resources["CPU"], 1000);
  assert.equal(resources["MemoryMB"], 512);
  assert.equal(resources["MemoryMaxMB"], 512);

  await h.backend.start(created.containerId, SANDBOX);
  const status = await h.backend.status(created.containerId);
  assert.deepEqual(Object.keys(status).sort(), ["backend", "guestAllocId"]);
  assert.equal(status.backend, "nomad-kata");
  const allocation = h.fake.allocations.get(created.containerId)?.[0];
  assert.ok(allocation !== undefined);
  assert.equal(status.guestAllocId, allocation.ID);
  const guest = readNomadGuestRecord(h.stateDir, SESSION);
  assert.ok(guest !== null, "start records the guest allocation identity");
  assert.equal(guest.jobId, created.containerId);
  assert.equal(guest.allocationId, allocation.ID);
  assert.equal(await h.backend.probe(created.containerId, SANDBOX), "healthy");
});

void test("FAB-12: repeated creates for one project folder reuse the same job id and job", async (t) => {
  const h = await setup(t);
  const first = await h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace });
  const second = await h.backend.create({ idempotencyKey: SESSION_B, workspaceRoot: h.workspace });
  assert.equal(second.containerId, first.containerId);
  assert.equal(h.fake.jobs.size, 1);
  const job = asRecord(h.fake.jobs.get(first.containerId));
  assert.equal(asRecord(job["Meta"])["realm.session_id"], SESSION_B);
});

void test("FAB-12: without policy budgets the hardening profile limits are carried into the job", async (t) => {
  const h = await setup(t);
  const created = await h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace });
  const job = asRecord(h.fake.jobs.get(created.containerId));
  const group = asRecord(asArray(job["TaskGroups"])[0]);
  const task = asRecord(asArray(group["Tasks"])[0]);
  const config = asRecord(task["Config"]);
  assert.equal(config["pids_limit"], 512);
  const resources = asRecord(task["Resources"]);
  assert.equal(resources["CPU"], 2000);
  assert.equal(resources["MemoryMB"], 1024);
  assert.equal(resources["MemoryMaxMB"], 1024);
});

void test("FAB-12: start refuses a pending allocation and succeeds once it is running", async (t) => {
  const h = await setup(t, { autoAlloc: false });
  let clock = 0;
  const backend = h.backendWith({
    now: () => clock,
    wait: (ms: number): Promise<void> => {
      clock += ms;
      return Promise.resolve();
    },
    startTimeoutMs: 100,
    pollIntervalMs: 10,
  });
  const created = await backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace });
  await assertCode(backend.start(created.containerId, SANDBOX), "OPENSHELL_START_FAILED");
  assert.equal(clock >= 100, true);
  h.fake.allocations.set(created.containerId, [
    {
      ID: "alloc-pending",
      JobID: created.containerId,
      ClientStatus: "running",
      DesiredStatus: "run",
      ModifyIndex: 3,
      CreateIndex: 3,
    },
  ]);
  await backend.start(created.containerId, SANDBOX);
  const status = await backend.status(created.containerId);
  assert.equal(status.backend, "nomad-kata");
  assert.equal(status.guestAllocId, "alloc-pending");
});

void test("FAB-12: stop stops the job and start restarts it with a new allocation", async (t) => {
  const h = await setup(t);
  const created = await h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace });
  await h.backend.start(created.containerId, SANDBOX);
  const firstAlloc = (await h.backend.status(created.containerId)).guestAllocId;
  assert.equal(typeof firstAlloc, "string");

  await h.backend.stop(created.containerId, SANDBOX);
  assert.equal(readNomadGuestRecord(h.stateDir, SESSION), null, "stop removes the guest identity");
  const stopRequest = h.fake.requests.find(
    (request) => request.method === "POST" && request.path === `/v1/job/${created.containerId}/stop`,
  );
  assert.ok(stopRequest !== undefined);
  assert.deepEqual(parseJson(stopRequest.body), { JobID: created.containerId, Purge: false });
  assert.equal(asRecord(h.fake.jobs.get(created.containerId))["Stop"], true);
  assert.equal((await h.backend.status(created.containerId)).guestAllocId, null);
  assert.equal(await h.backend.probe(created.containerId, SANDBOX), "unhealthy");

  await h.backend.start(created.containerId, SANDBOX);
  assert.equal(asRecord(h.fake.jobs.get(created.containerId))["Stop"], false);
  const restarted = (await h.backend.status(created.containerId)).guestAllocId;
  assert.equal(typeof restarted, "string");
  assert.notEqual(restarted, firstAlloc);
  const restartedGuest = readNomadGuestRecord(h.stateDir, SESSION);
  assert.ok(restartedGuest !== null);
  assert.equal(restartedGuest.allocationId, restarted);
  assert.equal(await h.backend.probe(created.containerId, SANDBOX), "healthy");
});

void test("FAB-14: destroy stops the guest allocation and purges the job, idempotently", async (t) => {
  const h = await setup(t);
  const created = await h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace });
  await h.backend.start(created.containerId, SANDBOX);
  const allocId = (await h.backend.status(created.containerId)).guestAllocId;
  assert.equal(typeof allocId, "string");

  await h.backend.destroy(created.containerId, SANDBOX);
  assert.equal(readNomadGuestRecord(h.stateDir, SESSION), null, "destroy removes the guest identity");
  assert.equal(h.fake.jobs.has(created.containerId), false);
  assert.equal(h.fake.allocations.has(created.containerId), false);
  assert.equal(
    h.fake.requests.some((request) => request.method === "POST" && request.path === `/v1/allocation/${String(allocId)}/stop`),
    true,
  );
  assert.equal(
    h.fake.requests.some(
      (request) => request.method === "DELETE" && request.path === `/v1/job/${created.containerId}?purge=true`,
    ),
    true,
  );
  const status = await h.backend.status(created.containerId);
  assert.equal(status.backend, "nomad-kata");
  assert.equal(status.guestAllocId, null);
  assert.equal(await h.backend.probe(created.containerId, SANDBOX), "unhealthy");
  // A second destroy of a gone job is a no-op success.
  await h.backend.destroy(created.containerId, SANDBOX);
});

void test("FAB-14: reapGuests purges realm guest jobs and allocations and leaves foreign jobs", async (t) => {
  const h = await setup(t);
  const projectB = join(h.root, "project-b");
  mkdirSync(projectB, { mode: 0o700 });
  const first = await h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace });
  const second = await h.backend.create({ idempotencyKey: SESSION_B, workspaceRoot: projectB });
  h.fake.jobs.set("foreign-job", { ID: "foreign-job", Name: "foreign" });
  await h.backend.start(first.containerId, SANDBOX);
  await h.backend.start(second.containerId, `realm-${SESSION_B}`);
  const allocA = (await h.backend.status(first.containerId)).guestAllocId;
  const allocB = (await h.backend.status(second.containerId)).guestAllocId;
  assert.equal(typeof allocA, "string");
  assert.equal(typeof allocB, "string");
  assert.ok(readNomadGuestRecord(h.stateDir, SESSION) !== null);
  assert.ok(readNomadGuestRecord(h.stateDir, SESSION_B) !== null);

  const result = await h.backend.reapGuests();
  assert.deepEqual([...result.jobsRemoved].sort(), [first.containerId, second.containerId].sort());
  assert.equal(result.allocationsRemoved.includes(String(allocA)), true);
  assert.equal(result.allocationsRemoved.includes(String(allocB)), true);
  assert.equal(h.fake.jobs.has(first.containerId), false);
  assert.equal(h.fake.jobs.has(second.containerId), false);
  assert.equal(h.fake.jobs.has("foreign-job"), true);
  assert.equal(h.fake.allocations.has(first.containerId), false);
  assert.equal(h.fake.allocations.has(second.containerId), false);
  assert.equal(readNomadGuestRecord(h.stateDir, SESSION), null);
  assert.equal(readNomadGuestRecord(h.stateDir, SESSION_B), null);
});

void test("FAB-13: a missing token refuses with SCHEMA_INVALID before any Nomad request", async (t) => {
  const h = await setup(t);
  rmSync(join(h.stateDir, "nomad", "token"));
  await assertCode(h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace }), "SCHEMA_INVALID");
  assert.equal(h.fake.requests.length, 0);
});

void test("FAB-13: an unsafe token file refuses with SCHEMA_INVALID before any Nomad request", async (t) => {
  const h = await setup(t);
  chmodSync(join(h.stateDir, "nomad", "token"), 0o644);
  await assertCode(h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace }), "SCHEMA_INVALID");
  assert.equal(h.fake.requests.length, 0);
});

void test("FAB-13: a missing Nomad connection directory refuses with SCHEMA_INVALID", async (t) => {
  const h = await setup(t);
  rmSync(join(h.stateDir, "nomad"), { recursive: true, force: true });
  await assertCode(h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace }), "SCHEMA_INVALID");
  assert.equal(h.fake.requests.length, 0);
});

void test("FAB-13: an unreachable Nomad endpoint refuses with OPENSHELL_GATEWAY_LOST and never falls back to Podman", async (t) => {
  const h = await setup(t);
  await h.fake.stop();
  await assertCode(h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace }), "OPENSHELL_GATEWAY_LOST");
  assert.equal(h.backend.backend, "nomad-kata");
  assert.equal(h.fake.jobs.size, 0);
});

void test("FAB-13: an injected transport failure refuses with OPENSHELL_GATEWAY_LOST", async (t) => {
  const h = await setup(t);
  const backend = h.backendWith({
    transport: () => Promise.reject(new Error("connection refused")),
  });
  await assertCode(backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace }), "OPENSHELL_GATEWAY_LOST");
  assert.equal(h.fake.requests.length, 0);
  assert.equal(backend.backend, "nomad-kata");
});

void test("FAB-13: non-2xx Nomad answers refuse with operation catalogue codes", async (t) => {
  const h = await setup(t);
  h.fake.failureRule = (method, path) => (method === "POST" && path === "/v1/jobs" ? 500 : undefined);
  await assertCode(h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace }), "OPENSHELL_START_FAILED");
  assert.equal(h.fake.jobs.size, 0);

  h.fake.failureRule = undefined;
  const created = await h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace });
  await h.backend.start(created.containerId, SANDBOX);

  h.fake.failureRule = (method, path) => (method === "GET" && path.endsWith("/allocations") ? 503 : undefined);
  await assertCode(h.backend.status(created.containerId), "OPENSHELL_START_FAILED");
  await assertCode(h.backend.probe(created.containerId, SANDBOX), "OPENSHELL_START_FAILED");

  h.fake.failureRule = (method, path) => (method === "POST" && path === `/v1/job/${created.containerId}/stop` ? 500 : undefined);
  await assertCode(h.backend.stop(created.containerId, SANDBOX), "AGENTOS_STOP_FAILED");

  h.fake.failureRule = (method) => (method === "DELETE" ? 500 : undefined);
  await assertCode(h.backend.destroy(created.containerId, SANDBOX), "AGENTOS_STOP_FAILED");
});

void test("FAB-13: an ACL refusal (403) refuses with a catalogue code and does not fall back", async (t) => {
  const h = await setup(t);
  h.fake.expectedToken = "a-different-token";
  await assertCode(h.backend.create({ idempotencyKey: SESSION, workspaceRoot: h.workspace }), "OPENSHELL_START_FAILED");
  assert.equal(h.fake.jobs.size, 0);
  assert.equal(h.backend.backend, "nomad-kata");
});

void test("FAB-12: backend selection maps policy runtime.backend, defaults to podman, and refuses a podman policy for the Nomad factory", async (t) => {
  const h = await setup(t);
  const podmanPolicy = policyOf("podman", h.workspace);
  assert.equal(runtimeBackendOf(podmanPolicy), "podman");
  assert.equal(runtimeBackendOf({}), "podman");
  assert.equal(runtimeBackendOf(policyOf("nomad-kata", h.workspace)), "nomad-kata");
  assert.deepEqual(runtimeStatusOf("podman"), { backend: "podman" });
  assert.deepEqual(runtimeStatusOf("nomad-kata", "alloc-x"), { backend: "nomad-kata", guestAllocId: "alloc-x" });
  assert.deepEqual(runtimeStatusOf("nomad-kata", null), { backend: "nomad-kata", guestAllocId: null });
  assert.throws(
    () =>
      createNomadKataBackend({
        config: { image: IMAGE, stateDir: h.stateDir },
        policy: podmanPolicy,
      }),
    (error: unknown) => error instanceof RealmError && error.code === "SCHEMA_INVALID",
  );
  const nomad = createNomadKataBackend({
    config: { image: IMAGE, stateDir: h.stateDir },
    policy: policyOf("nomad-kata", h.workspace),
  });
  assert.equal(nomad.backend, "nomad-kata");
});
