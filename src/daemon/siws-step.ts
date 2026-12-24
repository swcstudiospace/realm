// The SIWS members of a capability-attach, lifted from the params when the client sent them. The channel
// (parseControlSelection) has already checked their shapes, so this only lifts the three strings; a member
// that is absent or not a string stays absent, and the gate decides what an incomplete step means.

import type { SiwsAttachStep } from "../capability/gate.js";
import { isRecord } from "./channel.js";

export function siwsStepOf(params: unknown): SiwsAttachStep | undefined {
  if (!isRecord(params)) {
    return undefined;
  }
  const address = params["address"];
  if (typeof address !== "string") {
    return undefined;
  }
  const requestId = params["requestId"];
  const signature = params["signature"];
  return {
    address,
    ...(typeof requestId === "string" ? { requestId } : {}),
    ...(typeof signature === "string" ? { signature } : {}),
  };
}
