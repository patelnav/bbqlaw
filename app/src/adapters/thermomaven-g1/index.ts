// ThermoMaven G1 handset (WT10): up to 4 probes, over Espressif BluFi on service FFFF.
//   FF01  commands (write with response): BluFi frames holding an AA AA envelope of JSON
//   FF02  replies and status reports (notify)
//
// The protocol comes from searly (https://github.com/RoryDotGG/searly, MIT, Rory Durrant);
// see ./protocol.ts and its docs/PROTOCOL.md. Flow on every connection:
//   1. get-version frames until the G1 accepts our frame counter (it keeps counting across links)
//   2. BT:apply:trust "direct" with the stored userId + deviceId (no button)
//   3. when that fails or nothing is stored: "pair". The user docks a probe and presses OK on the
//      handset within 30 s. Then BT:Pair:Result commits the new deviceId.
//   4. the G1 pushes WT10:status:report every 2 s (10 s when all probes are docked)
// Temperatures arrive in tenths of a degree Fahrenheit.
import type { AdapterDef, AdapterHost } from '../../engine/types';
import { CHUNK, ERROR, GET_VERSION, Reassembler, VERSION, frames, pack, unpack } from './protocol';

const CHAR = 'FF01';
const MODEL = 'WT10';
const SYNC_WAIT_MS = 1000; // no reply to get-version: assume the frame was accepted [searly]
const DIRECT_WAIT_MS = 10000; // our own limit: then try pairing
const PAIR_WAIT_MS = 30000; // the G1 gives the user 30 s to press OK

export const WAIT_REASON = 'Dock the probe, then press OK on your ThermoMaven';
export const TIMEOUT_REASON = 'Pairing timed out. Dock the probe and try again.';

interface Receipt {
  cmdId: string;
  executeResult?: string;
  cmdError?: number;
}

