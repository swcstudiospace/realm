// The environment-parity drift report (Realm 20 E11, SPE-52110). A running sandbox is declared by a baseline: the digest-pinned image
// the daemon was configured with, the toolchain versions the image build declares (sandbox/expected-digests.json), the digest of the
// effective policy the session was created under, and the hardening profile the verifier holds every container to. The sentinel
// observes the running environment and this module judges it, purely: it reads no clock, no file and no environment, so the same
// baseline, observation and time always give the same report, byte for byte.
//
// The baseline is the one declared inside this repository. The external environment-parity programme inventory is not available to
// this build, so nothing outside the repository is compared. A dimension whose subject is gone, or whose baseline cannot be read, is
// reported drifted with the actual value "unavailable", never assumed to be fine (fail-closed). A dimension the sentinel could not
// read this time (the engine did not answer, the probe in the sandbox failed) is reported with the status "unavailable": it is not a
// finding about the environment, so it neither sets `drifted` nor is read as a pass; every reader treats it as "not shown to match".
//
// Every expected and actual value is a closed form (a digest, a version label, a hardening property name) and is passed through the
// audit redactor and a length bound before it reaches the report, so a report can be logged, persisted and shown as it stands.

import { redactString } from "../audit/redact.js";
import { domainDigest } from "./digest.js";

const DRIFT_REPORT_SCHEMA = 1;

// The dimensions, in the one stable report order.
const DRIFT_DIMENSION_IDS = ["image", "toolchains", "policy", "hardening"] as const;
export type DriftDimensionId = (typeof DRIFT_DIMENSION_IDS)[number];
export type DriftStatus = "ok" | "drifted" | "unavailable";

// The value an observation that could not be made reports in place of the actual value.
export const DRIFT_UNAVAILABLE = "unavailable";
// The hardening value of a container that conforms to the profile.
const DRIFT_CONFORMING = "conforming";
// The longest expected or actual value a report carries.
const MAX_VALUE_LENGTH = 512;

export interface DriftDimension {
  readonly id: DriftDimensionId;
  readonly status: DriftStatus;
  readonly expected: string;
  readonly actual: string;
}

export interface DriftReport {
  readonly schema: typeof DRIFT_REPORT_SCHEMA;
  readonly sessionId: string;
  // The ISO 8601 UTC time of the observation.
  readonly at: string;
  // The cadence the sentinel ran at when it wrote the report, so a reader can tell a report that is stale.
  readonly intervalMs: number;
  readonly drifted: boolean;
  readonly dimensions: readonly DriftDimension[];
  // The sha256 of every member above, in canonical form: a self-consistency check, not proof of origin.
  readonly digest: string;
}

// What the running environment must be.
export interface DriftBaseline {
  // The sha256 digest of the configured image reference (the part after the "@").
  readonly imageDigest: string;
  // The declared toolchain versions by name, or undefined when the declaration could not be read.
  readonly toolchains: Readonly<Record<string, string>> | undefined;
  // The digest of the effective policy at session create.
  readonly policyDigest: string;
}

// What a probe of the toolchains inside the running sandbox returned: the version each declared toolchain reported ("missing" when it
// did not run), or that the probe could not be made at all (the sandbox did not answer, the output was not the closed form).
export type ToolchainProbeResult =
  | { readonly status: "probed"; readonly versions: Readonly<Record<string, string>> }
  | { readonly status: "unavailable" };

// What the sentinel read of the running environment. A member is undefined when it could not be read: the container is gone, the
// policy file is unreadable, the label is absent.
interface DriftObservation {
  readonly imageDigest: string | undefined;
  // The value of the io.realm.toolchains label of the running container.
  readonly toolchainsLabel: string | undefined;
  // The toolchains the sandbox itself reported when asked. When present it is what the dimension compares; the label is then not
  // consulted (a label is a claim the image makes, the probe is what runs). Absent, the label is compared.
  readonly toolchainsProbed?: ToolchainProbeResult;
  // True when the container could not be read this time (a transient engine failure or timeout), as opposed to being gone: the
  // image, toolchains and hardening dimensions are then "unavailable", not drifted.
  readonly unobserved?: boolean;
  // The digest of the policy file as it loads now.
  readonly policyDigest: string | undefined;
  // The hardening properties the verifier refuses the running container for, in verifier order.
  readonly hardeningFailures: readonly string[] | undefined;
}

