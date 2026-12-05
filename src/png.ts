// Just enough PNG to check the screenshots Chrome returns: the size, and pixels for tests (8-bit, non-interlaced).
import { inflateSync } from "node:zlib";
import { readFileSync } from "node:fs";

const bytes = (x: Buffer | string) => (typeof x === "string" ? readFileSync(x) : x);

const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }; // grey, RGB, grey+alpha, RGBA

export interface Png { width: number; height: number; colorType: number; bpp: number; pixels: Buffer } // unfiltered rows

export function pngSize(x: Buffer | string): { width: number; height: number } {
  const b = bytes(x);
  if (b.length < 24 || !b.subarray(0, 8).equals(SIG)) throw new Error("not a PNG");
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

export function decode(x: Buffer | string): Png {
  const b = bytes(x);
  if (!b.subarray(0, 8).equals(SIG)) throw new Error("not a PNG");
  let off = 8, width = 0, height = 0, colorType = 0;
  const idat: Buffer[] = [];
  while (off < b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString("latin1", off + 4, off + 8);
    const data = b.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
      if (data[8] !== 8 || data[12] !== 0 || !CHANNELS[colorType]) throw new Error(`only 8-bit, non-interlaced, non-palette PNGs`);
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  const bpp = CHANNELS[colorType];
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = pixels.subarray(y * stride, (y + 1) * stride);
    const up = y ? pixels.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const c = x >= bpp ? up[x - bpp] : 0;
      const u = up[x];
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = u;
      else if (f === 3) p = (a + u) >> 1;
      else if (f === 4) {
        const pa = Math.abs(u - c), pb = Math.abs(a - c), pc = Math.abs(a + u - 2 * c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? u : c;
      } else if (f !== 0) throw new Error(`bad PNG filter ${f}`);
      row[x] = (src[x] + p) & 255;
    }
  }
  return { width, height, colorType, bpp, pixels };
}

/** The colour (RGB) at (x, y). */
export function pixel(img: Png, x: number, y: number): [number, number, number] {
  const o = (y * img.width + x) * img.bpp;
  return img.bpp >= 3 ? [img.pixels[o], img.pixels[o + 1], img.pixels[o + 2]] : [img.pixels[o], img.pixels[o], img.pixels[o]];
}
