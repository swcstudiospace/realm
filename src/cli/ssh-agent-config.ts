// The configuration home of one `realm ssh-session` agent. The Muse settings entry that starts
// `realm mcp --host muse-ssh` only works beside a running session broker, so it lives in a
// per-session configuration home and never in the account's own Muse settings, which local Muse
// runs keep reading. Every other entry of the real configuration home is linked through
// unchanged; only muse/settings.json is a copy with the session's realm entry set.

import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRealmError } from "../core/errors.js";
import { errnoOf } from "../fs/canonicalize.js";

export interface SessionAgentConfigInput {
  // The account's configuration home (XDG_CONFIG_HOME, or .config under HOME).
  readonly sourceHome: string;
  // An existing, empty, private directory that becomes the agent's XDG_CONFIG_HOME.
  readonly targetHome: string;
  // Muse drops the inherited XDG_RUNTIME_DIR before spawning MCP children, so the realm child
  // gets the broker's runtime directory through its own entry. Undefined: the broker uses HOME.
  readonly runtimeDir: string | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Links every entry of `source` into `target` except `skip`. A missing source links nothing.
function linkEntries(source: string, target: string, skip: string): void {
  let names: readonly string[];
  try {
    names = readdirSync(source);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return;
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  for (const name of names) {
    if (name !== skip) {
      symlinkSync(join(source, name), join(target, name));
    }
  }
}

// The account's Muse settings, or a fresh document when there are none. A file Muse itself
// could not load (not a JSON object, or using the rival `mcp_servers` spelling) refuses.
function readSettings(path: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") {
      return { schema_version: 1 };
    }
    throw makeRealmError("SCHEMA_INVALID");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeRealmError("SCHEMA_INVALID");
  }
  if (!isPlainObject(parsed) || Object.hasOwn(parsed, "mcp_servers")) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return parsed;
}

export function writeSessionAgentConfig(input: SessionAgentConfigInput): void {
  linkEntries(input.sourceHome, input.targetHome, "muse");
  const sourceMuse = join(input.sourceHome, "muse");
  const targetMuse = join(input.targetHome, "muse");
  mkdirSync(targetMuse, { mode: 0o700 });
  linkEntries(sourceMuse, targetMuse, "settings.json");
  const settings = readSettings(join(sourceMuse, "settings.json"));
  const servers = settings["mcpServers"] ?? {};
  if (!isPlainObject(servers)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const realm = {
    type: "stdio",
    command: process.execPath,
    args: [fileURLToPath(new URL("./main.js", import.meta.url)), "mcp", "--host", "muse-ssh"],
    required: true,
    ...(input.runtimeDir === undefined ? {} : { env: { XDG_RUNTIME_DIR: input.runtimeDir } }),
  };
  writeFileSync(join(targetMuse, "settings.json"), `${JSON.stringify({ ...settings, mcpServers: { ...servers, realm } }, null, 2)}\n`, {
    mode: 0o600,
  });
}