// A report older than this many of its own sentinel intervals was written by a sentinel that has since stopped.
const STALE_AFTER_INTERVALS = 3;

// True when the sentinel that wrote the report has not written one for STALE_AFTER_INTERVALS of its intervals. An unparsable time reads
// as stale.
export function isDriftReportStale(report: DriftReport, nowMs: number): boolean {
  const at = Date.parse(report.at);
  return Number.isNaN(at) || nowMs - at > STALE_AFTER_INTERVALS * report.intervalMs;
}

// The additive summary a status reply carries.
export interface DriftSummary {
  readonly drifted: boolean;
  // The dimensions that drifted (not those that could not be read).
  readonly dimensions: readonly DriftDimensionId[];
  // The dimensions the sentinel could not read this time. Present only when there is one.
  readonly unavailable?: readonly DriftDimensionId[];
  readonly at: string;
  readonly digest: string;
}

function shown(value: string): string {
  return redactString(value).slice(0, MAX_VALUE_LENGTH);
}

// The io.realm.toolchains label as a name to version map, or undefined when it is not "<name>=<version>" pairs with distinct names.
function parseToolchainsLabel(label: string): Readonly<Record<string, string>> | undefined {
  if (label === "") {
    return undefined;
  }
  const parsed: Record<string, string> = {};
  for (const pair of label.split(",")) {
    const at = pair.indexOf("=");
    const name = at < 0 ? "" : pair.slice(0, at);
    const version = at < 0 ? "" : pair.slice(at + 1);
    if (name === "" || version === "" || Object.hasOwn(parsed, name)) {
      return undefined;
    }
    parsed[name] = version;
  }
  return parsed;
}

// The sorted "<name>=<version>" form two toolchain maps are compared in.
function toolchainsText(toolchains: Readonly<Record<string, string>>): string {
  return Object.keys(toolchains)
    .sort()
    .map((name) => `${name}=${String(toolchains[name])}`)
    .join(",");
}

function dimension(id: DriftDimensionId, expected: string, actual: string, ok: boolean): DriftDimension {
  return { id, status: ok ? "ok" : "drifted", expected: shown(expected), actual: shown(actual) };
}

// A dimension that could not be read this time: neither ok nor drifted.
function unavailableDimension(id: DriftDimensionId, expected: string): DriftDimension {
  return { id, status: "unavailable", expected: shown(expected), actual: DRIFT_UNAVAILABLE };
}

function toolchainDimension(baseline: DriftBaseline, observation: DriftObservation): DriftDimension {
  if (baseline.toolchains === undefined) {
    return dimension("toolchains", DRIFT_UNAVAILABLE, observation.toolchainsLabel ?? DRIFT_UNAVAILABLE, false);
  }
  const expected = toolchainsText(baseline.toolchains);
  if (observation.unobserved === true) {
    return unavailableDimension("toolchains", expected);
  }
  const probed = observation.toolchainsProbed;
  if (probed !== undefined) {
    if (probed.status === "unavailable") {
      return unavailableDimension("toolchains", expected);
    }
    const actual = toolchainsText(probed.versions);
    return dimension("toolchains", expected, actual, actual === expected);
  }
  if (observation.toolchainsLabel === undefined) {
    return dimension("toolchains", expected, DRIFT_UNAVAILABLE, false);
  }
  const parsed = parseToolchainsLabel(observation.toolchainsLabel);
  if (parsed === undefined) {
    return dimension("toolchains", expected, "unparsable", false);
  }
  const actual = toolchainsText(parsed);
  return dimension("toolchains", expected, actual, actual === expected);
}

