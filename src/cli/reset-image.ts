// The image a recreated sandbox actually runs (Realm 20, E18, FF-S-9). The reset's pinned-image check compares what the start
// port reports with the inventory's image; a port that echoes the configured reference proves nothing, because the inventory's
// image came from the same configuration. This reads the recreated container's own `ImageDigest` from the engine (the field the
// hardening verifier and the drift sentinel read) and rebuilds the digest-pinned reference from the configured name and that
// digest, so a sandbox created from any other image is refused by the check instead of passing it.

import { makeRealmError } from "../core/errors.js";
import { withTimeout } from "../core/timeout.js";
import { realmSandboxName } from "../runtime/openshell.js";

// The bound of the one engine inspect, in milliseconds: the same as the checkpoint stopped-sandbox proof's.
const INSPECT_TIMEOUT_MS = 10_000;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

// The digest-pinned reference of the image the session's sandbox container was created from: the configured image's name at the
// digest the engine reports. A container the engine does not hold is REALM_NOT_ACTIVE; a report without a well-formed digest, or
// a configured image that is not digest-pinned, is SCHEMA_INVALID; an engine call that fails or overruns rejects.
export async function recreatedImageReference(args: {
  readonly image: string;
  readonly sessionId: string;
  readonly inspectContainer: (containerName: string) => Promise<unknown>;
}): Promise<string> {
  const at = args.image.lastIndexOf("@");
  if (at < 1) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  const inspect = await withTimeout(
    Promise.resolve().then(() => args.inspectContainer(realmSandboxName(args.sessionId))),
    INSPECT_TIMEOUT_MS,
    "TOOL_TIMEOUT",
  );
  if (inspect === null) {
    throw makeRealmError("REALM_NOT_ACTIVE");
  }
  const digest: unknown =
    typeof inspect === "object" && !Array.isArray(inspect) ? (inspect as Record<string, unknown>)["ImageDigest"] : undefined;
  if (typeof digest !== "string" || !IMAGE_DIGEST.test(digest)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return `${args.image.slice(0, at)}@${digest}`;
}
