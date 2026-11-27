// Pure ICC-profile helpers for the pin-image WebP conversion ladder
// (optimize-images.mjs). Zero dependencies and deliberately NO sharp import:
// extraction is container byte-parsing (PNG iCCP, JPEG APP2) and recognition
// is exact-shape matching, so the test suite can exercise both against plain
// buffers. A source's profile is only ever *read* here -- levels of the
// ladder that cannot prove equivalence never rewrite pixels (see
// conversionAction() in lib/images.mjs).
//
// WHY EXACT-SHAPE MATCHING (2026-11-06, measured):
// sharp/libvips strips ICC profiles on re-encode and never colour-converts
// 8-bit RGB input -- `space` metadata reports 'srgb' even for Display-P3
// files, and withIccProfile('srgb') transforms nothing (srgb->srgb identity).
// So a stripped profile's rendering can only be trusted when the profile is
// PROVABLY rendered as sRGB by browsers. That is undecidable from the ICC
// spec alone (a 26-entry curv table's sampling convention is encoder
// folklore), so the acceptance set is empirical: the probe
// src/probes/icc-canvas-equivalence.mjs drew a real pin's c2-profiled JPEG
// and the same pixel values untagged into Chrome canvases -- getImageData()
// after drawImage() reads the browser's colour interpretation -- and they
// matched exactly (per-channel mean 0, maxAbs 1 over 3.7M pixels, saturated
// corners included). The same probe REFUTED the tempting "pure gamma 2.2 is
// sRGB enough" shortcut: a gamma-2.2 clone of the c2 profile rendered mean
// +48 levels brighter than untagged. Therefore the only accepted shape is
// the c2 shape below, and every other profile falls through to the ladder's
// keep route (keepIccProfile -- the tag rides along, the browser interprets
// the WebP exactly as it interpreted the source).
import { inflateSync } from 'node:zlib';

// The measured c2 profile: a 524-byte v2 'mntr'/RGB/XYZ monitor profile,
// description "c2", embedded in every Streets-of-Paris pin JPEG the CDN
// served (all 1173 files of castlevania-belmonts-curse). Its white point and
// primaries are the sRGB constants to 4 decimals and its three TRC tags are
// byte-identical 26-entry curv tables -- the values below, read from
// out/media/castlevania-belmonts-curse/streets-of-paris/1011687.png.
const C2_TRC_TABLE = [
  0, 203, 457, 867, 1426, 2155, 3062, 4159, 5457, 6964, 8689, 10640,
  12824, 15250, 17925, 20855, 24045, 27504, 31237, 35249, 39548, 44137,
  49021, 54211, 59696, 65535,
];
// D65 white point and sRGB primaries as s15Fixed16, measured from the same
// profile (and matching the OS "sRGB Color Space Profile.icm" primaries).
const C2_WTPT = [0.9642, 1.0, 0.8249];
const C2_PRIMARIES = {
  rXYZ: [0.4361, 0.2225, 0.0139],
  gXYZ: [0.3851, 0.7169, 0.0971],
  bXYZ: [0.1431, 0.0606, 0.7141],
};
// Rendering-relevant tag allowlist: exactly these ten, nothing more. An
// unlisted tag can change rendering (an A2B0 LUT overrides the matrix/TRC
// path entirely), so its presence means "not the proven shape". bkpt values
// are not gated on: relative-colourimetric display rendering (what browsers
// do) does not apply the media black point to normal image values.
const C2_TAGS = ['bkpt', 'bTRC', 'bXYZ', 'cprt', 'desc', 'gTRC', 'gXYZ', 'rTRC', 'rXYZ', 'wtpt'];
const XYZ_EPSILON = 0.002; // primaries/white point match tolerance
const TRC_ENTRY_EPSILON = 2; // table entries match tolerance (of 65535)

const s15Fixed16 = (buf, off) => buf.readInt32BE(off) / 65536;
const sig = (buf, off) => buf.toString('latin1', off, off + 4);

