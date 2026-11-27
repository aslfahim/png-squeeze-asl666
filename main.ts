// png-squeeze-asl666 — Paeth/Up hybrid with alpha-channel separation.
//
// One program, `node /bot/main.ts`: reads /input/<id>/image.png for the 8
// screenshots of a set (1280x720 RGBA) and writes /output/<id>/image.png,
// lossless, as small as it can.
//
// Mechanism (this entry's own):
//   * Colour-type reduction: palette (<=256 colours, two palette orders),
//     grey, grey+alpha, RGB, RGBA, and a tRNS key when every non-opaque pixel
//     shares one fully-transparent value.
//   * Filter choice per row by a Paeth/Up hybrid with ALPHA-CHANNEL
//     SEPARATION: for RGBA rows the RGB channels and the alpha channel are
//     scored by different cost models and the row filter is the one that
//     minimises the combined cost. RGB is scored by the sum of |signed|
//     filtered bytes (Paeth-first on ties); alpha is scored by the same sum
//     PLUS a surcharge on every non-zero alpha delta, because alpha is
//     usually flat or a sharp mask, so the filter that zeroes the alpha
//     channel (Up / None) should win even when Paeth wins the RGB part.
//     Plain min-sum, fewest-distinct-byte-pairs and per-row brute-force
//     (each filter's row compressed after the 32 KiB written before it)
//     plans are screened beside it; the smallest zlib stream wins.
//   * zlib level 9, several strategies, smallest kept; deterministic:
//     fixed work, no clock, no randomness.
//
// Only Node built-ins (fs, path, zlib). No kit file is read at runtime.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const W = 1280;
const H = 720;
const NPIX = W * H;

// ---------------------------------------------------------------------------
// PNG container: CRC-32 and chunk writing.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function ascii(s) {
  return Uint8Array.from(s, (ch) => ch.charCodeAt(0));
}

