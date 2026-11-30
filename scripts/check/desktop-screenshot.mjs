// Phase 70 desktop screenshot receipt: converts one framebuffer capture to PNG,
// enforces the triple non-blank gate, and writes the dated receipt with a sidecar.
//
//   node scripts/check/desktop-screenshot.mjs --input <frame.png|frame.xwd> --out <receipt.png>
//       --sidecar <receipt.json> [--image-digest <64-hex>]
//
// Live capture pipeline (Xvfb framebuffer, no RDP client, no host socket):
//   Xvfb :99 -screen 0 1280x1024x24 &
//   xwd -root -display :99 -out /tmp/desktop-proof/frame.xwd
//   node scripts/check/desktop-screenshot.mjs --input /tmp/desktop-proof/frame.xwd \
//       --out /tmp/desktop-proof/receipt.png --sidecar /tmp/desktop-proof/receipt.json \
//       --image-digest <desktop image digest>
// The receipt and the sidecar MUST live outside the repository: --out and --sidecar
// under the repository root are refused. Receipt pixels never enter audit lines or logs;
// the sidecar carries only digests, geometry, the verdict and the date.
//
// Receipt gate (fail-closed, all four must hold):
//   1. geometry >= 1024x768,
//   2. non-dominant fraction >= 1% (at most 99% of pixels share one RGB),
//   3. PNG byte size > 20KiB,
//   4. distinct RGB count >= 16.
// A solid-color fixture fails gates 2-4 and is the negative control used by
// test/support/desktop-image.test.mjs. Exit 0 writes the receipt and the sidecar with
// verdict "pass". Exit 1 writes the sidecar with verdict "refused" (no receipt) and names
// the failed sub-gate. Exit 2 is bad arguments or an unreadable input.
//
// Sidecar shape: { imageDigest, pngSha256, geometry, verdict, date }.
// pngSha256 is null on refusal. The date is the UTC calendar day (YYYY-MM-DD).

import { createHash } from "node:crypto";
import { createInflateRawSync, deflateRawSync } from "node:zlib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIN_WIDTH = 1024;
const MIN_HEIGHT = 768;
const MIN_BYTES = 20 * 1024;
const MIN_DISTINCT_RGB = 16;
const MAX_DOMINANT_FRACTION = 0.99;

export const SCREENSHOT_GATE = {
  minWidth: MIN_WIDTH,
  minHeight: MIN_HEIGHT,
  minBytes: MIN_BYTES,
  minDistinctRgb: MIN_DISTINCT_RGB,
  maxDominantFraction: MAX_DOMINANT_FRACTION,
};

// --- PNG codec (pure Node, no dependency) -----------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function readChunks(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error("desktop-screenshot: input is not a PNG");
  }
  const chunks = [];
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (offset + 12 + length > buffer.length) {
      throw new Error("desktop-screenshot: PNG is truncated");
    }
    const want = buffer.readUInt32BE(offset + 8 + length);
    if (crc32(Buffer.concat([Buffer.from(type, "ascii"), data])) !== want) {
      throw new Error("desktop-screenshot: PNG chunk CRC mismatch");
    }
    chunks.push({ type, data: Buffer.from(data) });
    offset += 12 + length;
    if (type === "IEND") {
      break;
    }
  }
  return chunks;
}

// Encodes width*height RGB pixels (Buffer, 3 bytes per pixel, row-major) as a PNG.
export function encodePng(width, height, rgb) {
  if (rgb.length !== width * height * 3) {
    throw new Error("desktop-screenshot: pixel buffer does not match geometry");
  }
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + width * 3)] = 0;
    rgb.copy(raw, y * (1 + width * 3) + 1, y * width * 3, (y + 1) * width * 3);
  }
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateRawSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Decodes a PNG to { width, height, rgb }. Only 8-bit truecolor (color type 2) is accepted.
export function decodePng(buffer) {
  const chunks = readChunks(buffer);
  const ihdr = chunks.find((entry) => entry.type === "IHDR");
  if (ihdr === undefined || ihdr.data.length !== 13) {
    throw new Error("desktop-screenshot: PNG has no IHDR");
  }
  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  if (ihdr.data[8] !== 8 || ihdr.data[9] !== 2) {
    throw new Error("desktop-screenshot: only 8-bit truecolor PNG is accepted");
  }
  const idat = Buffer.concat(chunks.filter((entry) => entry.type === "IDAT").map((entry) => entry.data));
  const raw = Buffer.from(createInflateRawSync(idat));
  const stride = 1 + width * 3;
  if (raw.length !== height * stride) {
    throw new Error("desktop-screenshot: PNG pixel data does not match geometry");
  }
  const rgb = Buffer.alloc(width * height * 3);
  let previous = Buffer.alloc(width * 3);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * stride];
    if (filter > 4) {
      throw new Error("desktop-screenshot: unsupported PNG filter");
    }
    const row = Buffer.from(raw.subarray(y * stride + 1, (y + 1) * stride));
    const out = Buffer.alloc(width * 3);
    for (let x = 0; x < row.length; x += 1) {
      const a = row[x];
      const b = x >= 3 ? out[x - 3] : 0;
      const c = previous[x];
      const d = x >= 3 ? previous[x - 3] : 0;
      let value;
      if (filter === 0) {
        value = a;
      } else if (filter === 1) {
        value = (a + b) & 0xff;
      } else if (filter === 2) {
        value = (a + c) & 0xff;
      } else if (filter === 3) {
        value = (a + ((b + c) >> 1)) & 0xff;
      } else {
        const p = b + c - d;
        const pa = Math.abs(p - b);
        const pb = Math.abs(p - c);
        const pc = Math.abs(p - d);
        value = (a + (pa <= pb && pa <= pc ? b : pb <= pc ? c : d)) & 0xff;
      }
      out[x] = value;
    }
    out.copy(rgb, y * width * 3);
    previous = out;
  }
  return { width, height, rgb };
}

