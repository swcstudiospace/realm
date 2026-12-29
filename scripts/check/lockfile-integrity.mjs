// Lockfile integrity gate (Phase 7 supply-chain item). Builtins only, and it fetches nothing: it reads package-lock.json
// and checks its own claims. Every `packages` entry with a `resolved` URL must carry an `integrity` value that is a
// sha512 SRI string, must resolve to https://registry.npmjs.org and nowhere else, and no entry may be a `link`
// (a `file:` workspace or path dependency) or declare a dependency on a `file:`, `link:` or git source. Re-hashing a
// tarball against its integrity value is deliberately out of scope here; `npm ci` does that on every install.
// A pnpm-lock.yaml beside it (the Bazel npm translation installs from that file, see docs/bazel.md) must lock exactly
// the same name@version set with the same integrity values, may resolve a package by integrity only, and may link only
// the dependency edges package-lock.json has.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_LOCKFILE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "package-lock.json");

export const ALLOWED_REGISTRY_HOST = "registry.npmjs.org";

const SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
// A dependency spec that names a path, a git remote or a tarball URL instead of a registry version or range. An
// `npm:` alias is a registry spec and is not matched.
const NON_REGISTRY_SPEC = /^(?:file:|link:|git\+|git:|git@|github:|gitlab:|bitbucket:|gist:|[a-z][a-z0-9+.-]*:\/\/)/i;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolvedViolation(resolved) {
  let url;
  try {
    url = new URL(resolved);
  } catch {
    return `resolved is not a URL: ${resolved}`;
  }
  if (url.protocol !== "https:" || url.host !== ALLOWED_REGISTRY_HOST) {
    return `resolves to ${url.protocol}//${url.host}, not https://${ALLOWED_REGISTRY_HOST}`;
  }
  return undefined;
}

// Returns { checked, violations } for a parsed lockfile. `checked` counts the entries that carry a `resolved` URL.
// Each violation is { entry, reason } where entry is the lockfile key ("" is the root project).
export function checkLockfile(lock) {
  const violations = [];
  if (!isRecord(lock) || !isRecord(lock.packages)) {
    return { checked: 0, violations: [{ entry: "", reason: "lockfile has no packages map (lockfileVersion 2 or 3 required)" }] };
  }
  let checked = 0;
  for (const [entry, meta] of Object.entries(lock.packages)) {
    if (!isRecord(meta)) {
      violations.push({ entry, reason: "entry is not an object" });
      continue;
    }
    if (meta.link === true) {
      violations.push({ entry, reason: `link entry (local path dependency)${typeof meta.resolved === "string" ? ` to ${meta.resolved}` : ""}` });
    } else if (typeof meta.resolved === "string") {
      checked += 1;
      if (typeof meta.integrity !== "string" || meta.integrity === "") {
        violations.push({ entry, reason: "resolved entry has no integrity value" });
      } else if (!SHA512_SRI.test(meta.integrity)) {
        violations.push({ entry, reason: "integrity is not a sha512 SRI value" });
      }
      const reason = resolvedViolation(meta.resolved);
      if (reason !== undefined) {
        violations.push({ entry, reason });
      }
    }
    for (const field of DEPENDENCY_FIELDS) {
      const deps = meta[field];
      if (!isRecord(deps)) {
        continue;
      }
      for (const [name, spec] of Object.entries(deps)) {
        if (typeof spec === "string" && NON_REGISTRY_SPEC.test(spec)) {
          violations.push({ entry, reason: `${field}.${name} is a non-registry dependency: ${spec}` });
        }
      }
    }
  }
  return { checked, violations };
}

// name@version -> integrity for every registry entry of a parsed package-lock.json.
function lockedPackages(lock) {
  const locked = new Map();
  for (const [entry, meta] of Object.entries(isRecord(lock) && isRecord(lock.packages) ? lock.packages : {})) {
    if (entry === "" || !isRecord(meta) || typeof meta.resolved !== "string") {
      continue;
    }
    const name = meta.name ?? entry.slice(entry.lastIndexOf("node_modules/") + "node_modules/".length);
    locked.set(`${name}@${String(meta.version)}`, meta.integrity);
  }
  return locked;
}

