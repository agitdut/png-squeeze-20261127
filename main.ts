// PNG Squeeze — smallest lossless PNG, one program for a set of 8 screenshots.
//
// Reads /input/<id>/image.png (1280x720 RGBA, 8-bit) and writes /output/<id>/image.png,
// lossless to the last channel of the last pixel (a fully transparent pixel's colour
// included), in as few bytes as the program can manage inside one 60-second wall.
//
// How it squeezes, per image:
//   1. Decode the input PNG (own decoder: bit depth 8, colour types 0/2/3/4/6, filters 0-4).
//   2. Analyse the pixels once: opaque? grey (R=G=B everywhere)? at most 256 colours?
//   3. Try the lossless forms that can hold the image exactly, each weighed by a real
//      zlib run, and keep the smallest:
//        - palette (colour type 3, tRNS per entry) when there are at most 256 colours,
//          in three entry orders (by count, by luminance, by first appearance);
//        - grey (type 0) or grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2) or RGBA (type 6) otherwise, with a single-colour tRNS key when
//          the only non-opaque pixels share one fully transparent value.
//      Each form is tried with several per-row filter choices: every row unfiltered,
//      every row one fixed filter (Sub / Up / Paeth), each row its own filter by the
//      minimum-sum heuristic, by the fewest-distinct-byte-pairs heuristic, and by
//      brute force (each of the five filters weighed by a real deflate of that row
//      against the 32 KiB written before it). The screen runs at zlib level 6.
//   4. Re-compress the winning filtered data at zlib level 9 (default and filtered
//      strategies, plus the level-6 stream itself, which sometimes wins on noisy
//      rows), and with the stream split into 8 and 16 blocks behind sync flushes so each
//      block gets its own Huffman table; keep the smallest stream. Block splitting
//      helps because screenshots mix flat UI, text and photo-like patches.
//   5. Write one PNG: IHDR, PLTE (type 3 only), tRNS, a single IDAT, IEND. Nothing else.
//
// Determinism: no clock, no randomness, no environment-dependent order. The same
// input always yields the same bytes; the amount of work is fixed per image, so the
// two graded executions agree. Node 22 stdlib only (node:fs, node:path, node:zlib).
// Runs as: node main.ts   (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR override /input / /output)

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, createDeflate, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, the checksum PNG chunks carry) and chunk writing.
// ---------------------------------------------------------------------------

const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function ascii(s: string): Uint8Array {
  return Uint8Array.from(s, (ch) => ch.charCodeAt(0));
}

/** A whole PNG file of [type, data] chunks: signature, then each chunk with length + CRC. */
function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

/** IHDR data: width, height, bit depth 8, colour type, compression 0, filter 0, no interlace. */
function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (bit depth 8, colour types 0/2/3/4/6, non-interlaced).
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): DecodedImage {
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG (bad signature)');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR twice');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      const width = dv.getUint32(0);
      const height = dv.getUint32(4);
      if (width === 0 || height === 0) throw new Error('zero width or height');
      if (data[8] !== 8) throw new Error(`bit depth ${data[8]}, not 8`);
      if (!(data[9] in CHANNELS)) throw new Error(`colour type ${data[9]} not supported`);
      if (data[10] !== 0 || data[11] !== 0) throw new Error('compression or filter method is not 0');
      if (data[12] !== 0) throw new Error('interlaced');
      header = { width, height, colourType: data[9] };
    } else if (type === 'PLTE') {
      if (palette !== null) throw new Error('PLTE twice');
      if (header === null || header.colourType !== 3) throw new Error('PLTE without colour type 3');
      if (idat.length > 0) throw new Error('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('PLTE is not 1-256 entries');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) throw new Error('tRNS twice');
      if (idat.length > 0) throw new Error('tRNS after IDAT');
      const ct = header === null ? -1 : header.colourType;
      if (ct === 3) {
        if (palette === null) throw new Error('tRNS before PLTE');
        if (len > palette.length / 3) throw new Error('tRNS longer than palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('tRNS wrong length for colour type');
      } else {
        throw new Error(`tRNS with colour type ${ct}`);
      }
      trns = data;
    } else if (type === 'IDAT') {
      if (header !== null && header.colourType === 3 && palette === null) {
        throw new Error('IDAT before PLTE');
      }
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND is not empty');
      ended = true;
    } else {
      throw new Error(`chunk ${type} is not one the contest reads`);
    }
  }
  if (!ended) throw new Error('no IEND');
  if (header === null) throw new Error('no IHDR');
  if (idat.length === 0) throw new Error('no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error(`IDAT inflates to ${raw.length}, not ${expected}`);

  // Unfilter row by row, in place into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] +
          (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`pixel ${i} names palette entry ${e} of ${entries}`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: opaque? grey? at most 256 colours? (one pass, insertion order kept)
// ---------------------------------------------------------------------------

interface Colour {
  word: number;
  rgba: [number, number, number, number];
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  // Read each colour back from its bytes, never from the word (byte order).
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { word: c, rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], count: counts.get(c) as number };
      });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey sample, or RGB triple) the image may key by
 * tRNS instead of carrying an alpha channel: every non-opaque pixel is that exact
 * value at alpha 0, and no opaque pixel uses the value. Null when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette forms: entries ordered three ways; transparent entries first so tRNS
