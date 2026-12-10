// The `ssh-forced-command` recipe: Realm owns one authorized_keys line for a host key, and
// sshd runs the forced command for that key only, with forwarding disabled, ignoring any
// command the peer asked for. The workspace and the public key line are per-deployment
// install-time values, threaded in by the installer (install.ts); the recipe table carries
// empty placeholders for them, so planning without them refuses SCHEMA_INVALID.

import { makeRealmError } from "../core/errors.js";
import type { ReceiptEntry } from "./receipt.js";
import {
  currentOf,
  detectEol,
  dirCleanup,
  entryFlags,
  HostRefusal,
  makeEntry,
  missingDirsFor,
  noopChange,
  priorEntry,
  removeFileChange,
  requireRelPath,
  sha256Text,
  stripCr,
  writeChange,
  type PlanState,
  type RecipePlan,
} from "./recipe.js";
import type { InstallRecipe } from "./types.js";
// ---- ssh-forced-command ------------------------------------------------------------------
//
// The one authorized_keys line Realm owns for a host key: sshd runs the forced command for
// that key only, with forwarding disabled, and any command the peer asked for is ignored.

const SSH_FORCED_PREFIX = "command=\"realm ssh-session --workspace ";
const SSH_FORCED_OPTIONS = "\",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ";
const SSH_KEY_LINE = /^([A-Za-z0-9][A-Za-z0-9._-]*) ([A-Za-z0-9+/]+={0,2})(?: ([^\r\n"]*))?$/;
const SSH_AGENT_ARG = /^[^\s"'\r\n\0]+$/;
const SSH_WORKSPACE = /^\/[^\s"'\r\n\0]*$/;

type SshForcedRecipe = Extract<InstallRecipe, { kind: "ssh-forced-command" }>;

function sshKeyId(keyLine: string): string {
  const match = SSH_KEY_LINE.exec(keyLine);
  const keyType = match?.[1];
  const blob = match?.[2];
  if (keyType === undefined || blob === undefined) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return keyType + " " + blob;
}

function sshForcedLine(recipe: SshForcedRecipe): { readonly line: string; readonly keyId: string } {
  if (!SSH_WORKSPACE.test(recipe.workspace) || recipe.workspace.length > 1024) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (recipe.agent.length === 0 || recipe.agent.length > 32 || recipe.agent.some((arg) => !SSH_AGENT_ARG.test(arg))) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const keyId = sshKeyId(recipe.keyLine);
  const line = SSH_FORCED_PREFIX + recipe.workspace + " -- " + recipe.agent.join(" ") + SSH_FORCED_OPTIONS + recipe.keyLine;
  return { line, keyId };
}

function sshLineKeyId(line: string): string | null {
  let rest = line;
  if (rest.startsWith("command=\"")) {
    const close = rest.indexOf("\",");
    if (close === -1) {
      return null;
    }
    const after = rest.slice(close + 2);
    const space = after.indexOf(" ");
    if (space === -1) {
      return null;
    }
    rest = after.slice(space + 1);
  } else {
    const space = rest.indexOf(" ");
    if (space === -1) {
      return null;
    }
    if (rest.slice(0, space).includes("=")) {
      rest = rest.slice(space + 1);
    }
  }
  const match = SSH_KEY_LINE.exec(rest);
  const keyType = match?.[1];
  const blob = match?.[2];
  return keyType === undefined || blob === undefined ? null : keyType + " " + blob;
}

interface SshLine {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function sshLines(content: string): SshLine[] {
  const out: SshLine[] = [];
  let start = 0;
  for (let index = 0; index !== content.length; index += 1) {
    if (content[index] === "\n") {
      out.push({ text: stripCr(content.slice(start, index)), start, end: index });
      start = index + 1;
    }
  }
  if (start !== content.length) {
    out.push({ text: stripCr(content.slice(start)), start, end: content.length });
  }
  return out;
}

export function planSshInstall(recipe: SshForcedRecipe, state: PlanState): RecipePlan {
  const file = requireRelPath(recipe.file);
  const rendered = sshForcedLine(recipe);
  const desiredHash = sha256Text(rendered.line);
  const current = currentOf(state, file);
  const prior = priorEntry(state, "ssh-forced-command", file);
  const lines = current === null ? [] : sshLines(current);
  const matches = lines.filter((candidate) => sshLineKeyId(candidate.text) === rendered.keyId);
  if (matches.length > 1) {
    throw new HostRefusal("foreign-content");
  }
  const owned = matches[0];
  if (owned !== undefined && current !== null) {
    if (owned.text === rendered.line) {
      if (prior !== undefined && prior.ownedSha256 === desiredHash) {
        return { changes: [noopChange(file, current)], entries: [prior] };
      }
      throw new HostRefusal("foreign-content");
    }
    if (prior === undefined || prior.ownedSha256 !== sha256Text(owned.text)) {
      throw new HostRefusal("foreign-content");
    }
    const after = current.slice(0, owned.start) + rendered.line + current.slice(owned.end);
    return {
      changes: [writeChange(file, current, after)],
      entries: [makeEntry("ssh-forced-command", file, current, after, { ownedSha256: desiredHash, ...entryFlags(prior) })],
    };
  }
  const eol = current === null ? "\n" : detectEol(current);
  const body = rendered.line + eol;
  const flags: { -readonly [K in keyof ReceiptEntry]?: ReceiptEntry[K] } = {};
  let after: string;
  if (current === null) {
    after = body;
    flags.createdFile = true;
    const dirs = missingDirsFor([file], state.dirs);
    if (dirs.length > 0) {
      flags.createdDirs = dirs;
    }
  } else if (current === "" || current.endsWith("\n")) {
    after = current + body;
  } else {
    after = current + eol + body;
    flags.separatorAdded = true;
  }
  return {
    changes: [writeChange(file, current, after)],
    entries: [makeEntry("ssh-forced-command", file, current, after, { ownedSha256: desiredHash, ...flags })],
  };
}

export function planSshUninstall(recipe: SshForcedRecipe, state: PlanState): RecipePlan {
  const entry = state.receipt.find((candidate) => candidate.kind === "ssh-forced-command");
  if (entry === undefined) {
    return { changes: [], entries: [] };
  }
  if (entry.path !== requireRelPath(recipe.file) || entry.ownedSha256 === undefined) {
    throw new HostRefusal("drifted");
  }
  const file = entry.path;
  const current = currentOf(state, file);
  if (current === null) {
    return { changes: [noopChange(file, null), ...dirCleanup([entry], new Set(), state)], entries: [] };
  }
  const located = sshLines(current).find((candidate) => sha256Text(candidate.text) === entry.ownedSha256);
  if (located === undefined) {
    throw new HostRefusal("drifted");
  }
  let head = current.slice(0, located.start);
  if (entry.separatorAdded === true) {
    if (head.endsWith("\r\n")) {
      head = head.slice(0, -2);
    } else if (head.endsWith("\n")) {
      head = head.slice(0, -1);
    }
  }
  let tail = current.slice(located.end);
  if (tail.startsWith("\r\n")) {
    tail = tail.slice(2);
  } else if (tail.startsWith("\n")) {
    tail = tail.slice(1);
  }
  const after = head + tail;
  if (entry.createdFile === true && after === "") {
    return { changes: [removeFileChange(file, current), ...dirCleanup([entry], new Set([file]), state)], entries: [] };
  }
  return { changes: [writeChange(file, current, after), ...dirCleanup([entry], new Set(), state)], entries: [] };
}

export function ownedSshForcedPart(recipe: SshForcedRecipe, content: string): { readonly parsed: boolean; readonly sha256: string | null } {
  const rendered = sshForcedLine(recipe);
  for (const candidate of sshLines(content)) {
    if (candidate.text.startsWith(SSH_FORCED_PREFIX) && sshLineKeyId(candidate.text) === rendered.keyId) {
      return { parsed: true, sha256: sha256Text(candidate.text) };
    }
  }
  return { parsed: true, sha256: null };
}