// Extract the embedded ICC profile bytes from a PNG or JPEG container.
// Returns { bytes, container } or null when there is no profile, the
// container is unknown, or the profile chunks are malformed (a missing or
// duplicated APP2 piece, a second iCCP). null is not an error: the ladder
// treats an unreadable profile as "unrecognized" and keeps the file's tag
// via the keep route -- extraction failure never escalates risk.
export function extractIcc(buffer) {
  if (buffer.length >= 4 && buffer.toString('latin1', 1, 4) === 'PNG') return extractPngIcc(buffer);
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) return extractJpegIcc(buffer);
  return null;
}

function extractPngIcc(buffer) {
  // Fixed 8-byte signature, then chunks: len(4 BE) type(4) data crc(4).
  let off = 8;
  let found = null;
  while (off + 12 <= buffer.length) {
    const len = buffer.readUInt32BE(off);
    const type = sig(buffer, off + 4);
    const dataStart = off + 8;
    if (len > buffer.length - dataStart || dataStart + len + 4 > buffer.length) return null;
    if (type === 'IEND') break;
    if (type === 'iCCP') {
      if (found) return null; // two profiles: invalid per spec, fail to keep
      // iCCP data: profile name (latin1, NUL-terminated), compression
      // method (1 byte, 0 = zlib), then the deflate stream.
      const nameEnd = buffer.indexOf(0, dataStart);
      if (nameEnd === -1 || nameEnd + 2 > dataStart + len) return null;
      if (buffer[nameEnd + 1] !== 0) return null; // unknown compression
      try {
        found = inflateSync(buffer.subarray(nameEnd + 2, dataStart + len));
      } catch {
        return null;
      }
    }
    off = dataStart + len + 4;
  }
  return found && found.length ? { bytes: found, container: 'png' } : null;
}

function extractJpegIcc(buffer) {
  // Marker walk: 0xFF fill, marker byte, optional big-endian length. The
  // profile lives in APP2 segments ("ICC_PROFILE\0" + chunk no + chunk
  // count + data), possibly split into several.
  let off = 2;
  const parts = new Map();
  let total = 0;
  while (off + 4 <= buffer.length) {
    if (buffer[off] !== 0xff) return null;
    const marker = buffer[off + 1];
    if (marker === 0xff) { off += 1; continue; } // fill bytes before a marker
    if (marker === 0xda) break; // start of scan: header over
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      off += 2;
      continue;
    }
    const len = buffer.readUInt16BE(off + 2);
    if (len < 2 || off + 2 + len > buffer.length) return null;
    if (marker === 0xe2 && len > 18 && buffer.toString('latin1', off + 4, off + 16) === 'ICC_PROFILE\0') {
      const idx = buffer[off + 16];
      const count = buffer[off + 17];
      if (count < 1 || idx < 1 || idx > count) return null;
      if (total && count !== total) return null;
      if (parts.has(idx)) return null; // duplicated chunk
      total = count;
      parts.set(idx, buffer.subarray(off + 18, off + 2 + len));
    }
    off += 2 + len;
  }
  if (!total || parts.size !== total) return null;
  const ordered = [];
  for (let i = 1; i <= total; i++) ordered.push(parts.get(i));
  const bytes = Buffer.concat(ordered);
  return bytes.length ? { bytes, container: 'jpeg' } : null;
}