export function decodeXwd(buffer) {
  // XWDFileHeader: 25 CARD32 words. Offsets below are byte offsets of the
  // words this decoder needs; `xwd -root` always writes ZPixmap dumps.
  if (buffer.length < 100) {
    throw new Error("desktop-screenshot: XWD dump is truncated");
  }
  const headerSize = buffer.readUInt32BE(0);
  const pixmapFormat = buffer.readUInt32BE(8);
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const byteOrder = buffer.readUInt32BE(28);
  const bitsPerPixel = buffer.readUInt32BE(44);
  const bytesPerLine = buffer.readUInt32BE(48);
  if (headerSize > buffer.length || width === 0 || height === 0) {
    throw new Error("desktop-screenshot: XWD header is invalid");
  }
  if (pixmapFormat !== 2) {
    throw new Error("desktop-screenshot: only ZPixmap XWD dumps are accepted");
  }
  if (bitsPerPixel !== 24 && bitsPerPixel !== 32) {
    throw new Error("desktop-screenshot: only 24/32-bit XWD dumps are accepted");
  }
  const bigEndian = byteOrder !== 0;
  const step = bitsPerPixel / 8;
  const stride = Math.max(bytesPerLine, width * step);
  const pixels = buffer.subarray(headerSize);
  if (pixels.length < height * stride) {
    throw new Error("desktop-screenshot: XWD pixel data is truncated");
  }
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const base = y * stride + x * step;
      let word;
      if (step === 4) {
        word = bigEndian ? pixels.readUInt32BE(base) : pixels.readUInt32LE(base);
      } else {
        word = (pixels[base] << 16) | (pixels[base + 1] << 8) | pixels[base + 2];
      }
      rgb[(y * width + x) * 3] = (word >> 16) & 0xff;
      rgb[(y * width + x) * 3 + 1] = (word >> 8) & 0xff;
      rgb[(y * width + x) * 3 + 2] = word & 0xff;
    }
  }
  return { width, height, rgb };
}

export function gateStats(width, height, rgb) {
  const counts = new Map();
  for (let index = 0; index < width * height; index += 1) {
    const key = (rgb[index * 3] << 16) | (rgb[index * 3 + 1] << 8) | rgb[index * 3 + 2];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let dominant = 0;
  for (const count of counts.values()) {
    if (count > dominant) {
      dominant = count;
    }
  }
  return { distinct: counts.size, dominantFraction: dominant / (width * height) };
}

// Returns one refusal per failed sub-gate, in gate order. Empty means the frame passes.
export function gateFrame(width, height, byteSize, rgb) {
  const refusals = [];
  if (width < MIN_WIDTH || height < MIN_HEIGHT) {
    refusals.push(`geometry ${width}x${height} is below ${MIN_WIDTH}x${MIN_HEIGHT}`);
  }
  if (byteSize <= MIN_BYTES) {
    refusals.push(`PNG size ${byteSize} is not above ${MIN_BYTES} bytes`);
  }
  const stats = gateStats(width, height, rgb);
  if (stats.dominantFraction > MAX_DOMINANT_FRACTION) {
    refusals.push(
      `dominant color covers ${(stats.dominantFraction * 100).toFixed(2)}% (at most ${(MAX_DOMINANT_FRACTION * 100).toFixed(0)}% allowed)`,
    );
  }
  if (stats.distinct < MIN_DISTINCT_RGB) {
    refusals.push(`distinct RGB count ${stats.distinct} is below ${MIN_DISTINCT_RGB}`);
  }
  return refusals;
}

export function isUnderRepo(path) {
  const absolute = resolve(path);
  return absolute === ROOT || absolute.startsWith(ROOT + sep);
}

export function parseScreenshotArgs(argv) {
  const options = { input: null, out: null, sidecar: null, imageDigest: null, fixtureSolid: null };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (
      (flag === "--input" || flag === "--out" || flag === "--sidecar" || flag === "--image-digest" || flag === "--fixture-solid") &&
      index + 1 < argv.length
    ) {
      index += 1;
      if (flag === "--input") {
        options.input = argv[index];
      } else if (flag === "--out") {
        options.out = argv[index];
      } else if (flag === "--sidecar") {
        options.sidecar = argv[index];
      } else if (flag === "--image-digest") {
        options.imageDigest = argv[index];
      } else {
        options.fixtureSolid = argv[index];
      }
    } else {
      throw new Error(
        "usage: desktop-screenshot.mjs (--input <png|xwd> --out <png> --sidecar <json> [--image-digest <hex>] | --fixture-solid <WxH:R,G,B> --out <png>)",
      );
    }
  }
  if (options.fixtureSolid !== null) {
    if (options.input !== null || options.sidecar !== null || options.imageDigest !== null || options.out === null) {
      throw new Error(
        "usage: desktop-screenshot.mjs (--input <png|xwd> --out <png> --sidecar <json> [--image-digest <hex>] | --fixture-solid <WxH:R,G,B> --out <png>)",
      );
    }
    return options;
  }
  if (options.input === null || options.out === null || options.sidecar === null) {
    throw new Error(
      "usage: desktop-screenshot.mjs (--input <png|xwd> --out <png> --sidecar <json> [--image-digest <hex>] | --fixture-solid <WxH:R,G,B> --out <png>)",
    );
  }
  if (options.imageDigest !== null && !/^[0-9a-f]{64}$/.test(options.imageDigest)) {
    throw new Error("desktop-screenshot: --image-digest must be a 64-character lowercase hex sha256");
  }
  return options;
}

