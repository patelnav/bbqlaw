// ThermoMaven G1 (WT10) wire protocol: BluFi framing, payload envelope, CRC-16.
//
// Ported from searly (https://github.com/RoryDotGG/searly), src/protocol/{blufi,envelope,crc,zstd}.ts
// and docs/PROTOCOL.md.
// MIT License. Copyright (c) 2026 Rory Durrant.
// Permission is granted, free of charge, to use, copy, modify, merge, publish, distribute and
// sublicense this software, provided this notice is kept in all copies or substantial portions.
// The software is provided "as is", without warranty of any kind.
import { decompress } from 'fzstd';

/** CRC-16/XMODEM: poly 0x1021, init 0, no reflection. Check value for "123456789" is 0x31C3. */
export function crc16(bytes: ArrayLike<number>): number {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]! << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** BluFi data frame, subtype 19 "custom data". The only type the G1 uses. */
export const CUSTOM = (19 << 2) | 1;
/** Data frame, subtype 18 "error report": the G1 got a wrong sequence number. */
export const ERROR = (18 << 2) | 1;
/** Control frame, subtype 7 "get version", and the data frame (subtype 16) that answers it. */
export const GET_VERSION = (7 << 2) | 0;
export const VERSION = (16 << 2) | 1;
const FC_FRAG = 0x10;

/** The most data bytes in one fragment. iOS writes fit this with a safe margin. */
export const CHUNK = 160;

/**
 * Split one payload into frames numbered from `seq`. A fragment that is not the last has a
 * u16 LE "bytes remaining" prefix, so `chunk` is at most 253 (len is one byte).
 */
export function frames(seq: number, data: ArrayLike<number>, chunk = CHUNK): { frames: number[][]; seq: number } {
  if (!(chunk >= 1 && chunk <= 253)) throw new RangeError(`chunk ${chunk} out of 1..253`);
  const out: number[][] = [];
  let rest = Array.from(data);
  for (;;) {
    const last = rest.length <= chunk;
    const body = last ? rest : [rest.length & 0xff, (rest.length >> 8) & 0xff, ...rest.slice(0, chunk)];
    out.push([CUSTOM, last ? 0 : FC_FRAG, seq & 0xff, body.length, ...body]);
    seq += 1;
    if (last) return { frames: out, seq };
    rest = rest.slice(chunk);
  }
}

/** Joins notification fragments back into payloads. */
export class Reassembler {
  private parts: number[][] = [];

  /** Feed one notification. Returns the payload once its last fragment arrives, else null. */
  push(frame: ArrayLike<number>): number[] | null {
    const bytes = Array.from(frame);
    const [type = 0, fc = 0, , n = 0] = bytes;
    if (bytes.length < 4 + n) {
      this.reset();
      throw new Error(`truncated notification: ${bytes.length} bytes, header says ${4 + n}`);
    }
    const payload = bytes.slice(4, 4 + n);
    if (fc & FC_FRAG) {
      this.parts.push(payload.slice(2));
      return null;
    }
    const parts = [...this.parts, payload];
    this.reset();
    return type === CUSTOM ? parts.flat() : null;
  }

  reset(): void {
    this.parts = [];
  }
}

const utf8Encode = (text: string): number[] => {
  const out: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return out;
};

const utf8Decode = (bytes: ArrayLike<number>): string => {
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i]!;
    const extra = b < 0x80 ? 0 : b >= 0xf0 ? 3 : b >= 0xe0 ? 2 : 1;
    let code = extra === 0 ? b : b & (0x3f >> extra);
    for (let k = 1; k <= extra; k++) code = (code << 6) | ((bytes[i + k] ?? 0) & 63);
    out += String.fromCodePoint(code);
    i += 1 + extra;
  }
  return out;
};

/**
 * A zstd frame holding one uncompressed block: magic, frame header 0xA0 (single segment, u32
 * content size), block header (len << 3 | last). The G1 accepts it [HW], so no compressor is needed.
 */
export function zstdRaw(data: number[]): number[] {
  const n = data.length;
  const header = (n << 3) | 1;
  return [
    0x28, 0xb5, 0x2f, 0xfd, 0xa0,
    n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff,
    header & 0xff, (header >> 8) & 0xff, (header >> 16) & 0xff,
    ...data,
  ];
}

/** AA AA | comp_len u16 | raw_len u16 | zstd(json) | crc_a u16 | crc_b u16, all LE. */
export function pack(obj: unknown): number[] {
  const raw = utf8Encode(JSON.stringify(obj));
  const comp = zstdRaw(raw);
  if (comp.length > 0xffff) throw new RangeError(`message too large: ${raw.length} bytes of JSON`);
  const body = [comp.length & 0xff, comp.length >> 8, raw.length & 0xff, raw.length >> 8, ...comp];
  const a = crc16(body);
  const b = crc16(raw);
  return [0xaa, 0xaa, ...body, a & 0xff, a >> 8, b & 0xff, b >> 8];
}

/** Decode one reassembled payload. Throws on bad magic, truncation, CRC mismatch or bad JSON. */
export function unpack(p: ArrayLike<number>): unknown {
  const bytes = Array.from(p);
  if (bytes.length < 10 || bytes[0] !== 0xaa || bytes[1] !== 0xaa) throw new Error(`bad envelope (${bytes.length} bytes)`);
  const u16 = (i: number) => bytes[i]! | (bytes[i + 1]! << 8);
  const clen = u16(2);
  const rlen = u16(4);
  if (bytes.length < 10 + clen) throw new Error(`truncated envelope: ${bytes.length} bytes, needs ${10 + clen}`);
  const body = bytes.slice(2, 6 + clen);
  const raw = decompress(Uint8Array.from(body.slice(4)));
  if (raw.length !== rlen || u16(6 + clen) !== crc16(body) || u16(8 + clen) !== crc16(raw)) {
    throw new Error(`crc mismatch (${bytes.length} bytes)`);
  }
  return JSON.parse(utf8Decode(raw));
}
