// The container limits a policy's budgets ask for (Realm 20, E15, SPE-51414): the pids, memory and cpu budgets as the
// ContainerResources the session create requests and the hardening verifier holds the container to. A budget only tightens the
// profile's limits (src/runtime/hardening.ts), so a value above the profile's is refused here as it is by the policy schema.

import type { BudgetsPolicy } from "../contract/validate.js";
import { makeRealmError } from "../core/errors.js";
import { profileResources, resourcesWithinProfile, type ContainerResources } from "./hardening.js";

const NANOCPUS_PER_CORE = 1_000_000_000;
const BYTES_PER_MIB = 1024 * 1024;

// The resources of the budgets, or undefined when they set none of cpu, memoryMb and pids (the profile's limits then apply
// unchanged). A dimension the budgets leave out keeps the profile's value.
export function containerResourcesOf(budgets: BudgetsPolicy | undefined): ContainerResources | undefined {
  if (budgets === undefined || (budgets.cpu === undefined && budgets.memoryMb === undefined && budgets.pids === undefined)) {
    return undefined;
  }
  const profile = profileResources();
  const resources: ContainerResources = {
    nanoCpus: budgets.cpu === undefined ? profile.nanoCpus : budgets.cpu * NANOCPUS_PER_CORE,
    memoryBytes: budgets.memoryMb === undefined ? profile.memoryBytes : budgets.memoryMb * BYTES_PER_MIB,
    pidsLimit: budgets.pids ?? profile.pidsLimit,
  };
  if (!resourcesWithinProfile(resources)) {
    throw makeRealmError("SCHEMA_INVALID");
  }
  return resources;
}
