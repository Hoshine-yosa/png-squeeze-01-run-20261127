// png-squeeze-01: lossless PNG re-encoder for 1280x720 RGBA screenshots.
//
// Strategy, per instance:
//   1. Decode the stored RGBA PNG to raw pixels.
//   2. Pick the cheapest exact representation: palette (<=256 distinct RGBA
//      colours, transparent entries first, ordered by frequency, luminance
//      or RGB value, +tRNS when any alpha < 255), grey, grey+alpha, RGB, or
//      RGBA, with a tRNS key standing in for the alpha channel when a single
//      fully transparent value is all the transparency there is.
//   3. Screen every form's filter choices at zlib level 6 — fixed filters,
//      per-row minimum-sum, fewest-distinct-pairs, and brute force (each
//      row's filters compressed after the 32 KiB before it) — then write the
//      winner with zlib level 9 under the default and filtered strategies.
//   4. Deterministic throughout: no clock, no randomness, no environment
//      input beyond the input/output directories. Any failure for one
//      instance falls back to copying the input file, which is still an
//      exact, valid answer for that instance.
//
// Only Node built-ins are used; nothing is installed or fetched.

import { deflateSync, inflateSync } from 'node:zlib';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;
const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- CRC-32 (PNG's ISO 3309 polynomial) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG assembly ----
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, W);
  v.setUint32(4, H);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---- PNG decoding (input is a stored colour-type-6 PNG) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  if (bytes.length < 8 || SIG.some((b, i) => bytes[i] !== b)) throw new Error('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (data[8] !== 8 || data[9] !== 6 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
        throw new Error('unexpected IHDR');
      }
      colourType = 6;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (colourType !== 6 || width !== W || height !== H || idat.length === 0) {
    throw new Error('not a 1280x720 RGBA PNG');
  }
  const zlen = idat.reduce((s, d) => s + d.length, 0);
  const z = new Uint8Array(zlen);
  let off = 0;
  for (const d of idat) { z.set(d, off); off += d.length; }
  const raw = inflateSync(z);
  const stride = W * 4;
  if (raw.length !== H * (stride + 1)) throw new Error('unexpected inflated size');
  const rgba = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    const up = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? out[i - 4] : 0;
      const b = up === null ? 0 : up[i];
      const c = up !== null && i >= 4 ? up[i - 4] : 0;
      let pred = 0;
      if (f === 1) pred = a;
      else if (f === 2) pred = b;
      else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) pred = paeth(a, b, c);
      else if (f !== 0) throw new Error('bad filter type');
      out[i] = (row[i] + pred) & 0xff;
    }
  }
  return rgba;
}

// ---- Analysis: what the pixels actually need ----
function analyse(rgba) {
  const n = W * H;
  let allOpaque = true;
  let allGrey = true;
  const seen = new Map();
  const counts = [];
  for (let p = 0; p < n; p++) {
    const r = rgba[p * 4];
    const g = rgba[p * 4 + 1];
    const b = rgba[p * 4 + 2];
    const a = rgba[p * 4 + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (seen.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      let idx = seen.get(key);
      if (idx === undefined) {
        idx = seen.size;
        seen.set(key, idx);
        counts.push(0);
      }
      counts[idx]++;
    }
  }
  return { allOpaque, allGrey, paletteSize: seen.size, seen, counts };
}

// ---- Convert RGBA to palette samples (only called for <=256 colours) ----
// Returns { type, bpp, samples, plte, trns }.
function convert(rgba, info, paletteOrder) {
  const n = W * H;
  if (info.paletteSize <= 256) {
    // Palette entries: transparent ones first (by alpha, so tRNS stays
    // short), then by frequency, luminance, or raw RGB value.
    const keys = [...info.seen.keys()];
    const lum = (k) => 299 * ((k >>> 24) & 0xff) + 587 * ((k >>> 16) & 0xff) + 114 * ((k >>> 8) & 0xff);
    keys.sort((x, y) => {
      const tx = (x & 0xff) === 255 ? 1 : 0;
      const ty = (y & 0xff) === 255 ? 1 : 0;
      if (tx !== ty) return tx - ty;
      if (tx === 0 && (x & 0xff) !== (y & 0xff)) return (x & 0xff) - (y & 0xff);
      if (paletteOrder === 'luminance') return lum(x) - lum(y) || (x - y);
      if (paletteOrder === 'freq') return (info.counts[info.seen.get(y)] - info.counts[info.seen.get(x)]) || (x - y);
      return x - y;
    });
    const remap = new Map();
    const plte = new Uint8Array(keys.length * 3);
    const trns = new Uint8Array(keys.length);
    let needTrns = false;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      remap.set(k, i);
      plte[i * 3] = (k >>> 24) & 0xff;
      plte[i * 3 + 1] = (k >>> 16) & 0xff;
      plte[i * 3 + 2] = (k >>> 8) & 0xff;
      trns[i] = k & 0xff;
      if (trns[i] !== 255) needTrns = true;
    }
    const samples = new Uint8Array(n);
    for (let p = 0; p < n; p++) {
      const key = ((rgba[p * 4] << 24) | (rgba[p * 4 + 1] << 16) | (rgba[p * 4 + 2] << 8) | rgba[p * 4 + 3]) >>> 0;
      samples[p] = remap.get(key);
    }
    return { type: 3, bpp: 1, samples, plte, trns: needTrns ? trns : null };
  }
  throw new Error('convert called on a non-palette image');
}