// Assemble a PNG from [type, data] chunk pairs.
function pngOf(chunks) {
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA. Accepts bit depth 8, non-interlaced, colour types
// 0/2/3/4/6, chunks IHDR/PLTE/tRNS/IDAT/IEND only — the contest's format.
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode one PNG file's bytes into { width, height, rgba } (Uint8Array, 4/px).
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG signature');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('not a PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('two IHDR chunks');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
      if (header.depth !== 8) throw new Error(`bit depth ${header.depth}, not 8`);
      if (!(header.colourType in CHANNELS)) throw new Error(`colour type ${header.colourType}`);
      if (header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) {
        throw new Error('unsupported compression/filter/interlace');
      }
    } else if (type === 'PLTE') {
      if (palette !== null) throw new Error('two PLTE chunks');
      if (header.colourType !== 3) throw new Error('PLTE without colour type 3');
      if (idatParts.length > 0) throw new Error('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE length');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) throw new Error('two tRNS chunks');
      if (idatParts.length > 0) throw new Error('tRNS after IDAT');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) throw new Error('tRNS before PLTE');
        if (len > palette.length / 3) throw new Error('tRNS longer than palette');
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) throw new Error('bad tRNS length');
        for (let i = 0; i < len; i += 2) if (data[i] !== 0) throw new Error('tRNS sample over 255');
      } else throw new Error(`tRNS with colour type ${ct}`);
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND not empty');
      ended = true;
    } else {
      throw new Error(`unsupported chunk ${type}`);
    }
  }
  if (!ended) throw new Error('no IEND');
  if (idatParts.length === 0) throw new Error('no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error(`IDAT inflates to ${raw.length}, not ${expected}`);

  // Unfilter rows in place into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter type ${ft}`);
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
          raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paethPredictor(a, b, c);
      }
    }
  }

  // Expand samples to RGBA.
  const rgba = new Uint8Array(NPIX * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < NPIX; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < NPIX; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`palette index ${e} out of range`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opacity, greyness, colour census (<=256), transparent key.
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < NPIX; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully-transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is exactly that value at alpha 0,
// and no opaque pixel uses the same value. Null when there is none.
function transparentKey(rgba, grey) {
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

// The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(NPIX * ch);
  for (let i = 0, d = 0, s = 0; i < NPIX; i++, d += 4, s += ch) {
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
// Palette forms. Transparent entries first (so tRNS stays short), then by
// count (most used first) or by luminance (dark to light, small deltas).
// ---------------------------------------------------------------------------

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.length >>> 2);
  const indices = new Uint8Array(NPIX);
  for (let i = 0; i < NPIX; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// The forms an image can take: palette forms first when <=256 colours
// (a palette is a third of the bytes of RGB or less), else the channel form
// with the cheapest colour type the pixels allow.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---------------------------------------------------------------------------
// Filters. One row filtered by one type; the three cost models a row is
// judged by; and the plan builder that writes every plan's raw data in a
// single pass over the rows.
// ---------------------------------------------------------------------------

function filterRow(type, cur, prev, bpp, out) {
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
      out[i] = cur[i] - paethPredictor(a, b, c);
    }
  }
}

// Sum of |signed byte| over a whole row.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Fewest-distinct-byte-pairs cost: how many different neighbouring byte
// pairs a filtered row holds (a cheap proxy for what deflate will pay).
function pairsCost(row, seen, stamp) {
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

// The hybrid cost for an RGBA row: RGB by sum |signed|, alpha by sum
// |signed| PLUS a surcharge on every non-zero alpha delta. Alpha is
// usually flat or a sharp mask, so the filter that zeroes the alpha
// channel (Up / None) must be able to beat Paeth even when Paeth wins RGB.
const ALPHA_NONZERO_SURCHARGE = 6;
function hybridCost(row, bpp) {
  if (bpp !== 4) return signedSum(row);
  let rgb = 0;
  let alpha = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    const s = v < 128 ? v : 256 - v;
    if ((i & 3) === 3) alpha += s + (v !== 0 ? ALPHA_NONZERO_SURCHARGE : 0);
    else rgb += s;
  }
  return rgb + alpha;
}

// Tie-break order for the hybrid plan: Paeth first, then Up, Sub, Average,
// None — the Paeth/Up hybrid's identity.
const HYBRID_ORDER = [4, 2, 1, 3, 0];

// The brute-force cost's context: how many bytes written before a row a
// row's trials are compressed after (same idea as the scale compressor's
// brute-force filter choice).
const BRUTE_CONTEXT = 32768;
const BRUTE_OPTS = { level: 4, memLevel: 9 };
const BRUTE_OPTS_DICT = { level: 4, memLevel: 9, dictionary: new Uint8Array(0) };

// Build every plan's filtered raw data for one form in a single pass:
//   plans: 'hybrid' (channel-separated cost), 'minsum' (plain sum |signed|,
//          lowest filter type on a tie), 'pairs' (fewest distinct pairs),
//          'brute' (each row the filter whose zlib stream, compressed after
//          the 32 KiB written before it, is smallest), 'none' (filter 0).
// Returns an array of { plan, data }.
function buildPlans(samples, bpp, planNames) {
  const stride = W * bpp;
  const raws = planNames.map(() => new Uint8Array(H * (stride + 1)));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const trialFull = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const hasHybrid = planNames.includes('hybrid');
  const hasMinsum = planNames.includes('minsum');
  const hasPairs = planNames.includes('pairs');
  const hasBrute = planNames.includes('brute');
  const bruteIdx = planNames.indexOf('brute');
  for (let y = 0; y < H; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    // Separate cost arrays: hybrid and minsum are different cost models and
    // must not share one array when both plans are built in the same pass.
    const hybCosts = [0, 0, 0, 0, 0];
    const msCosts = [0, 0, 0, 0, 0];
    const pairCosts = [0, 0, 0, 0, 0];
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      if (hasHybrid) hybCosts[t] = hybridCost(trial[t], bpp);
      if (hasMinsum) msCosts[t] = signedSum(trial[t]);
      if (hasPairs) pairCosts[t] = pairsCost(trial[t], seen, ++stamp);
    }
    // Hybrid pick: lowest hybrid cost, Paeth first on ties.
    let hybridType = 0;
    if (hasHybrid) {
      let best = Infinity;
      for (const t of HYBRID_ORDER) {
        if (hybCosts[t] < best) {
          best = hybCosts[t];
          hybridType = t;
        }
      }
    }
    // Minsum pick: lowest sum |signed|, lowest type on ties.
    let minsumType = 0;
    if (hasMinsum) {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        if (msCosts[t] < best) {
          best = msCosts[t];
          minsumType = t;
        }
      }
    }
    // Pairs pick: fewest distinct pairs, lowest type on ties.
    let pairsType = 0;
    if (hasPairs) {
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        if (pairCosts[t] < best) {
          best = pairCosts[t];
          pairsType = t;
        }
      }
    }
    // Brute pick: each filter's row, compressed at level 4 after the 32 KiB
    // of this plan's raw data written before it; the smallest stream wins.
    let bruteType = 0;
    if (hasBrute) {
      const bruteRaw = raws[bruteIdx];
      // No dictionary on the first row; the 32 KiB before it after that.
      const opts = at === 0 ? BRUTE_OPTS : BRUTE_OPTS_DICT;
      if (at !== 0) BRUTE_OPTS_DICT.dictionary = bruteRaw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let bestLen = Infinity;
      for (let t = 0; t < 5; t++) {
        trialFull[t][0] = t;
        trialFull[t].set(trial[t], 1);
        const len = deflateSync(trialFull[t], opts).length;
        if (len < bestLen) {
          bestLen = len;
          bruteType = t;
        }
      }
    }
    for (let p = 0; p < planNames.length; p++) {
      const plan = planNames[p];
      const type =
        plan === 'hybrid'
          ? hybridType
          : plan === 'minsum'
            ? minsumType
            : plan === 'pairs'
              ? pairsType
              : plan === 'brute'
                ? bruteType
                : 0;
      const raw = raws[p];
      raw[at] = type;
      raw.set(trial[type], at + 1);
    }
  }
  return planNames.map((plan, p) => ({ plan, data: raws[p] }));
}