function hardeningDimension(observation: DriftObservation): DriftDimension {
  if (observation.unobserved === true) {
    return unavailableDimension("hardening", DRIFT_CONFORMING);
  }
  const failures = observation.hardeningFailures;
  if (failures === undefined) {
    return dimension("hardening", DRIFT_CONFORMING, DRIFT_UNAVAILABLE, false);
  }
  return dimension("hardening", DRIFT_CONFORMING, failures.length === 0 ? DRIFT_CONFORMING : `failed: ${failures.join(",")}`, failures.length === 0);
}

function digestOfReport(body: Omit<DriftReport, "digest">): string {
  return domainDigest("realm.drift.v1", body);
}

// Judges one observation against the baseline. Dimensions are always the four of DRIFT_DIMENSION_IDS, in that order.
export function evaluateDrift(
  sessionId: string,
  at: string,
  intervalMs: number,
  baseline: DriftBaseline,
  observation: DriftObservation,
): DriftReport {
  const dimensions: readonly DriftDimension[] = [
    observation.unobserved === true
      ? unavailableDimension("image", baseline.imageDigest)
      : dimension(
          "image",
          baseline.imageDigest,
          observation.imageDigest ?? DRIFT_UNAVAILABLE,
          observation.imageDigest !== undefined && observation.imageDigest === baseline.imageDigest,
        ),
    toolchainDimension(baseline, observation),
    dimension(
      "policy",
      baseline.policyDigest,
      observation.policyDigest ?? DRIFT_UNAVAILABLE,
      observation.policyDigest !== undefined && observation.policyDigest === baseline.policyDigest,
    ),
    hardeningDimension(observation),
  ];
  const body = {
    schema: DRIFT_REPORT_SCHEMA,
    sessionId,
    at,
    intervalMs,
    drifted: dimensions.some((entry) => entry.status === "drifted"),
    dimensions,
  } as const;
  return { ...body, digest: digestOfReport(body) };
}

export function driftSummaryOf(report: DriftReport): DriftSummary {
  const unavailable = report.dimensions.filter((entry) => entry.status === "unavailable").map((entry) => entry.id);
  return {
    drifted: report.drifted,
    dimensions: report.dimensions.filter((entry) => entry.status === "drifted").map((entry) => entry.id),
    ...(unavailable.length === 0 ? {} : { unavailable }),
    at: report.at,
    digest: report.digest,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDimension(value: unknown, id: DriftDimensionId): value is DriftDimension {
  return (
    isRecord(value) &&
    Object.keys(value).length === 4 &&
    value["id"] === id &&
    (value["status"] === "ok" || value["status"] === "drifted" || value["status"] === "unavailable") &&
    typeof value["expected"] === "string" &&
    typeof value["actual"] === "string"
  );
}

// A report read back from disk or a reply: the exact shape, four dimensions in order, a drifted flag that agrees with them and a
// digest that recomputes. Anything else is not a report.
export function isDriftReport(value: unknown): value is DriftReport {
  if (!isRecord(value) || Object.keys(value).length !== 7) {
    return false;
  }
  const dimensions = value["dimensions"];
  if (
    value["schema"] !== DRIFT_REPORT_SCHEMA ||
    typeof value["sessionId"] !== "string" ||
    typeof value["at"] !== "string" ||
    Number.isNaN(Date.parse(value["at"])) ||
    typeof value["intervalMs"] !== "number" ||
    !Number.isFinite(value["intervalMs"]) ||
    typeof value["drifted"] !== "boolean" ||
    typeof value["digest"] !== "string" ||
    !Array.isArray(dimensions) ||
    dimensions.length !== DRIFT_DIMENSION_IDS.length
  ) {
    return false;
  }
  const entries: readonly unknown[] = dimensions;
  if (!DRIFT_DIMENSION_IDS.every((id, index) => isDimension(entries[index], id))) {
    return false;
  }
  const typed = entries as readonly DriftDimension[];
  if (value["drifted"] !== typed.some((entry) => entry.status === "drifted")) {
    return false;
  }
  const { digest, ...body } = value as unknown as DriftReport;
  return digest === digestOfReport(body);
}