// The one fully transparent value (grey or RGB) an image may key by tRNS
// instead of carrying an alpha channel: every non-opaque pixel is exactly
// that value at alpha 0, and no opaque pixel uses it. Null otherwise.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let p = 0; p < W * H; p++) {
    const a = rgba[p * 4 + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[p * 4] : (rgba[p * 4] << 16) | (rgba[p * 4 + 1] << 8) | rgba[p * 4 + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let p = 0; p < W * H; p++) {
    if (rgba[p * 4 + 3] !== 255) continue;
    const v = grey ? rgba[p * 4] : (rgba[p * 4] << 16) | (rgba[p * 4 + 1] << 8) | rgba[p * 4 + 2];
    if (v === key) return null;
  }
  return key;
}

// The non-palette representation: grey, grey+alpha, RGB, or RGBA, with a
// tRNS key standing in for the alpha channel when transparentKey allows.
function channelRep(rgba, info) {
  const n = W * H;
  const key = info.allOpaque ? null : transparentKey(rgba, info.allGrey);
  let type;
  let trns = null;
  if (info.allGrey) {
    type = info.allOpaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    type = info.allOpaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
  const samples = type === 6 ? rgba : new Uint8Array(n * ch);
  if (type !== 6) {
    for (let p = 0; p < n; p++) {
      samples[p * ch] = rgba[p * 4];
      if (ch >= 2) samples[p * ch + 1] = type === 4 ? rgba[p * 4 + 3] : rgba[p * 4 + 1];
      if (ch >= 3) samples[p * ch + 2] = rgba[p * 4 + 2];
    }
  }
  return { type, bpp: ch, samples, plte: null, trns };
}

// ---- Filtering: one pass per filter type, cost = sum of |signed byte| ----
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  let cost = 0;
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    let pred = 0;
    if (type === 1) pred = a;
    else if (type === 2) pred = b;
    else if (type === 3) pred = (a + b) >> 1;
    else if (type === 4) pred = paeth(a, b, prev === null ? 0 : (i >= bpp ? prev[i - bpp] : 0));
    const v = (cur[i] - pred) & 0xff;
    out[i] = v;
    cost += v < 128 ? v : 256 - v;
  }
  return cost;
}

const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;

/** Fewest-distinct-byte-pairs cost of a filtered row. */
function pairsCost(row) {
  const stamp = ++pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) {
      PAIR_SEEN[pair] = stamp;
      n++;
    }
  }
  return n;
}

