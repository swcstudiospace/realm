// The conformance check (R8, Phase 84): proves that adopting a verification
// kit is a checkable state, not a claim in a README.
//
// Usage: node conformance.mjs [--repo <dir>] [--record <path>] [--self]
//   --repo    the adopting repo to check (default: current directory)
//   --record  the adoption record (default: <repo>/kit-adoption.json, or
//             <repo>/docs/integration/kit-adoption.json when that exists)
//   --self    check that THIS kit's floors copy equals the floors file
//             this repo's coverage gate enforces (the dogfood rule)
//
// Exits 0 when adoption is real; prints one line per finding and exits 1
// when it is not. The checks, in order:
//   1. floors present AND enforced (reportOnly false, numeric floors)
//   2. a mutation lane exists (a workflow mentioning mutation)
//   3. receipts are being produced (schema-matching receipt files)
//   4. the adoption record's kitVersion matches this kit's version
//   --self: the kit floors copy equals the repo's live floors file
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const kitDir = dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { repo: process.cwd(), record: undefined, self: false };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--self") args.self = true;
    else if (arg === "--repo") args.repo = argv[++i];
    else if (arg === "--record") args.record = argv[++i];
    else throw new Error(`unknown argument ${arg}`);
  }
  return args;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function isNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

// Collects every *.json under docs/verification-evidence (or a given dir).
function receiptFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let stat;
    try { stat = statSync(path); } catch { continue; }
    if (stat.isFile() && name.endsWith(".json")) out.push(path);
    if (stat.isDirectory()) out.push(...receiptFiles(path));
  }
  return out;
}

// A receipt matches receipts.schema.json: version, kind, provenance.
function schemaReceipt(path) {
  let receipt;
  try { receipt = readJson(path); } catch { return false; }
  return (
    typeof receipt === "object" && receipt !== null &&
    typeof receipt.version === "string" &&
    ["hermetic", "live", "drill"].includes(receipt.kind) &&
    typeof receipt.verdict === "string" && receipt.verdict.length > 0 &&
    typeof receipt.environment === "object" && receipt.environment !== null &&
    typeof receipt.timings === "object" && receipt.timings !== null &&
    typeof receipt.timings.startedAt === "string" && typeof receipt.timings.endedAt === "string" &&
    typeof receipt.provenance === "object" && receipt.provenance !== null && typeof receipt.provenance.runId === "string"
  );
}
function floorsDirectoryNumbers(floors) {
  if (typeof floors !== "object" || floors === null || Array.isArray(floors)) return false;
  if (floors.reportOnly !== false) return false;
  // This repo nests the directories under a "floors" object; adopting repos
  // may list them at the top level. Either way every directory must carry
  // numeric line/branch/function floors.
  const directories = "floors" in floors ? floors.floors : floors;
  if (typeof directories !== "object" || directories === null || Array.isArray(directories)) return false;
  let found = false;
  for (const value of Object.values(directories)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    if (!("lines" in value) || !("branches" in value) || !("functions" in value)) return false;
    if (!isNumber(value.lines) || !isNumber(value.branches) || !isNumber(value.functions)) return false;
    found = true;
  }
  return found;
}
function hasMutationLane(repo) {
  const dir = join(repo, ".github", "workflows");
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((name) => {
    if (!name.endsWith(".yml") && !name.endsWith(".yaml")) return false;
    const text = readFileSync(join(dir, name), "utf8");
    return text.toLowerCase().includes("mutation");
  });
}

function findFloors(repo) {
  for (const candidate of [join(repo, "scripts", "check", "coverage-floors.json"), join(repo, "floors.json")]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function findReceiptsDir(repo) {
  for (const candidate of [join(repo, "docs", "verification-evidence"), join(repo, "receipts")]) {
    if (existsSync(candidate) && receiptFiles(candidate).length > 0) return candidate;
  }
  // No directory with files: still name the default for the finding.
  return join(repo, "docs", "verification-evidence");
}

function main() {
  const args = parseArgs(process.argv);
  const repo = resolve(args.repo);
  const findings = [];

  // Check 1: floors present and enforced.
  const floorsPath = findFloors(repo);
  if (floorsPath === undefined) {
    findings.push("floors: no floors file found (scripts/check/coverage-floors.json or floors.json)");
  } else {
    let floors;
    try { floors = readJson(floorsPath); } catch { floors = undefined; }
    if (floors === undefined) {
      findings.push(`floors: ${floorsPath} is not valid JSON`);
    } else if (!floorsDirectoryNumbers(floors)) {
      findings.push("floors: present but not enforced (reportOnly must be false; every directory needs numeric line/branch/function floors)");
    }
  }

  // Check 2: the mutation lane exists.
  if (!hasMutationLane(repo)) {
    findings.push("mutation: no workflow mentioning mutation found in .github/workflows");
  }

  // Check 3: receipts are being produced and match the schema.
  const receiptsDir = findReceiptsDir(repo);
  const files = receiptFiles(receiptsDir);
  if (files.length === 0) {
    findings.push("receipts: no receipt files found");
  } else if (!files.some((path) => schemaReceipt(path))) {
    findings.push("receipts: files exist but none match receipts.schema.json");
  }

  // Check 4: the adoption record's kitVersion matches this kit's.
  const kitVersion = (readFileSync(join(kitDir, "README.md"), "utf8").match(/`KIT_VERSION: ([^`]+)`/) ?? [])[1];
  const recordPath = args.record ?? (existsSync(join(repo, "docs", "integration", "kit-adoption.json")) ? join(repo, "docs", "integration", "kit-adoption.json") : join(repo, "kit-adoption.json"));
  if (!existsSync(recordPath)) {
    findings.push(`record: adoption record not found at ${recordPath}`);
  } else {
    let record;
    try { record = readJson(recordPath); } catch { record = undefined; }
    if (record === undefined) {
      findings.push(`record: ${recordPath} is not valid JSON`);
    } else if (kitVersion === undefined || record.kitVersion !== kitVersion) {
      findings.push(`record: kitVersion ${record.kitVersion ?? "(missing)"} does not match kit ${kitVersion ?? "(unread)"}; re-adopt (re-copy the kit and re-record)`);
    }
  }

  // The dogfood rule (--self): the kit floors copy equals the live floors file.
  if (args.self) {
    const copy = readJson(join(kitDir, "floors.json"));
    const livePath = join(repo, "scripts", "check", "coverage-floors.json");
    let live;
    try { live = readJson(livePath); } catch { live = undefined; }
    if (live === undefined) {
      findings.push(`dogfood: live floors file not found at ${livePath}`);
    } else if (JSON.stringify(copy) !== JSON.stringify(live)) {
      findings.push("dogfood: the kit's floors copy does not equal the repo's live floors file; the kit has rotted");
    }
  }

  for (const finding of findings) console.error(finding);
  if (findings.length > 0) process.exit(1);
  console.log("conformance ok");
}

main();
