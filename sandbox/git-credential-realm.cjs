#!/usr/bin/env node
// git-credential-realm: the in-sandbox end of Realm's host-side git credential broker (docs/policy-reference.md,
// "gitCredentials"). It is a git credential helper (`git-credential-realm get|store|erase`) and, as `relay`, the
// long-lived process the daemon starts in the sandbox to carry the helper's requests to the host.
//
//   get      reads git's attributes on stdin, asks the relay's socket for a credential for (host, repository path), and
//            prints username, password and password_expiry_utc to git. When the broker refuses, or no relay answers,
//            it prints nothing and a one-line hint on stderr, so git falls through exactly as if no helper existed.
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

function runGet() {
  readAttributes((text) => {
    const attributes = parseAttributes(text);
    const host = attributes.host;
    const repoPath = attributes.path;
    if (attributes.protocol !== "https" || typeof host !== "string" || typeof repoPath !== "string" || host === "" || repoPath === "") {
      process.exit(0);
    }
    const socket = net.createConnection(socketPath());
    let buffer = "";
    let settled = false;
    const finish = (answer) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      if (answer !== undefined && answer.ok === true && typeof answer.username === "string" && typeof answer.password === "string") {
        let out = `username=${answer.username}\npassword=${answer.password}\n`;
        if (Number.isInteger(answer.expiresAtMs) && answer.expiresAtMs > 0) {
          out += `password_expiry_utc=${String(Math.floor(answer.expiresAtMs / 1000))}\n`;
        }
        process.stdout.write(out, () => process.exit(0));
        return;
      }
      process.stderr.write(HINT, () => process.exit(0));
    };
    const timer = setTimeout(() => finish(undefined), ANSWER_TIMEOUT_MS);
    timer.unref();
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ host, path: repoPath })}\n`);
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
      process.stdout.write(`${JSON.stringify({ id, host: request.host, path: request.path })}\n`);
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
} else if (operation === "relay") {
  runRelay();
} else if (operation === "store" || operation === "erase") {
  drainStdin();
} else {
  process.stderr.write("usage: git-credential-realm get|store|erase|relay\n");
  process.exit(2);
}
