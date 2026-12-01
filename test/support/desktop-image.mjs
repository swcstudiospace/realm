// Shared helpers for the Phase 70 desktop-image hermetic tests. Deterministic
// synthetic framebuffers only: no X server, no container, no network.
import { encodePng, gateStats } from "../../scripts/check/desktop-screenshot.mjs";

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// A desktop-like frame: vertical gradient wallpaper, one window rectangle with
// a title bar, a taskbar band, and seeded icon blocks. Deterministic for the
// given geometry and seed. At 1280x1024 it carries hundreds of distinct RGB
// values with no dominant color, so the receipt gate passes.
export function buildRenderPattern(width, height, seed = 70) {
  const rgb = Buffer.alloc(width * height * 3);
  const random = mulberry32(seed);
  for (let y = 0; y < height; y += 1) {
    const shade = Math.floor((y / height) * 200) + 20;
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 3;
      rgb[index] = Math.floor(shade * 0.25);
      rgb[index + 1] = Math.floor(shade * 0.45);
      rgb[index + 2] = shade;
    }
  }
  const rect = (x0, y0, x1, y1, red, green, blue) => {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const index = (y * width + x) * 3;
        rgb[index] = red;
        rgb[index + 1] = green;
        rgb[index + 2] = blue;
      }
    }
  };
  const windowX0 = Math.floor(width * 0.15);
  const windowY0 = Math.floor(height * 0.12);
  const windowX1 = Math.floor(width * 0.85);
  const windowY1 = Math.floor(height * 0.88);
  rect(windowX0, windowY0, windowX1, windowY1, 235, 235, 230);
  rect(windowX0, windowY0, windowX1, windowY0 + 28, 36, 80, 160);
  for (let i = 0; i < 48; i += 1) {
    const iconW = 24 + Math.floor(random() * 40);
    const iconH = 24 + Math.floor(random() * 40);
    const x0 = windowX0 + 16 + Math.floor(random() * Math.max(1, windowX1 - windowX0 - 32 - iconW));
    const y0 = windowY0 + 48 + Math.floor(random() * Math.max(1, windowY1 - windowY0 - 68 - iconH));
    rect(
      x0,
      y0,
      Math.min(windowX1 - 8, x0 + iconW),
      Math.min(windowY1 - 8, y0 + iconH),
      Math.floor(random() * 256),
      Math.floor(random() * 256),
      Math.floor(random() * 256),
    );
  }
  rect(0, height - 44, width, height, 28, 30, 36);
  for (let i = 0; i < 12; i += 1) {
    rect(8 + i * 56, height - 38, 8 + i * 56 + 44, height - 6, 60 + i * 12, 110 + i * 8, 170);
  }
  // Deterministic high-frequency texture: flat rects alone deflate below the
  // 20KiB receipt gate, so dither pixels as a function of (x, y). Purely
  // positional (no RNG state consumed), fast to encode, and it keeps the
  // dominant fraction low and the distinct RGB count high.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 3;
      if ((x + y) % 7 === 0) {
        rgb[index] = (rgb[index] + 41) & 0xff;
        rgb[index + 1] = (rgb[index + 1] + 17) & 0xff;
        rgb[index + 2] = (rgb[index + 2] + 29) & 0xff;
      } else if (x % 16 === 0 || y % 16 === 0) {
        rgb[index] = (rgb[index] + 37) & 0xff;
        rgb[index + 1] = (rgb[index + 1] + 53) & 0xff;
        rgb[index + 2] = (rgb[index + 2] + 71) & 0xff;
      }
    }
  }
  return { width, height, rgb };
}

export function renderPatternPng(width = 1280, height = 1024, seed = 70) {
  const frame = buildRenderPattern(width, height, seed);
  return { ...frame, png: encodePng(width, height, frame.rgb) };
}

// A uniform frame of one RGB: the negative control. The receipt gate must
// refuse it (dominant 100%, one distinct color, tiny PNG).
export function buildSolid(width, height, red, green, blue) {
  const rgb = Buffer.alloc(width * height * 3);
  for (let index = 0; index < width * height; index += 1) {
    rgb[index * 3] = red;
    rgb[index * 3 + 1] = green;
    rgb[index * 3 + 2] = blue;
  }
  return { width, height, rgb, png: encodePng(width, height, rgb) };
}

// A frame that is almost solid: dominantFraction is `dominantShare`, the rest
// is seeded noise. Used to prove the >=1% non-dominant sub-gate boundary.
export function buildNearSolid(width, height, dominantShare, seed = 7) {
  const random = mulberry32(seed);
  const rgb = Buffer.alloc(width * height * 3);
  const total = width * height;
  for (let index = 0; index < total; index += 1) {
    const offset = index * 3;
    if (random() < dominantShare) {
      rgb[offset] = 12;
      rgb[offset + 1] = 34;
      rgb[offset + 2] = 56;
    } else {
      rgb[offset] = Math.floor(random() * 256);
      rgb[offset + 1] = Math.floor(random() * 256);
      rgb[offset + 2] = Math.floor(random() * 256);
    }
  }
  return { width, height, rgb, png: encodePng(width, height, rgb) };
}

export function statsOf(frame) {
  return gateStats(frame.width, frame.height, frame.rgb);
}
