#!/usr/bin/env node
// git-credential-realm: the in-sandbox end of Realm's host-side git credential broker (docs/policy-reference.md,
// "gitCredentials"). It is a git credential helper (`git-credential-realm get|store|erase`) and, as `relay`, the
// long-lived process the daemon starts in the sandbox to carry the helper's requests to the host.
//
//   get      reads git's attributes on stdin, asks the relay's socket for a ticket for (host, repository path), redeems that
//            ticket for the same host and path, and prints username, password and password_expiry_utc to git. When the
//            broker refuses either step, or no relay answers, it prints nothing and a one-line hint on stderr, so git falls
//            through exactly as if no helper existed.
//   token    `token <capability> <host> <path>` does the same two steps for a declared capability (a package registry or API
//            token, policy key "brokers") and prints the token alone on stdout; exit 1 with a hint on stderr when it is refused.
//
// A credential is never delivered by the request that asks for it: the broker answers a request with a single-use ticket
// (valid for seconds, bound to the capability, host and exact path) and releases the credential once, to the redeem of that
// ticket. The ticket is held in this process's memory between the two steps and written nowhere.
//   store    reads stdin and does nothing. A credential is never written anywhere in the sandbox.
//   erase    reads stdin and does nothing.
//   relay    listens on the socket below and forwards each request as one JSON line on stdout; reads the daemon's one-line
//            answers on stdin. It ends when stdin ends. A credential passes through its memory only.
//
// The file is plain CommonJS with no dependency, so the image needs nothing but node. It reads the environment only for
// the socket path override REALM_GIT_BROKER_SOCKET, which exists for tests; in the sandbox the workload environment is
// cleared to an allowlist and the default path applies.
"use strict";

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const DEFAULT_SOCKET = "/scratch/home/.realm-git-broker/relay.sock";
const MAX_LINE = 2048;
const MAX_ANSWER = 16384;
const ANSWER_TIMEOUT_MS = 15000;
const MAX_PENDING = 8;
const CAPABILITY_ID = /^[a-z][a-z0-9-]{0,62}$/;
const TICKET = /^rbt1\.[A-Za-z0-9_-]{32}$/;
const TOKEN_HINT = "git-credential-realm: no token from the realm broker (capability, host or path not allowed, or the session is not active)\n";
const HINT = "git-credential-realm: no credential from the realm broker (disabled, repository not allowed, or the session is not active)\n";

function socketPath() {
  const override = process.env.REALM_GIT_BROKER_SOCKET;
  return typeof override === "string" && override.length > 0 ? override : DEFAULT_SOCKET;
}

// Reads stdin to its end, or to the blank line that ends git's attribute list.
function readAttributes(done) {
  let text = "";
  let finished = false;
  const finish = () => {
    if (!finished) {
      finished = true;
      done(text);
    }
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    text += chunk;
    if (text.length > MAX_LINE * 4) {
      text = text.slice(0, MAX_LINE * 4);
      finish();
    } else if (text.includes("\n\n")) {
      finish();
    }
  });
  process.stdin.on("end", finish);
  process.stdin.on("error", finish);
}

function parseAttributes(text) {
  const attributes = Object.create(null);
  for (const line of text.split("\n")) {
    if (line === "") {
      break;
    }
    const at = line.indexOf("=");
    if (at > 0) {
      attributes[line.slice(0, at)] = line.slice(at + 1);
    }
  }
  return attributes;
}

// Asks the broker for a credential in the two steps it requires: a request that is answered with a ticket, then the redeem of
// that ticket for the same capability, host and path. done receives the broker's answer to the redeem, or undefined when
// either step is refused, no relay answers, or the first answer carries no well-formed ticket.
function askBroker(payload, done) {
  askRelay(payload, (issued) => {
    if (issued === undefined || issued.ok !== true || typeof issued.ticket !== "string" || !TICKET.test(issued.ticket)) {
      done(undefined);
      return;
    }
    askRelay({ ...payload, ticket: issued.ticket }, done);
  });
}

// Sends one request to the relay's socket and calls done with the daemon's answer, or with undefined when no relay answers,
// the answer is malformed or too long, or the answer timeout passes. It is called at most once.
function askRelay(payload, done) {
  const socket = net.createConnection(socketPath());
  let buffer = "";
  let settled = false;
  const finish = (answer) => {
    if (settled) {
      return;
    }
    settled = true;
    socket.destroy();
    done(answer);
  };
  const timer = setTimeout(() => finish(undefined), ANSWER_TIMEOUT_MS);
  timer.unref();
  socket.setEncoding("utf8");
  socket.on("connect", () => {
    socket.write(`${JSON.stringify(payload)}\n`);
  });
  socket.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_ANSWER) {
      finish(undefined);
      return;
    }
    const end = buffer.indexOf("\n");
    if (end >= 0) {
      let answer;
      try {
        answer = JSON.parse(buffer.slice(0, end));
      } catch {
        answer = undefined;
      }
      finish(answer);
    }
  });
  socket.on("error", () => finish(undefined));
  socket.on("close", () => finish(undefined));
}