type Stage = 'sync' | 'trust' | 'pair' | 'commit' | 'ready' | 'failed';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function create(host: AdapterHost) {
  const rx = new Reassembler();
  let stage: Stage = 'sync';
  let seq = 0; // next BluFi frame number
  let syncSeq = 0;
  let syncTry = 0;
  let cmdSeqNo = 0;
  let waitId = 0; // a timer only counts if no newer wait started
  let synced = false;
  let loaded = false;
  let userId: string | null = null;
  let deviceId: string | null = null;
  let pending: { cmdId: string; handle: (r: Receipt) => void } | null = null;

  const digits = (n: number): string => {
    let out = String(1 + Math.floor(host.random() * 9));
    while (out.length < n) out += String(Math.floor(host.random() * 10));
    return out;
  };
  const hex32 = (): string => {
    let out = '';
    while (out.length < 32) out += Math.floor(host.random() * 16).toString(16);
    return out;
  };

  function fail(reason: string) {
    stage = 'failed';
    pending = null;
    waitId++;
    host.status('failed', reason);
  }

  function wait(ms: number, fn: () => void) {
    const mine = ++waitId;
    host.after(ms, () => {
      if (mine === waitId) fn();
    });
  }

  function send(cmdType: string, cmdData: unknown, envelopeDeviceId: string, handle: (r: Receipt) => void) {
    cmdSeqNo += 1;
    const now = host.nowMs();
    const cmdId = hex32();
    const out = frames(seq, pack({
      cmdId,
      cmdSeqNo,
      cmdType,
      cmdData,
      deviceId: envelopeDeviceId,
      deviceType: MODEL,
      protocol: 'BT',
      serverTime: now,
      serverTimeSecond: Math.floor(now / 1000),
    }), CHUNK);
    seq = out.seq & 0xff;
    pending = { cmdId, handle };
    for (const frame of out.frames) host.writeWithResponse(CHAR, frame);
  }

  const trustData = (mode: 'pair' | 'direct') => ({
    userId,
    deviceModel: 'BBQlaw',
    mode,
    lengthUnit: 'cm',
    temperatureUnit: 'F',
    weightUnit: 'g',
  });

  // 1. frame counter

  function probeSeq() {
    const attempt = ++syncTry;
    host.writeWithResponse(CHAR, [GET_VERSION, 0, syncSeq, 0]);
    host.after(SYNC_WAIT_MS, () => {
      if (stage === 'sync' && !synced && attempt === syncTry) accepted();
    });
  }

  function accepted() {
    synced = true;
    seq = (syncSeq + 1) & 0xff;
    next();
  }

  function onSyncFrame(type: number) {
    if (stage !== 'sync' || synced) return;
    if (type === VERSION) return accepted();
    syncSeq += 1;
    if (syncSeq > 255) return fail('ThermoMaven did not accept our frames');
    probeSeq();
  }

  // 2. trust

  function next() {
    if (stage !== 'sync' || !synced || !loaded) return;
    stage = 'trust';
    if (userId !== null && deviceId !== null) tryDirect(userId, deviceId);
    else startPair();
  }

  function tryDirect(_user: string, device: string) {
    host.log('trust: direct');
    send('BT:apply:trust', trustData('direct'), device, (r) => {
      if (r.cmdError === 10) return;
      if (r.executeResult === 'success') ready();
      else startPair();
    });
    wait(DIRECT_WAIT_MS, startPair);
  }

  function startPair() {
    if (stage !== 'trust') return;
    stage = 'pair';
    host.log('trust: pair');
    host.status('waiting', WAIT_REASON);
    const begin = () =>
      send('BT:apply:trust', trustData('pair'), '', (r) => {
        if (r.cmdError === 10) return; // the G1 waits for OK
        if (r.executeResult === 'success') commit();
        else fail(TIMEOUT_REASON);
      });
    if (userId === null) {
      userId = digits(18);
      const mine = userId;
      void host.storage.set('userId', mine).then(begin);
    } else {
      begin();
    }
    wait(PAIR_WAIT_MS, () => fail(TIMEOUT_REASON));
  }

  function commit() {
    stage = 'commit';
    const device = digits(18);
    send('BT:Pair:Result', { result: 'success' }, device, (r) => {
      if (r.executeResult !== 'success') return fail('ThermoMaven pairing failed. Try again.');
      deviceId = device;
      void host.storage.set('deviceId', device).then(ready);
    });
    wait(DIRECT_WAIT_MS, () => fail('ThermoMaven pairing failed. Try again.'));
  }

  function ready() {
    if (stage === 'ready' || stage === 'failed') return;
    stage = 'ready';
    pending = null;
    waitId++;
    host.status('ready');
  }

  // 3. status reports

  function onReport(data: Record<string, unknown>) {
    if (typeof data.batteryValue === 'number') host.battery({ base: data.batteryValue });
    if (!Array.isArray(data.probes)) return;
    for (const p of data.probes) {
      if (!isObject(p) || typeof p.probeColor !== 'string' || !p.probeColor.startsWith('probe')) continue;
      const channel = Number(p.probeColor.slice(5)) - 1;
      if (!Number.isInteger(channel) || channel < 0 || channel > 3) continue;
      if (typeof p.curTemperature === 'number') {
        host.reading(channel, {
          state: 'live',
          foodF: p.curTemperature / 10,
          ...(typeof p.curAmbientTemperature === 'number' ? { ambientF: p.curAmbientTemperature / 10 } : {}),
        });
      } else if (p.cookingState === 'charged' || p.cookingState === 'charging') {
        host.reading(channel, { state: 'docked' });
      } else {
        host.reading(channel, { state: 'none' });
      }
      if (typeof p.batteryValue === 'number') host.battery({ probe: p.batteryValue, channel });
    }
  }

  function onMessage(msg: unknown) {
    if (!isObject(msg) || typeof msg.cmdType !== 'string') return;
    const data = isObject(msg.cmdData) ? msg.cmdData : {};
    if (msg.cmdType === 'device:cmd:receipt') {
      if (pending && data.cmdId === pending.cmdId) pending.handle(data as unknown as Receipt);
    } else if (msg.cmdType.endsWith(':status:report') && stage === 'ready') {
      onReport(data);
    }
  }

  return {
    onReady() {
      host.status('authenticating');
      Promise.all([host.storage.get('userId'), host.storage.get('deviceId')]).then(([u, d]) => {
        userId = u;
        deviceId = d;
        loaded = true;
        next();
      });
      probeSeq();
    },
    onNotify(char: string, bytes: number[]) {
      if (char !== 'FF02' || bytes.length === 0) return;
      const type = bytes[0]!;
      if (type === VERSION || type === ERROR) {
        if (stage !== 'sync') host.log(`frame ${type.toString(16)} after sync`);
        return onSyncFrame(type);
      }
      try {
        const payload = rx.push(bytes);
        if (payload) onMessage(unpack(payload));
      } catch (error) {
        host.log(`dropped frame: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

export const adapter: AdapterDef = {
  id: 'thermomaven-g1',
  name: 'ThermoMaven G1',
  family: 'thermomaven-blufi',
  verified: true,
  match: [{ namePrefix: 'TM-WT10' }, { service: 'FFFF', manufacturerId: 0x5707 }],
  signature: { service: 'FFFF', chars: ['FF01', 'FF02'] },
  trialSafe: true,
  gatt: { notify: ['FFFF/FF02'], read: [], write: ['FFFF/FF01'] },
  channels: 4,
  capabilities: ['food', 'ambient', 'battery', 'docked'],
  create,
};
