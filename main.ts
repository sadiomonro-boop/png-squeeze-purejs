// Pure-JavaScript lossless PNG recompressor for the make.fun png-squeeze bounty.
//
// Strategy (all decisions deterministic, work-bounded by image size, never by time):
//   1. Decode the input PNG to RGBA with a small self-contained decoder.
//   2. Analyse the pixels once: grey?, opaque?, distinct colours, transparent key.
//   3. Pick the smallest exact representation per image:
//        - at most 256 distinct colours -> palette (type 3), two entry orders
//          (by frequency, by luminance, transparent entries first so tRNS is short)
//        - every pixel grey -> grey (type 0) or grey+alpha (type 4)
//        - every pixel opaque, or a single transparent colour key -> RGB (type 2)
//          with a tRNS key when the key exists, else RGBA (type 6)
//   4. For each representation try a small portfolio of per-row filter strategies
//      and keep the smallest real output (filtered bytes + chunk overhead):
//        - none: every row unfiltered (wins on flat/solid screenshots: long runs
//          and repeated rows stay matchable by the LZ77 stage)
//        - pairs: per row, the filter with the fewest distinct adjacent byte
//          pairs (a cheap proxy for LZ77 matchability)
//        - brute: per row, the filter whose zlib level-4 encoding of that row,
//          with the previous 32 KiB of output as dictionary, is smallest
//          (only for grey forms, where it measurably wins on practice data)
//   5. Deflate each candidate with Node's built-in zlib at level 9 (default and
//      filtered strategies) and keep the smallest. Write a strict PNG: only
//      IHDR, PLTE, tRNS, IDAT, IEND, bit depth 8, not interlaced, one zlib stream.
//
// No clock reads, no randomness, no environment-dependent choices: the same
// input always produces the same bytes.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  const crcIn = Buffer.alloc(4 + data.length);
  crcIn.write(type, 0, 4, 'ascii');
  Buffer.from(data).copy(crcIn, 4);
  out.writeUInt32BE(crc32(crcIn), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------- PNG decode to RGBA
function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colourType = 6;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idatParts = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG');
  const channels = colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  const stride = width * channels;
  const samples = Buffer.alloc(width * height * channels);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const dst = samples.subarray(y * stride, (y + 1) * stride);
    const up = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const bpp = channels === 3 || channels === 4 ? channels : 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? dst[x - bpp] : 0;
      const b = up ? up[x] : 0;
      const c = x >= bpp && up ? up[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 255;
      else if (f === 2) v = (v + b) & 255;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (v + paethPredict(a, b, c)) & 255;
      dst[x] = v;
    }
  }
  // Expand every colour type to RGBA.
  const rgba = Buffer.alloc(width * height * 4);
  if (colourType === 6) {
    samples.copy(rgba);
  } else if (colourType === 2) {
    for (let i = 0, s = 0; i < rgba.length; i += 4, s += 3) {
      rgba[i] = samples[s];
      rgba[i + 1] = samples[s + 1];
      rgba[i + 2] = samples[s + 2];
      rgba[i + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, s = 0; i < rgba.length; i += 4, s++) {
      rgba[i] = samples[s];
      rgba[i + 1] = samples[s];
      rgba[i + 2] = samples[s];
      rgba[i + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0; i < rgba.length; i += 4, s += 2) {
      rgba[i] = samples[s];
      rgba[i + 1] = samples[s];
      rgba[i + 2] = samples[s];
      rgba[i + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    for (let i = 0, s = 0; i < rgba.length; i += 4, s++) {
      const idx = samples[s];
      rgba[i] = plte[idx * 3];
      rgba[i + 1] = plte[idx * 3 + 1];
      rgba[i + 2] = plte[idx * 3 + 2];
      rgba[i + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  } else {
    throw new Error('unsupported colour type');
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let grey = true;
  let opaque = true;
  const counts = new Map();
  let many = false;
  let key = -1; // candidate single transparent colour value, -1 = none yet, -2 = impossible
  let keyGrey = -1;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (r !== g || r !== b) grey = false;
    if (a !== 255) {
      opaque = false;
      if (a !== 0) {
        key = -2;
        keyGrey = -2;
      } else if (key !== -2) {
        const v = (r << 16) | (g << 8) | b;
        if (key === -1) key = v;
        else if (key !== v) key = -2;
        if (keyGrey !== -2) {
          if (keyGrey === -1) keyGrey = r;
          else if (keyGrey !== r) keyGrey = -2;
        }
      }
    }
    if (!many) {
      const word = (r << 24) | (g << 16) | (b << 8) | a;
      counts.set(word, (counts.get(word) || 0) + 1);
      if (counts.size > 256) many = true;
    }
  }
  // If the sentinel fired, distinct is unknown-but->256; verify key against opaque pixels.
  let transparentKey = null;
  if (key >= 0) {
    let clash = false;
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] === 255) {
        const v = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
        if (v === key) {
          clash = true;
          break;
        }
      }
    }
    if (!clash) transparentKey = grey && keyGrey >= 0 ? { grey: keyGrey } : { rgb: key };
  }
  const distinct = many ? null : counts;
  return { grey, opaque, distinct, transparentKey, pixels: n };
}

// ---------------------------------------------------------------- Representations
function paletteEntries(distinct, order) {
  const cols = [...distinct.entries()].map(([word, count]) => ({
    r: (word >>> 24) & 255,
    g: (word >>> 16) & 255,
    b: (word >>> 8) & 255,
    a: word & 255,
    count,
    word,
  }));
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  cols.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map();
  cols.forEach((c, i) => index.set(c.word, i));
  const plte = Buffer.alloc(cols.length * 3);
  let trnsLen = 0;
  cols.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) trnsLen = i + 1;
  });
  const trns = trnsLen === 0 ? null : Buffer.alloc(trnsLen);
  if (trns) for (let i = 0; i < trnsLen; i++) trns[i] = cols[i].a;
  return { plte, trns, index };
}