// Recognize the one profile shape the ladder may strip a tag for: the c2
// sRGB-equivalent shape described above. Returns { ok: true, desc, shape }
// or { ok: false, reason } -- the reason is logged verbatim by the
// optimizer's skipped-unsafe line, so keep it human-readable.
export function recognizeIcc(bytes) {
  if (!bytes || bytes.length < 132) return { ok: false, reason: 'ICC profile shorter than the 128-byte header + tag count' };
  if (bytes.readUInt32BE(0) !== bytes.length) return { ok: false, reason: 'ICC profile size field does not match its byte length' };
  if (bytes[8] !== 2) return { ok: false, reason: `ICC profile version ${bytes[8]}.x, only the measured v2 shape is recognized` };
  if (sig(bytes, 12) !== 'mntr' || sig(bytes, 16) !== 'RGB ' || sig(bytes, 20) !== 'XYZ ') {
    return { ok: false, reason: `ICC profile class/space ${sig(bytes, 12).trim()}/${sig(bytes, 16).trim()}/${sig(bytes, 20).trim()}, not the mntr/RGB/XYZ shape` };
  }
  const tagCount = bytes.readUInt32BE(128);
  if (132 + tagCount * 12 > bytes.length) return { ok: false, reason: 'ICC tag table runs past the profile end' };
  const tags = new Map();
  for (let i = 0; i < tagCount; i++) {
    const e = 132 + i * 12;
    const name = sig(bytes, e);
    if (tags.has(name)) return { ok: false, reason: `duplicate ICC tag ${name}` };
    tags.set(name, { to: bytes.readUInt32BE(e + 4), size: bytes.readUInt32BE(e + 8) });
  }
  if (tags.size !== C2_TAGS.length || [...tags.keys()].sort().join() !== [...C2_TAGS].sort().join()) {
    return { ok: false, reason: `ICC tags [${[...tags.keys()].sort().join(' ')}] are not exactly the proven c2 set` };
  }
  for (const name of tags.keys()) {
    const { to, size } = tags.get(name);
    if (to + size > bytes.length || size < 4) return { ok: false, reason: `ICC tag ${name} runs past the profile end` };
  }
  const xyzOk = (name, expected) => {
    const { to } = tags.get(name);
    if (sig(bytes, to) !== 'XYZ ') return false;
    return expected.every((v, i) => Math.abs(s15Fixed16(bytes, to + 8 + i * 4) - v) <= XYZ_EPSILON);
  };
  if (!xyzOk('wtpt', C2_WTPT)) return { ok: false, reason: 'ICC white point is not the c2 shape\'s D65' };
  for (const [name, expected] of Object.entries(C2_PRIMARIES)) {
    if (!xyzOk(name, expected)) return { ok: false, reason: `ICC ${name} primaries are not sRGB` };
  }
  // The three tone curves must be byte-identical 26-entry curv tables
  // matching the measured c2 values. A pure-gamma curv is deliberately NOT
  // accepted: the probe measured a gamma-2.2 clone rendering mean +48
  // levels off untagged, so "close to 2.2" is not close to sRGB.
  const first = trcEntries(bytes, tags.get('rTRC'));
  if (!first) return { ok: false, reason: 'ICC rTRC is not a 26-entry curv table' };
  for (const name of ['gTRC', 'bTRC']) {
    const { to, size } = tags.get(name);
    if (!bytes.subarray(to, to + size).equals(bytes.subarray(tags.get('rTRC').to, tags.get('rTRC').to + tags.get('rTRC').size))) {
      return { ok: false, reason: `ICC ${name} differs from rTRC; only the measured identical-tables shape is proven` };
    }
    if (!trcEntries(bytes, tags.get(name))) return { ok: false, reason: `ICC ${name} is not a 26-entry curv table` };
  }
  for (let i = 0; i < C2_TRC_TABLE.length; i++) {
    if (Math.abs(first[i] - C2_TRC_TABLE[i]) > TRC_ENTRY_EPSILON) {
      return { ok: false, reason: `ICC TRC table entry ${i} (${first[i]}) is not the measured c2 curve (${C2_TRC_TABLE[i]})` };
    }
  }
  return { ok: true, desc: readDescription(bytes, tags.get('desc')), shape: 'c2-srgb' };
}

function trcEntries(bytes, tag) {
  if (sig(bytes, tag.to) !== 'curv') return null;
  const count = bytes.readUInt32BE(tag.to + 8);
  if (count !== 26 || tag.size < 12 + count * 2) return null;
  return Array.from({ length: count }, (_, k) => bytes.readUInt16BE(tag.to + 12 + k * 2));
}

// Best-effort description string for logs; never gates recognition.
function readDescription(bytes, tag) {
  try {
    if (sig(bytes, tag.to) !== 'desc') return '?';
    const len = bytes.readUInt32BE(tag.to + 8);
    return bytes.toString('latin1', tag.to + 12, tag.to + 12 + Math.max(0, len - 1)).replace(/\0/g, '') || '?';
  } catch {
    return '?';
  }
}