const PNPM_SECTIONS = ["lockfileVersion", "settings", "importers", "packages", "snapshots"];
const PNPM_DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];
// The YAML subset `pnpm import` writes: two-space block mappings and lists, plain or single-quoted keys, and one-line
// values. Comments, anchors, tags, double quotes and multi-line scalars do not match.
const PNPM_LINE =
  /^((?: {2})*)(?:- ('[^']*'|[^\s'"#&*!|>%?{}[\]][^\s#]*)|('[^']*'|[^\s'"#&*!|>%?{}[\],<-][^\s'"#{}[\]]*):(?: ('[^']*'|\{(?:[^{}[\]'"#]|'[^']*')*\}|\[[^{}[\]'"#]*\]|[^\s'"#&*!|>%?{}[\]][^#]*))?)$/;

const unquote = (word) => (word.startsWith("'") ? word.slice(1, -1) : word);

// Parses pnpm-lock.yaml into nested Maps (a list is a Map keyed by its items). Every line must be in the subset, so
// that no YAML spelling reaches the Bazel translation unread; the first line outside it is returned as `error`.
function parsePnpm(text) {
  const root = new Map();
  const stack = [root];
  for (const line of text.split(/\r?\n/)) {
    if (line === "") {
      continue;
    }
    const match = /[\t\r\u0085\u2028\u2029]/.test(line) ? null : PNPM_LINE.exec(line);
    const depth = match ? match[1].length / 2 : -1;
    // The stack holds the open maps, so only a key with no value may be followed by a line one level deeper.
    if (!match || depth >= stack.length) {
      return { error: `unsupported pnpm-lock.yaml line: ${line.trim()}` };
    }
    stack.length = depth + 1;
    const node = stack[depth];
    const key = unquote(match[2] ?? match[3]);
    if (node.has(key)) {
      return { error: `${key} is listed twice in pnpm-lock.yaml` };
    }
    if (match[2] === undefined && match[4] === undefined) {
      const opened = new Map();
      node.set(key, opened);
      stack.push(opened);
    } else {
      node.set(key, match[4] ?? true);
    }
  }
  return { root };
}

const asMap = (value) => (value instanceof Map ? value : new Map());
// A snapshot key or reference without its peer suffix: `a@1.0.0(b@2.0.0)` names a@1.0.0.
const withoutPeers = (ref) => ref.split("(", 1)[0];

// The package-lock.json version that `name` resolves to from the package at `path`, by Node's resolution order.
function resolvedVersion(packages, path, name) {
  for (let base = path; ; base = base.slice(0, Math.max(0, base.lastIndexOf("/node_modules/")))) {
    const found = packages[base === "" ? `node_modules/${name}` : `${base}/node_modules/${name}`];
    if (found !== undefined || base === "") {
      return found?.version;
    }
  }
}

// The importer and snapshot sections decide what the translation links into node_modules.
function checkPnpmGraph(lock, importers, snapshots) {
  const violations = [];
  const packages = isRecord(lock) && isRecord(lock.packages) ? lock.packages : {};
  const direct = new Set(PNPM_DEPENDENCY_FIELDS.flatMap((field) => Object.keys(packages[""]?.[field] ?? {})));
  for (const [importer, sections] of importers) {
    if (importer !== ".") {
      violations.push({ entry: importer, reason: "pnpm-lock.yaml may only have the root importer" });
      continue;
    }
    for (const [field, deps] of asMap(sections)) {
      if (!PNPM_DEPENDENCY_FIELDS.includes(field)) {
        violations.push({ entry: field, reason: "unsupported pnpm-lock.yaml importer field" });
        continue;
      }
      for (const [name, dep] of asMap(deps)) {
        const version = asMap(dep).get("version");
        if (!direct.delete(name) || typeof version !== "string" || withoutPeers(unquote(version)) !== resolvedVersion(packages, "", name)) {
          violations.push({ entry: name, reason: "pnpm-lock.yaml importer differs from package-lock.json" });
        }
      }
    }
  }
  for (const name of direct) {
    violations.push({ entry: name, reason: "root dependency missing from the pnpm-lock.yaml importer" });
  }
  const paths = new Map();
  for (const [path, meta] of Object.entries(packages)) {
    if (path !== "" && isRecord(meta)) {
      const name = meta.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
      const id = `${name}@${String(meta.version)}`;
      paths.set(id, [...(paths.get(id) ?? []), path]);
    }
  }
  for (const [key, snapshot] of snapshots) {
    const from = paths.get(withoutPeers(key));
    if (from === undefined) {
      violations.push({ entry: key, reason: "pnpm-lock.yaml snapshot of a package that package-lock.json does not lock" });
      continue;
    }
    for (const field of ["dependencies", "optionalDependencies"]) {
      for (const [name, ref] of asMap(asMap(snapshot).get(field))) {
        const version = typeof ref === "string" ? withoutPeers(unquote(ref)) : undefined;
        if (version === undefined || !from.some((path) => resolvedVersion(packages, path, name) === version)) {
          violations.push({ entry: key, reason: `pnpm-lock.yaml links ${name} to a version package-lock.json does not` });
        }
      }
    }
  }
  return violations;
}

// Returns the violations of a pnpm-lock.yaml text against a parsed package-lock.json.
export function checkPnpmLock(lock, text) {
  const { root, error } = parsePnpm(text);
  if (error !== undefined) {
    return [{ entry: "", reason: error }];
  }
  if (!root.has("packages")) {
    return [{ entry: "", reason: "pnpm-lock.yaml has no packages section" }];
  }
  const violations = [];
  for (const section of root.keys()) {
    if (!PNPM_SECTIONS.includes(section)) {
      violations.push({ entry: section, reason: "unsupported pnpm-lock.yaml section" });
    }
  }
  const locked = lockedPackages(lock);
  const seen = asMap(root.get("packages"));
  for (const [key, meta] of seen) {
    const resolution = /^\{integrity: (sha512-[A-Za-z0-9+/]{86}==)\}$/.exec(String(asMap(meta).get("resolution")));
    if (!resolution) {
      violations.push({ entry: key, reason: "pnpm-lock.yaml entry has no integrity-only resolution" });
    } else if (!locked.has(key)) {
      violations.push({ entry: key, reason: "in pnpm-lock.yaml but not in package-lock.json" });
    } else if (locked.get(key) !== resolution[1]) {
      violations.push({ entry: key, reason: "integrity differs between pnpm-lock.yaml and package-lock.json" });
    }
  }
  for (const name of locked.keys()) {
    if (!seen.has(name)) {
      violations.push({ entry: name, reason: "in package-lock.json but not in pnpm-lock.yaml (run `pnpm import`)" });
    }
  }
  violations.push(...checkPnpmGraph(lock, asMap(root.get("importers")), asMap(root.get("snapshots"))));
  return violations;
}

export function main(lockPath = DEFAULT_LOCKFILE) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(lockPath, "utf8"));
  } catch (error) {
    console.error(`lockfile integrity: cannot read ${lockPath}: ${error instanceof Error ? error.message : "unknown error"}`);
    return 1;
  }
  const { checked, violations } = checkLockfile(lock);
  const pnpmPath = join(dirname(lockPath), "pnpm-lock.yaml");
  if (existsSync(pnpmPath)) {
    violations.push(...checkPnpmLock(lock, readFileSync(pnpmPath, "utf8")));
  }
  if (violations.length === 0) {
    console.log(`lockfile integrity: ${String(checked)} resolved entries checked, no violations`);
    return 0;
  }
  for (const { entry, reason } of violations) {
    console.error(`lockfile integrity: ${entry === "" ? "(root)" : entry}: ${reason}`);
  }
  console.error(`lockfile integrity: ${String(checked)} resolved entries checked, ${String(violations.length)} violations`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv[2]);
}