function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return { samples: rgba, bpp: 4 };
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = Buffer.alloc(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return { samples: out, bpp: ch };
}

// ---------------------------------------------------------------- Filtering
function filterRowInto(type, row, up, bpp, dst) {
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = up ? up[x] : 0;
    const c = x >= bpp && up ? up[x - bpp] : 0;
    const v = row[x];
    dst[x] =
      type === 0
        ? v
        : type === 1
          ? (v - a) & 255
          : type === 2
            ? (v - b) & 255
            : type === 3
              ? (v - ((a + b) >> 1)) & 255
              : (v - paethPredict(a, b, c)) & 255;
  }
}

function filteredData(samples, width, height, bpp, mode) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) {
    const b = Buffer.alloc(stride + 1);
    b[0] = t;
    trials.push(b);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const row = samples.subarray(y * stride, (y + 1) * stride);
    const up = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (mode === 'none') {
      out[at] = 0;
      filterRowInto(0, row, up, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let best = 0;
    let bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, row, up, bpp, trials[t].subarray(1));
      let cost;
      if (mode === 'pairs') {
        cost = 0;
        stamp++;
        const d = trials[t];
        for (let x = 2; x <= stride; x++) {
          const pr = (d[x - 1] << 8) | d[x];
          if (seen[pr] !== stamp) {
            seen[pr] = stamp;
            cost++;
          }
        }
      } else {
        // brute: zlib level 4 on this row alone, previous 32 KiB as dictionary.
        const before = out.subarray(Math.max(0, at - 32768), at);
        const opts =
          before.length === 0
            ? { level: 4, memLevel: 9 }
            : { level: 4, memLevel: 9, dictionary: before };
        cost = zlib.deflateSync(trials[t], opts).length;
      }
      if (cost < bestCost) {
        bestCost = cost;
        best = t;
      }
    }
    out[at] = best;
    trials[best].subarray(1).copy(out, at + 1);
  }
  return out;
}

