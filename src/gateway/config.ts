// Public MCP gateway configuration (FAB-15..17). The gateway reads no environment: its listener,
// bot token records and workspace-to-daemon map arrive as this validated configuration object.
// Tokens are bearer capabilities; validation errors never echo a token or any other value.

import { createHash } from "node:crypto";
import { makeRealmError } from "../core/errors.js";

export interface GatewayRateLimit {
  // Burst size: the most requests a bot may have in credit at once.
  readonly capacity: number;
  // Sustained refill, in requests per second (zero disables refill).
  readonly refillPerSecond: number;
}

export interface GatewayBotRecord {
  // Bounded lowercase id; also the audit host field of the bot's lines.
  readonly botId: string;
  // The bearer capability this bot presents. Never logged, never echoed in an error.
  readonly token: string;
  // Canonical absolute workspace roots (projects) this bot may use. A bot can name no other.
  readonly workspaces: readonly string[];
  readonly rateLimit?: GatewayRateLimit;
}

export interface GatewayTlsConfig {
  readonly certPath: string;
  readonly keyPath: string;
}

export interface GatewayConfig {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly tls?: GatewayTlsConfig;
  readonly bots: readonly GatewayBotRecord[];
  // Canonical workspace root -> daemon control socket path.
  readonly workspaces: Readonly<Record<string, string>>;
  readonly rateLimit: GatewayRateLimit;
  // State directory for the gateway's audit chain, authority and events (the CLI requires it).
  readonly stateDir?: string;
}

const DEFAULT_PATH = "/mcp";
const DEFAULT_RATE_LIMIT: GatewayRateLimit = Object.freeze({ capacity: 60, refillPerSecond: 1 });
const BOT_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const HOST_PATTERN = /^[A-Za-z0-9.:[\]-]{1,255}$/;
const TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9._~-]+$/;
const MAX_PATH_LENGTH = 4096;

function invalid(): never {
  throw makeRealmError("SCHEMA_INVALID");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.hasOwn(record, key)) && Object.keys(record).every((key) => allowed.has(key));
}

// A canonical absolute path spelling: rooted, at least one segment, no empty, `.` or `..` segment and no control
// character. The binding-receipt contract uses the same workspace spelling, so a receipt names it byte for byte.
function isCanonicalAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("/") || value.length <= 1 || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  const segments = value.split("/").slice(1);
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

// Any rooted path text (certificate, key or socket path): absolute, bounded, no control character.
function isRootedPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("/") || value.length <= 1 || value.length > MAX_PATH_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function isEndpointPath(value: string): boolean {
  if (value.length === 0 || value.length > 256 || !value.startsWith("/")) {
    return false;
  }
  const segments = value.split("/").slice(1);
  return segments.length > 0 && segments.every((segment) => segment !== "" && segment !== "." && segment !== ".." && SEGMENT_PATTERN.test(segment));
}

function parseRateLimit(value: unknown): GatewayRateLimit | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, ["capacity", "refillPerSecond"], [])) {
    return undefined;
  }
  const capacity = value["capacity"];
  const refillPerSecond = value["refillPerSecond"];
  if (typeof capacity !== "number" || !Number.isInteger(capacity) || capacity < 1 || capacity > 10_000) {
    return undefined;
  }
  if (typeof refillPerSecond !== "number" || !Number.isFinite(refillPerSecond) || refillPerSecond < 0 || refillPerSecond > 10_000) {
    return undefined;
  }
  return { capacity, refillPerSecond };
}

function parseTls(value: unknown): GatewayTlsConfig | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, ["certPath", "keyPath"], [])) {
    return undefined;
  }
  const certPath = value["certPath"];
  const keyPath = value["keyPath"];
  if (!isRootedPath(certPath) || !isRootedPath(keyPath)) {
    return undefined;
  }
  return { certPath, keyPath };
}

function parseWorkspaces(value: unknown): Readonly<Record<string, string>> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 1024) {
    return undefined;
  }
  const table = Object.create(null) as Record<string, string>;
  for (const [workspace, socketPath] of entries) {
    if (!isCanonicalAbsolutePath(workspace) || !isRootedPath(socketPath)) {
      return undefined;
    }
    table[workspace] = socketPath;
  }
  return Object.freeze(table);
}

function parseBots(value: unknown, workspaces: Readonly<Record<string, string>>): readonly GatewayBotRecord[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
    return undefined;
  }
  const bots: GatewayBotRecord[] = [];
  const seenBots = new Set<string>();
  const seenTokens = new Set<string>();
  for (const raw of value) {
    if (!isRecord(raw) || !hasOnlyKeys(raw, ["botId", "token", "workspaces"], ["rateLimit"])) {
      return undefined;
    }
    const botId = raw["botId"];
    const token = raw["token"];
    const listed = raw["workspaces"];
    if (typeof botId !== "string" || !BOT_ID_PATTERN.test(botId) || typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      return undefined;
    }
    if (!Array.isArray(listed) || listed.length === 0 || listed.length > 64) {
      return undefined;
    }
    const digest = createHash("sha256").update(token, "utf8").digest("hex");
    if (seenBots.has(botId) || seenTokens.has(digest)) {
      return undefined;
    }
    seenBots.add(botId);
    seenTokens.add(digest);
    const scoped: string[] = [];
    for (const workspace of listed) {
      if (!isCanonicalAbsolutePath(workspace) || !Object.hasOwn(workspaces, workspace) || scoped.includes(workspace)) {
        return undefined;
      }
      scoped.push(workspace);
    }
    const rateLimit = raw["rateLimit"] === undefined ? undefined : parseRateLimit(raw["rateLimit"]);
    if (raw["rateLimit"] !== undefined && rateLimit === undefined) {
      return undefined;
    }
    bots.push(
      Object.freeze({
        botId,
        token,
        workspaces: Object.freeze(scoped),
        ...(rateLimit === undefined ? {} : { rateLimit }),
      }),
    );
  }
  return Object.freeze(bots);
}

export function loadGatewayConfig(text: string): GatewayConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return invalid();
  }
  if (!isRecord(parsed) || !hasOnlyKeys(parsed, ["host", "port", "bots", "workspaces"], ["path", "tls", "rateLimit", "stateDir"])) {
    return invalid();
  }
  const host = parsed["host"];
  const port = parsed["port"];
  if (typeof host !== "string" || !HOST_PATTERN.test(host)) {
    return invalid();
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
    return invalid();
  }
  const rawPath = parsed["path"];
  const path = rawPath === undefined ? DEFAULT_PATH : rawPath;
  if (typeof path !== "string" || !isEndpointPath(path)) {
    return invalid();
  }
  const tls = parsed["tls"] === undefined ? undefined : parseTls(parsed["tls"]);
  if (parsed["tls"] !== undefined && tls === undefined) {
    return invalid();
  }
  const workspaces = parseWorkspaces(parsed["workspaces"]);
  if (workspaces === undefined) {
    return invalid();
  }
  const bots = parseBots(parsed["bots"], workspaces);
  if (bots === undefined) {
    return invalid();
  }
  const rateLimit = parsed["rateLimit"] === undefined ? DEFAULT_RATE_LIMIT : parseRateLimit(parsed["rateLimit"]);
  if (rateLimit === undefined) {
    return invalid();
  }
  const stateDir = parsed["stateDir"];
  if (stateDir !== undefined && !isCanonicalAbsolutePath(stateDir)) {
    return invalid();
  }
  return Object.freeze({
    host,
    port,
    path,
    ...(tls === undefined ? {} : { tls }),
    bots,
    workspaces,
    rateLimit,
    ...(stateDir === undefined ? {} : { stateDir }),
  });
}