// ---------------------------------------------------------------------------
// Compression: screen every candidate at zlib level 6, then re-compress the
// winner at level 9 under several strategies and keep the smallest file.
// ---------------------------------------------------------------------------

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_HUFFMAN_ONLY },
];

// Bytes a form's PLTE / tRNS chunks add to the file (12 bytes of framing each).
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Assemble the finished PNG of a form holding the given IDAT bytes.
function pngOfForm(form, idat) {
  const chunks = [['IHDR', ihdrOf(W, H, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Encode one RGBA image to its smallest PNG: try every form and plan,
// screen at level 6, re-compress the TWO best screened candidates at level 9
// under three strategies (level-6 ranking and level-9 ranking disagree often
// enough that the runner-up wins the final pass), and return the smallest
// complete PNG.
function encodeImage(rgba) {
  const forms = formsOf(rgba);
  let best = null; // { bytes, form, data }
  let second = null;
  for (const form of forms) {
    const planNames =
      form.colourType === 3
        ? ['hybrid', 'minsum', 'brute', 'none']
        : ['hybrid', 'minsum', 'pairs', 'brute', 'none'];
    const plans = buildPlans(form.samples, form.bpp, planNames);
    const overhead = chunkBytes(form);
    for (const { plan, data } of plans) {
      const zlib = deflateSync(data, SCREEN_OPTS);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        second = best;
        best = { bytes, form, data, plan };
      } else if (second === null || bytes < second.bytes) {
        second = { bytes, form, data, plan };
      }
    }
  }
  // Final pass: the two winning filtered datasets under level 9, three strategies.
  const finalists = second === null ? [best] : [best, second];
  let bestIdat = null;
  let bestForm = null;
  let bestFileBytes = Infinity;
  for (const cand of finalists) {
    for (const opts of FINAL_OPTS) {
      const zlib = deflateSync(cand.data, opts);
      const total = zlib.length + chunkBytes(cand.form);
      if (total < bestFileBytes) {
        bestFileBytes = total;
        bestIdat = zlib;
        bestForm = cand.form;
      }
    }
  }
  return pngOfForm(bestForm, new Uint8Array(bestIdat));
}

// ---------------------------------------------------------------------------
// Main: every instance in /input, in sorted order, to /output.
// ---------------------------------------------------------------------------

const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(IN).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(`${id}: ${image.width}x${image.height}, not ${W}x${H}`);
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), encodeImage(image.rgba));
}
