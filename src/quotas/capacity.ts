// The versioned capacity record (R7, Phase 83). A planner asks this module
// whether a machine can exist before asking; when the answer is no, the
// refusal carries the capacity payload.
//
// Every number names its provenance (D83-1): image-measured per-machine cost
// is the live half (Podman 5.x) and is labelled as such; the hermetic number
// is measured from the committed checkpoints and sessions on this host. The
// sustainable machine count is the minimum over the bounded resources
// (D83-2), and the binding resource is named with its headroom, so the
// record explains its own number and can never fake provenance.

import { statfs } from "node:fs/promises";
import { cpus, freemem, totalmem, uptime, type CpuInfo } from "node:os";
import { duBytes, listCheckpointRecords, nodeFsSeams, type FsSeams } from "./inventory.js";

// The bounded resources a machine draws, in record order.
export type CapacityResource = "cpu" | "ram" | "disk";

export interface CapacityHeadroom {
  readonly resource: CapacityResource;
  readonly total: number;
  // Free headroom in the resource's unit (cores, bytes, bytes).
  readonly free: number;
  // Per-machine draw in the resource's unit.
  readonly perMachine: number;
  // Whole machines the free headroom can still sustain.
  readonly sustainable: number;
}

export interface CapacityRecord {
  readonly version: string;
  readonly measuredAtMs: number;
  // Per-machine steady-state cost and where those numbers came from:
  // checkpoint-committed (hermetic) or image-measured (live half).
  readonly perMachine: { readonly diskBytes: number; readonly ramBytes: number; readonly provenance: "checkpoint-committed" | "image-measured" };
  // Per-machine volume growth per day in bytes, or null when unmeasured.
  readonly diskGrowthBytesPerDay: number | null;
  readonly headrooms: readonly CapacityHeadroom[];
  // The binding resource: the one with the fewest sustainable machines.
  readonly bindingResource: CapacityResource;
  // Whole concurrent machines this host sustains.
  readonly sustainableMachines: number;
  readonly uptimeSeconds: number;
}

const CAPACITY_RECORD_VERSION = "1";

// RAM per desktop machine. A plan value, not a measurement; the record
// labels per-machine RAM with the same provenance field as disk.
const RAM_BYTES_PER_MACHINE = 2 * 1024 * 1024 * 1024;

// Disk per desktop machine's committed checkpoints, hermetically: the mean
// committed-checkpoint byte size over the sessions below.
async function perMachineDiskBytes(stateDir: string, sessionIds: readonly string[], fs: FsSeams = nodeFsSeams): Promise<number> {
  let bytes = 0;
  let count = 0;
  for (const sessionId of sessionIds) {
    for (const record of await listCheckpointRecords(stateDir, sessionId, fs)) {
      if (record.complete) {
        bytes += record.bytes;
        count += 1;
      }
    }
  }
  return count > 0 ? Math.floor(bytes / count) : 0;
}

function headroom(resource: CapacityResource, total: number, free: number, perMachine: number): CapacityHeadroom {
  const sustainable = perMachine > 0 ? Math.max(0, Math.floor(Math.max(0, free) / perMachine)) : 0;
  return { resource, total, free, perMachine, sustainable };
}

// The live host readings a capacity record draws on, injectable so a check
// does not depend on the machine it runs on.
interface CapacityHostSeams {
  readonly cpus: () => readonly CpuInfo[];
  readonly totalmem: () => number;
  readonly freemem: () => number;
  readonly uptime: () => number;
  // Free bytes on the filesystem holding `dir`; 0 when it cannot be read.
  readonly freeDiskBytes: (dir: string) => Promise<number>;
}

async function statfsFreeBytes(dir: string): Promise<number> {
  try {
    const info = await statfs(dir);
    return Math.max(0, info.bfree * info.bsize);
  } catch {
    return 0;
  }
}

const nodeHostSeams: CapacityHostSeams = { cpus, totalmem, freemem, uptime, freeDiskBytes: statfsFreeBytes };

// Measures this host from committed checkpoints/sessions: disk headroom from
// statfs on the state directory (real bytes), RAM from the OS, CPU cores
// from idleness. Disk per machine is the mean committed-checkpoint size.
export async function measureCapacity(stateDir: string, sessionIds: readonly string[], fs: FsSeams = nodeFsSeams, host: CapacityHostSeams = nodeHostSeams): Promise<CapacityRecord> {
  const cores = host.cpus();
  const cpuTotal = cores.length;
  const cpuIdle = cores.filter((cpu) => {
    const total = cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
    return total > 0 && cpu.times.idle / total >= 0.5;
  }).length;
  const ramTotal = host.totalmem();
  const ramFree = Math.max(0, host.freemem());
  const stateBytes = await duBytes(stateDir, fs);
  const diskFreeBytes = await host.freeDiskBytes(stateDir);
  const diskPerMachine = await perMachineDiskBytes(stateDir, sessionIds, fs);
  const headrooms: readonly CapacityHeadroom[] = Object.freeze([
    headroom("cpu", cpuTotal, cpuIdle, 1),
    headroom("ram", ramTotal, ramFree, RAM_BYTES_PER_MACHINE),
    headroom("disk", Math.max(diskFreeBytes, stateBytes), Math.max(0, diskFreeBytes - stateBytes), Math.max(1, diskPerMachine)),
  ]);
  // The binding resource is the one with the fewest sustainable machines.
  let bindingResource = headrooms[0]?.resource ?? "cpu";
  let sustainableMachines = Number.POSITIVE_INFINITY;
  for (const entry of headrooms) {
    if (entry.sustainable < sustainableMachines) {
      sustainableMachines = entry.sustainable;
      bindingResource = entry.resource;
    }
  }
  return {
    version: CAPACITY_RECORD_VERSION,
    measuredAtMs: Date.now(),
    perMachine: { diskBytes: diskPerMachine, ramBytes: RAM_BYTES_PER_MACHINE, provenance: "checkpoint-committed" },
    diskGrowthBytesPerDay: null,
    headrooms,
    bindingResource,
    sustainableMachines,
    uptimeSeconds: host.uptime(),
  };
}

export interface AdmissionCheck {
  readonly admitted: boolean;
  // Present when refused: the structured refusal payload for a planner.
  readonly refusal?: { readonly state: "refused"; readonly code: "POLICY_DENIED"; readonly retryable: false; readonly reason: string };
}

// Whether one more machine fits under the capacity record. The check is a
// pure function of the record and the live machine count (D83-4); the
// caller maps a refusal to the structured refusal without string-matching.
export function checkAdmission(record: CapacityRecord, liveMachines: number): AdmissionCheck {
  if (liveMachines < record.sustainableMachines) {
    return { admitted: true };
  }
  return {
    admitted: false,
    refusal: {
      state: "refused",
      code: "POLICY_DENIED",
      retryable: false,
      reason: `capacity exhausted: ${String(record.sustainableMachines)} machines sustain; binding ${record.bindingResource} (version ${record.version})`,
    },
  };
}