function runGet() {
  readAttributes((text) => {
    const attributes = parseAttributes(text);
    const host = attributes.host;
    const repoPath = attributes.path;
    if (attributes.protocol !== "https" || typeof host !== "string" || typeof repoPath !== "string" || host === "" || repoPath === "") {
      process.exit(0);
    }
    askBroker({ host, path: repoPath }, (answer) => {
      if (answer !== undefined && answer.ok === true && typeof answer.username === "string" && typeof answer.password === "string") {
        let out = `username=${answer.username}\npassword=${answer.password}\n`;
        if (Number.isInteger(answer.expiresAtMs) && answer.expiresAtMs > 0) {
          out += `password_expiry_utc=${String(Math.floor(answer.expiresAtMs / 1000))}\n`;
        }
        process.stdout.write(out, () => process.exit(0));
        return;
      }
      process.stderr.write(HINT, () => process.exit(0));
    });
  });
}

// token <capability> <host> <path>: asks the broker for the declared capability and prints the token alone on stdout, for a
// package manager or an HTTPS client to read once, into a variable or environment of that one process. Never write it to a
// configuration file: the token is the host's own bearer credential, with the scope of the host's token, and the broker's
// allowlists decide who may ask, not what the token can do. Unlike `get` it exits 1 with a hint on stderr when the broker
// refuses, so a script fails rather than carrying on with an empty token. The token is printed to the caller's stdout and
// written nowhere.
function runToken(capability, host, tokenPath) {
  if (!CAPABILITY_ID.test(capability || "") || typeof host !== "string" || host === "" || typeof tokenPath !== "string" || tokenPath === "") {
    process.stderr.write("usage: git-credential-realm token <capability> <host> <path>\n");
    process.exit(2);
  }
  askBroker({ capability, host, path: tokenPath }, (answer) => {
    if (answer !== undefined && answer.ok === true && typeof answer.password === "string") {
      process.stdout.write(`${answer.password}\n`, () => process.exit(0));
      return;
    }
    process.stderr.write(TOKEN_HINT, () => process.exit(1));
  });
}

function drainStdin() {
  process.stdin.resume();
  process.stdin.on("data", () => {});
  process.stdin.on("end", () => process.exit(0));
  process.stdin.on("error", () => process.exit(0));
}

function runRelay() {
  const sock = socketPath();
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  try {
    fs.unlinkSync(sock);
  } catch (error) {
    if (error.code !== "ENOENT") {
      process.exit(1);
    }
  }
  // Requests wait here for the daemon's answer, by id.
  const pending = new Map();
  let next = 1;
  const answerPending = (id, line) => {
    const entry = pending.get(id);
    if (entry !== undefined) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.socket.end(`${line}\n`);
    }
  };
  const server = net.createServer((client) => {
    let buffer = "";
    let forwarded = false;
    client.setEncoding("utf8");
    client.on("error", () => client.destroy());
    client.on("data", (chunk) => {
      if (forwarded) {
        return;
      }
      buffer += chunk;
      if (buffer.length > MAX_LINE) {
        client.destroy();
        return;
      }
      const end = buffer.indexOf("\n");
      if (end < 0) {
        return;
      }
      forwarded = true;
      let request;
      try {
        request = JSON.parse(buffer.slice(0, end));
      } catch {
        request = undefined;
      }
      if (
        request === undefined ||
        request === null ||
        typeof request.host !== "string" ||
        typeof request.path !== "string" ||
        (request.ticket !== undefined && (typeof request.ticket !== "string" || !TICKET.test(request.ticket))) ||
        (request.capability !== undefined && (typeof request.capability !== "string" || !CAPABILITY_ID.test(request.capability))) ||
        pending.size >= MAX_PENDING
      ) {
        client.end(`${JSON.stringify({ ok: false })}\n`);
        return;
      }
      const id = next;
      next = next >= 2147483647 ? 1 : next + 1;
      const timer = setTimeout(() => answerPending(id, JSON.stringify({ ok: false })), ANSWER_TIMEOUT_MS);
      pending.set(id, { socket: client, timer });
      client.on("close", () => {
        const entry = pending.get(id);
        if (entry !== undefined) {
          clearTimeout(entry.timer);
          pending.delete(id);
        }
      });
      const frame = { id, host: request.host, path: request.path };
      if (request.capability !== undefined) {
        frame.capability = request.capability;
      }
      if (request.ticket !== undefined) {
        frame.ticket = request.ticket;
      }
      process.stdout.write(`${JSON.stringify(frame)}\n`);
    });
  });
  const stop = () => {
    server.close();
    try {
      fs.unlinkSync(sock);
    } catch {
      // The socket file is already gone; nothing is left to remove.
    }
    process.exit(0);
  };
  server.listen(sock, () => {
    fs.chmodSync(sock, 0o600);
  });
  server.on("error", () => process.exit(1));
  let inbound = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    inbound += chunk;
    for (let end = inbound.indexOf("\n"); end >= 0; end = inbound.indexOf("\n")) {
      const line = inbound.slice(0, end);
      inbound = inbound.slice(end + 1);
      let answer;
      try {
        answer = JSON.parse(line);
      } catch {
        answer = undefined;
      }
      if (answer !== undefined && answer !== null && Number.isInteger(answer.id)) {
        const { id, ...rest } = answer;
        answerPending(id, JSON.stringify(rest));
      }
    }
    if (inbound.length > MAX_ANSWER) {
      stop();
    }
  });
  process.stdin.on("end", stop);
  process.stdin.on("error", stop);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

const operation = process.argv[2];
if (operation === "get") {
  runGet();
} else if (operation === "token") {
  runToken(process.argv[3], process.argv[4], process.argv[5]);
} else if (operation === "relay") {
  runRelay();
} else if (operation === "store" || operation === "erase") {
  drainStdin();
} else {
  process.stderr.write("usage: git-credential-realm get|store|erase|relay|token\n");
  process.exit(2);
}