// A filter choice is one fixed type (0-4), 'minsum' (least sum of |signed
// byte| per row), 'pairs' (fewest distinct byte pairs per row), or 'brute'
// (each row's five filters compressed by zlib level 4 after the 32 KiB
// written before it, the smallest kept).
function filterImage(samples, bpp, choice) {
  const stride = W * bpp;
  const raw = new Uint8Array(H * (stride + 1));
  const trial = new Uint8Array(stride);
  const trialByte = new Uint8Array(stride + 1);
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const dst = raw.subarray(at + 1, at + 1 + stride);
    if (typeof choice === 'number') {
      filterRowInto(choice, cur, prev, bpp, dst);
      raw[at] = choice;
      continue;
    }
    let bestType = 0;
    let bestCost = Infinity;
    let bestRow = null;
    for (let t = 0; t < 5; t++) {
      const sum = filterRowInto(t, cur, prev, bpp, trial);
      let cost;
      if (choice === 'minsum') cost = sum;
      else if (choice === 'pairs') cost = pairsCost(trial);
      else {
        trialByte[0] = t;
        trialByte.set(trial, 1);
        const before = raw.subarray(Math.max(0, at - 32768), at);
        cost = before.length === 0
          ? deflateSync(trialByte, { level: 4, memLevel: 9 }).length
          : deflateSync(trialByte, { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestType = t;
        if (bestRow === null) bestRow = new Uint8Array(stride);
        bestRow.set(trial);
      }
    }
    dst.set(bestRow);
    raw[at] = bestType;
  }
  return raw;
}

// ---- Encode one image: try the candidate pipelines, keep the smallest ----
function chunkBytes(rep) {
  return (rep.plte ? 12 + rep.plte.length : 0) + (rep.trns ? 12 + rep.trns.length : 0);
}

function pngOfRep(rep, z) {
  const chunks = [['IHDR', ihdrOf(rep.type)]];
  if (rep.plte) chunks.push(['PLTE', rep.plte]);
  if (rep.trns) chunks.push(['tRNS', rep.trns]);
  chunks.push(['IDAT', z]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Encode one image: screen every form's filter choices at zlib level 6,
// then write the winner with zlib level 9 under both strategies.
function encodeBest(rgba) {
  const info = analyse(rgba);
  const forms = [];
  if (info.paletteSize <= 256) {
    forms.push({ rep: convert(rgba, info, 'freq'), choices: [0, 'minsum', 4] });
    forms.push({ rep: convert(rgba, info, 'rgb'), choices: [0, 'minsum', 4] });
    forms.push({ rep: convert(rgba, info, 'luminance'), choices: [0, 'minsum', 'pairs', 'brute'] });
    if (!info.allGrey) {
      // A palette holds a non-grey image in a third of the bytes of RGB or
      // less, so no channel form can win; screen the palettes only.
      return finish(forms);
    }
  }
  forms.push({ rep: channelRep(rgba, info), choices: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  return finish(forms);
}

function finish(forms) {
  let bestBytes = Infinity;
  let bestRaw = null;
  let bestRep = null;
  for (const { rep, choices } of forms) {
    for (const choice of choices) {
      const raw = filterImage(rep.samples, rep.bpp, choice);
      const z = deflateSync(raw, { level: 6, memLevel: 8 });
      const bytes = z.length + chunkBytes(rep);
      if (bytes < bestBytes) {
        bestBytes = bytes;
        bestRaw = raw;
        bestRep = rep;
      }
    }
  }
  let out = null;
  for (const strategy of [0, 1]) {
    const z = deflateSync(bestRaw, { level: 9, memLevel: 9, strategy });
    const png = pngOfRep(bestRep, z);
    if (out === null || png.length < out.length) out = png;
  }
  return out;
}

// ---- Main: every instance in /input, answer in /output ----
for (const id of readdirSync(IN_DIR).sort()) {
  const src = join(IN_DIR, id, 'image.png');
  let st;
  try {
    st = statSync(src);
  } catch {
    continue;
  }
  if (!st.isFile()) continue;
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  const dst = join(OUT_DIR, id, 'image.png');
  try {
    const rgba = decodePng(new Uint8Array(readFileSync(src)));
    writeFileSync(dst, encodeBest(rgba));
  } catch {
    copyFileSync(src, dst);
  }
}
