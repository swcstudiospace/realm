// Byte-exact tar archives for tests (Realm 20, E14): ustar headers with a valid checksum, pax path records, and the end
// blocks. Each hostile archive a test needs is built from these, so the shape under test is exactly what is asserted.

export function header(name: string, size: number, flag: string, mode: number, linkname = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(`${mode.toString(8).padStart(7, "0")}\0`, 100, "ascii");
  block.write("0000000\0", 108, "ascii");
  block.write("0000000\0", 116, "ascii");
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  block.write("00000000000\0", 136, "ascii");
  block.write("        ", 148, "ascii");
  block.write(flag, 156, "ascii");
  block.write(linkname, 157, 100, "utf8");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of block) {
    sum += byte;
  }
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

export function padded(data: Buffer): Buffer {
  const length = Math.ceil(data.length / 512) * 512;
  const out = Buffer.alloc(length);
  data.copy(out);
  return out;
}

export function file(name: string, content: string, mode = 0o644): Buffer {
  const data = Buffer.from(content, "utf8");
  return Buffer.concat([header(name, data.length, "0", mode), padded(data)]);
}

export function dir(name: string, mode = 0o755): Buffer {
  return header(name.endsWith("/") ? name : `${name}/`, 0, "5", mode);
}

export function symlinkEntry(name: string, target: string): Buffer {
  return header(name, 0, "2", 0o777, target);
}

export function pax(path: string): Buffer {
  const body = ` path=${path}\n`;
  let length = body.length + 1;
  while (`${String(length)}${body}`.length !== length) {
    length = `${String(length)}${body}`.length;
  }
  const data = Buffer.from(`${String(length)}${body}`, "utf8");
  return Buffer.concat([header("pax", data.length, "x", 0o644), padded(data)]);
}

export function tar(...entries: Buffer[]): Buffer {
  return Buffer.concat([...entries, Buffer.alloc(1024)]);
}