// ---------------------------------------------------------------- PNG encode
function encodePng(width, height, colourType, plte, trns, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // not interlaced
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- Per-image compression
function compressImage(width, height, rgba) {
  const info = analyse(rgba);
  const candidates = [];
  const addCandidate = (colourType, plte, trns, samples, bpp, modes) => {
    const overhead = (plte ? 12 + plte.length : 0) + (trns ? 12 + trns.length : 0);
    for (const mode of modes) {
      const filtered = filteredData(samples, width, height, bpp, mode);
      for (const strategy of [zlib.constants.Z_DEFAULT_STRATEGY, zlib.constants.Z_FILTERED]) {
        const deflated = zlib.deflateSync(filtered, { level: 9, memLevel: 9, strategy });
        const total = deflated.length + overhead;
        candidates.push({ total, colourType, plte, trns, deflated });
      }
    }
  };

  if (info.distinct !== null) {
    // Palette forms.
    for (const order of ['count', 'luminance']) {
      const pal = paletteEntries(info.distinct, order);
      const indices = Buffer.alloc(info.pixels);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
        indices[j] = pal.index.get((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]);
      }
      const modes = order === 'count' ? ['none'] : ['none', 'pairs'];
      addCandidate(3, pal.plte, pal.trns, indices, 1, modes);
    }
    if (info.grey) {
      // A grey image with few colours: the grey form is tried too (below).
    } else {
      // Palette holds the whole image; no RGB/RGBA form can beat 1 byte/px here.
      return finish(width, height, candidates);
    }
  }

  if (info.grey) {
    if (info.opaque || (info.transparentKey && info.transparentKey.grey !== undefined)) {
      let trns = null;
      if (!info.opaque && info.transparentKey && info.transparentKey.grey !== undefined) {
        trns = Buffer.alloc(2);
        trns.writeUInt16BE(info.transparentKey.grey, 0);
      }
      const { samples, bpp } = samplesOf(rgba, 0);
      addCandidate(0, null, trns, samples, bpp, ['none', 'pairs', 'brute']);
    } else {
      const { samples, bpp } = samplesOf(rgba, 4);
      addCandidate(4, null, null, samples, bpp, ['none', 'pairs']);
    }
    return finish(width, height, candidates);
  }

  if (info.opaque || (info.transparentKey && info.transparentKey.rgb !== undefined)) {
    let trns = null;
    if (!info.opaque && info.transparentKey && info.transparentKey.rgb !== undefined) {
      const key = info.transparentKey.rgb;
      trns = Buffer.alloc(6);
      trns.writeUInt16BE((key >>> 16) & 255, 0);
      trns.writeUInt16BE((key >>> 8) & 255, 2);
      trns.writeUInt16BE(key & 255, 4);
    }
    const { samples, bpp } = samplesOf(rgba, 2);
    addCandidate(2, null, trns, samples, bpp, ['none', 'pairs']);
  } else {
    const { samples, bpp } = samplesOf(rgba, 6);
    addCandidate(6, null, null, samples, bpp, ['none', 'pairs']);
  }
  return finish(width, height, candidates);
}

function finish(width, height, candidates) {
  let best = candidates[0];
  for (const c of candidates) if (c.total < best.total) best = c;
  return encodePng(width, height, best.colourType, best.plte, best.trns, best.deflated);
}

// ---------------------------------------------------------------- Main
const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(inputDir).sort()) {
  const inPath = join(inputDir, id, 'image.png');
  const outDir = join(outputDir, id);
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'image.png');
  try {
    const { width, height, rgba } = decodePng(readFileSync(inPath));
    writeFileSync(outPath, compressImage(width, height, rgba));
  } catch {
    // Never leave an instance unanswered: fall back to the stored input PNG,
    // which is a valid exact answer (0 points, but answered). If even that is
    // unreadable, skip the instance rather than failing the whole set.
    try {
      writeFileSync(outPath, readFileSync(inPath));
    } catch {
      // leave no output for this instance
    }
  }
}
