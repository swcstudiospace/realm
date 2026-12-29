import { OPENSHELL_OUTPUT_LIMIT_BYTES } from "./openshell.js";

// One captured output stream (D-94). It keeps at most OPENSHELL_OUTPUT_LIMIT_BYTES bytes and drops the
// rest, so memory stays bounded. It keeps reading after the bound, so a chatty child never blocks on a
// full pipe.
export class BoundedOutput {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  private cut = false;

  add(chunk: Buffer): void {
    const room = OPENSHELL_OUTPUT_LIMIT_BYTES - this.size;
    if (chunk.length <= room) {
      this.chunks.push(chunk);
      this.size += chunk.length;
      return;
    }
    this.chunks.push(chunk.subarray(0, room));
    this.size = OPENSHELL_OUTPUT_LIMIT_BYTES;
    this.cut = true;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }

  truncated(): boolean {
    return this.cut;
  }
}