// stays short. The order changes which index bytes repeat, which changes size.
// ---------------------------------------------------------------------------

type PaletteOrder = 'count' | 'luminance' | 'first';

function paletteForm(
  rgba: Uint8Array,
  colours: Colour[],
  order: PaletteOrder,
): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  // Index of first appearance (insertion order of analyse's map) for the 'first' order.
  const firstSeen = new Map<number, number>();
  colours.forEach((c, i) => firstSeen.set(c.word, i));
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return (firstSeen.get(x.word) as number) - (firstSeen.get(y.word) as number);
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// Filtering: the five PNG filters, and the per-row choice heuristics.
// ---------------------------------------------------------------------------

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed (-128..127), absolute. Lower is better. */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct pairs of neighbouring bytes a filtered row holds. Lower is better. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/** Bytes written before a row that brute force weighs its trials against. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at: 6, not 4 — level 6 ranks the
 *  trials closer to the level-9 final stream, which wins a little on the images
 *  where brute force is the winning filter choice (measured on the practice set). */
const BRUTE_LEVEL = 6;

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row
 * behind its filter byte, by `choice`: a fixed filter (0-4) for every row, or 'minsum',
 * 'pairs' or 'brute' (each row its own filter, the lower type on a tie).
 */
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
  raw: Uint8Array | null = null,
): Uint8Array {
  const stride = width * bpp;
  const out = raw !== null && raw.length === height * (stride + 1) ? raw : new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(choice, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = out.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out.set(trial[type], at);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Forms: every lossless shape the image can take, with its filter choices.
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

const PALETTE_FILTERS: FilterChoice[] = [0];
const PALETTE_LUM_FILTERS: FilterChoice[] = [0, 'minsum', 'brute'];
const CHANNEL_FILTERS: FilterChoice[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', PALETTE_FILTERS],
      ['luminance', PALETTE_LUM_FILTERS],
      ['first', PALETTE_FILTERS],
    ] as [PaletteOrder, FilterChoice[]][]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct] as number;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks add to its file (12 bytes of framing each). */
function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

/** The zlib setting the screen weighs every choice with. */
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

// ---------------------------------------------------------------------------
// Final deflate variants: one stream, or the stream split into blocks so each
// block gets its own Huffman table (sync flushes force block boundaries).
// ---------------------------------------------------------------------------

function deflateSplit(data: Uint8Array, nChunks: number, opts: object): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const d = createDeflate(opts);
    const out: Buffer[] = [];
    d.on('data', (c: Buffer) => out.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(out)));
    const chunk = Math.ceil(data.length / nChunks);
    let i = 0;
    const step = (): void => {
      if (i >= nChunks) {
        d.end();
        return;
      }
      const s = data.subarray(i * chunk, Math.min(data.length, (i + 1) * chunk));
      i++;
      if (i >= nChunks) {
        d.write(s);
        step();
      } else {
        d.write(s, () => d.flush(constants.Z_SYNC_FLUSH, step));
      }
    };
    step();
  });
}

// ---------------------------------------------------------------------------
// Encode one image: screen the forms, then squeeze the winner's filtered data.
// ---------------------------------------------------------------------------

async function encodeImage(rgba: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  let best: { form: Form; data: Uint8Array; zlib: Buffer; bytes: number } | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : null,
      );
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, zlib: Buffer.from(zlib), bytes };
      } else {
        spare = data;
      }
    }
  }
  if (best === null) throw new Error('no form screened');

  // Squeeze the winner: the level-6 stream itself, level 9 (default and filtered
  // strategies), and level 9 split into 8 and 16 blocks (default and filtered).
  // Splitting gives each block its own Huffman table; 16 blocks sometimes beats 8
  // on the noisiest rows. Keep the smallest stream; the framing overhead is the
  // same for all of them.
  const l9 = { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY };
  const l9f = { level: 9, memLevel: 9, strategy: constants.Z_FILTERED };
  const candidates: Buffer[] = [best.zlib];
  candidates.push(deflateSync(best.data, l9));
  candidates.push(deflateSync(best.data, l9f));
  candidates.push(await deflateSplit(best.data, 8, l9));
  candidates.push(await deflateSplit(best.data, 8, l9f));
  candidates.push(await deflateSplit(best.data, 16, l9));
  candidates.push(await deflateSplit(best.data, 16, l9f));
  let stream = candidates[0];
  for (const c of candidates) if (c.length < stream.length) stream = c;

  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(stream)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------------------
// Main: every instance of the set in one run, in sorted id order.
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  for (const id of readdirSync(inputDir).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(inputDir, id, 'image.png'))));
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'image.png'), await encodeImage(image.rgba, image.width, image.height));
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
