// The host-side scanner of quarantined artefacts (CF-REALM-12): secret shapes and executable formats. It reads the
// quarantined copy only.

import { SECRET_VALUE_PATTERNS } from "../audit/redact.js";

const EXECUTABLE_MAGIC: readonly { readonly kind: string; readonly magic: readonly number[] }[] = [
  { kind: "ELF", magic: [0x7f, 0x45, 0x4c, 0x46] },
  { kind: "PE", magic: [0x4d, 0x5a] },
  { kind: "Mach-O", magic: [0xfe, 0xed, 0xfa, 0xce] },
  { kind: "Mach-O", magic: [0xfe, 0xed, 0xfa, 0xcf] },
  { kind: "Mach-O", magic: [0xcf, 0xfa, 0xed, 0xfe] },
  { kind: "Mach-O", magic: [0xca, 0xfe, 0xba, 0xbe] },
];

// Findings name what was found, never the matched text.
export function scanArtefact(content: Buffer): readonly string[] {
  const findings: string[] = [];
  for (const { kind, magic } of EXECUTABLE_MAGIC) {
    if (magic.every((byte, index) => content[index] === byte)) {
      findings.push(`forbidden type: ${kind} executable`);
    }
  }
  // latin1 keeps every byte, so a secret inside a binary file still matches. search ignores a pattern's lastIndex.
  const text = content.toString("latin1");
  for (const [index, pattern] of SECRET_VALUE_PATTERNS.entries()) {
    if (text.search(pattern) >= 0) {
      findings.push(`secret pattern ${String(index + 1)}`);
    }
  }
  return findings;
}
