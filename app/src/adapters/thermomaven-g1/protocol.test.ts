// Byte-level checks against the searly fixtures (MIT, Rory Durrant, https://github.com/RoryDotGG/searly).
import { FINGERPRINTS } from '../fingerprints';
import { fromHex, toHex } from '../../engine/hex';
import { fingerprintString } from '../../engine/fingerprint';
import { createHash } from 'crypto';
import fixtures from './fixtures.json';
import { CHUNK, Reassembler, crc16, frames, pack, unpack } from './protocol';

const reassemble = (hexFrames: string[]) => {
  const r = new Reassembler();
  const out = hexFrames.map((f) => r.push(fromHex(f)));
  expect(out.slice(0, -1).every((p) => p === null)).toBe(true);
  return out[out.length - 1]!;
};

test('crc16 matches the CRC-16/XMODEM check value', () => {
  expect(crc16(Array.from('123456789', (c) => c.charCodeAt(0)))).toBe(0x31c3);
  expect(crc16([])).toBe(0);
});

describe.each(['command', 'long'] as const)('%s: byte-identical to searly g1.py --raw', (name) => {
  const f = fixtures[name];

  test('pack', () => expect(toHex(pack(f.obj))).toBe(f.packed));

  test('frames, with a fragment prefix and a seq that wraps', () => {
    const seq = parseInt(f.frames[0]!.slice(4, 6), 16);
    const out = frames(seq, fromHex(f.packed), 253);
    expect(out.frames.map(toHex)).toEqual(f.frames);
    expect(out.seq).toBe(seq + f.frames.length);
  });

  test('reassemble and unpack', () => expect(unpack(reassemble(f.frames))).toEqual(f.obj));
});

test('a fragmented, real zstd status report decodes', () => {
  const msg = unpack(reassemble(fixtures.report.frames)) as { cmdData: { batteryValue: number } };
  expect(msg).toEqual(fixtures.report.obj);
  expect(msg.cmdData.batteryValue).toBe(83);
});

describe('BluFi fragmentation', () => {
  const data = fromHex(fixtures.long.packed);

  test('every fragment holds at most 160 data bytes by default', () => {
    const out = frames(0, data);
    expect(out.frames.length).toBe(Math.ceil(data.length / CHUNK));
    expect(out.frames.every((f) => f[3]! <= CHUNK + 2 && f.length === 4 + f[3]!)).toBe(true);
    expect(out.frames.slice(0, -1).every((f) => f[1] === 0x10)).toBe(true);
    expect(out.frames[out.frames.length - 1]![1]).toBe(0);
    expect(out.frames.map((f) => f[2])).toEqual(out.frames.map((_, i) => i));
  });

  test('the prefix is the bytes remaining, little endian', () => {
    const [first, second] = frames(0, data).frames;
    expect(first!.slice(4, 6)).toEqual([data.length & 0xff, data.length >> 8]);
    expect(second!.slice(4, 6)).toEqual([(data.length - CHUNK) & 0xff, (data.length - CHUNK) >> 8]);
  });

  test('160-byte fragments reassemble to the payload', () => {
    expect(reassemble(frames(7, data).frames.map(toHex))).toEqual(data);
  });

  test('a payload that fits one fragment has no prefix and no flag', () => {
    expect(frames(5, [1, 2, 3]).frames).toEqual([[0x4d, 0, 5, 3, 1, 2, 3]]);
  });

  test('a bad chunk size throws', () => {
    expect(() => frames(0, data, 254)).toThrow(RangeError);
    expect(() => frames(0, data, 0)).toThrow(RangeError);
  });
});

describe('bad input is rejected', () => {
  const packed = fromHex(fixtures.command.packed);

  test('a flipped JSON byte fails the CRC', () => {
    const bad = packed.slice();
    bad[30]! ^= 1;
    expect(() => unpack(bad)).toThrow(/crc/);
  });

  test('truncated, and bad magic', () => {
    expect(() => unpack(packed.slice(0, 40))).toThrow(/truncated/);
    expect(() => unpack(packed.slice(1))).toThrow(/bad envelope/);
  });

  test('a notification shorter than its header, and recovery after it', () => {
    const r = new Reassembler();
    const [first, second] = fixtures.long.frames.map(fromHex);
    r.push(first!);
    expect(() => r.push(second!.slice(0, 100))).toThrow(/truncated notification/);
    expect(reassemble(fixtures.command.frames)).toEqual(packed);
  });
});

test('non-ASCII text survives pack and unpack', () => {
  const obj = { name: 'Grün ✓ 🔥' };
  expect(unpack(pack(obj))).toEqual(obj);
});

test('the capture fingerprint maps to this adapter', () => {
  const text = fingerprintString(
    [{ service: 'FFFF', chars: [{ uuid: 'FF01', props: ['write'] }, { uuid: 'FF02', props: ['read', 'notify'] }] }],
    'TM-WT10-3F2A',
    '0757',
  );
  expect(text).toBe('FFFF/FF01:write\nFFFF/FF02:read+notify\nname:TM-WT\nmfr:5707');
  expect(FINGERPRINTS[createHash('sha256').update(text).digest('hex')]).toBe('thermomaven-g1');
});