export function writeSidecar(path, sidecar) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(sidecar, null, 2)}\n`);
}

export function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function main(argv) {
  let options;
  try {
    options = parseScreenshotArgs(argv);
  } catch (error) {
    console.error(`desktop-screenshot: ${error instanceof Error ? error.message : "invalid input"}`);
    return 2;
  }
  if (options.fixtureSolid !== null) {
    const match = /^(\d+)x(\d+):(\d+),(\d+),(\d+)$/.exec(options.fixtureSolid);
    if (match === null || match.slice(1).some((part) => !/^\d+$/.test(part))) {
      console.error("desktop-screenshot: --fixture-solid must be WxH:R,G,B with decimal bytes");
      return 2;
    }
    const [width, height, red, green, blue] = match.slice(1).map(Number);
    if (width <= 0 || height <= 0 || [red, green, blue].some((part) => part > 255)) {
      console.error("desktop-screenshot: --fixture-solid geometry and bytes must be in range");
      return 2;
    }
    if (isUnderRepo(options.out)) {
      console.error("desktop-screenshot: fixture output must live outside the repository");
      return 2;
    }
    const rgb = Buffer.alloc(width * height * 3);
    for (let index = 0; index < width * height; index += 1) {
      rgb[index * 3] = red;
      rgb[index * 3 + 1] = green;
      rgb[index * 3 + 2] = blue;
    }
    mkdirSync(dirname(resolve(options.out)), { recursive: true });
    writeFileSync(resolve(options.out), encodePng(width, height, rgb));
    console.log(`desktop-screenshot: solid fixture ${width}x${height} written (negative control: the gate must refuse it)`);
    return 0;
  }
  if (isUnderRepo(options.out) || isUnderRepo(options.sidecar)) {
    console.error("desktop-screenshot: receipt and sidecar must live outside the repository");
    return 2;
  }
  let input;
  try {
    input = readFileSync(options.input);
  } catch {
    console.error("desktop-screenshot: input cannot be read");
    return 2;
  }
  let frame;
  try {
    frame = options.input.toLowerCase().endsWith(".xwd") ? decodeXwd(input) : decodePng(input);
  } catch (error) {
    console.error(`desktop-screenshot: ${error instanceof Error ? error.message : "input cannot be decoded"}`);
    return 2;
  }
  const png = encodePng(frame.width, frame.height, frame.rgb);
  const refusals = gateFrame(frame.width, frame.height, png.length, frame.rgb);
  const geometry = `${frame.width}x${frame.height}`;
  if (refusals.length > 0) {
    writeSidecar(resolve(options.sidecar), {
      imageDigest: options.imageDigest,
      pngSha256: null,
      geometry,
      verdict: "refused",
      date: utcDay(),
    });
    for (const refusal of refusals) {
      console.error(`desktop-screenshot: refused: ${refusal}`);
    }
    return 1;
  }
  mkdirSync(dirname(resolve(options.out)), { recursive: true });
  writeFileSync(resolve(options.out), png);
  writeSidecar(resolve(options.sidecar), {
    imageDigest: options.imageDigest,
    pngSha256: createHash("sha256").update(png).digest("hex"),
    geometry,
    verdict: "pass",
    date: utcDay(),
  });
  console.log(`desktop-screenshot: receipt ${geometry} written`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
