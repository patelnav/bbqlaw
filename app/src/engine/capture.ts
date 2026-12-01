// Passive capture (adapter-engine.md §10, adapted by spec §7). It never writes.
import type { BleTransport, CharProp, DiscoveredService } from './ble';
import { fingerprintString, type Sha256 } from './fingerprint';
import { toHex } from './hex';
import { systemClock, type Clock } from './host';
import { canonicalUUID } from './uuid';

export const CAPTURE_SECONDS = 60;
export const EVENT_CAP = 5000;
export const CONNECT_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 5000; // a characteristic that never answers must not stop the capture
const REDACTED_CHARS = new Set(['2A23', '2A25']); // System ID, Serial Number

export type CaptureEnd = 'timer' | 'stop' | 'disconnect' | 'dismissed' | 'background';

export interface CaptureAdvertisement {
  name: string | null;
  rssi: number;
  services: string[];
  manufacturerData: string | null;
  serviceData: Record<string, string>;
}

export interface CaptureCharacteristic {
  uuid: string;
  props: CharProp[];
  readValue: string | null;
  readError: string | null;
}

export interface CaptureDocument {
  bbqlawCapture: 2;
  app: string;
  ota: string;
  ios: string;
  endedBy: CaptureEnd;
  fingerprint: { string: string; hash: string };
  advertisement: CaptureAdvertisement;
  services: { uuid: string; characteristics: CaptureCharacteristic[] }[];
  events: { t: number; service: string; char: string; hex: string }[];
  identifyAttempts: unknown[]; // trials from identify, when it ran first
}

export type CaptureFailReason = 'bluetoothOff' | 'unreachable' | 'dropped' | 'noServices';
export type CaptureOutcome = 'rich' | 'quiet' | 'noServices' | 'unreachable' | 'dropped' | 'bluetoothOff';

export interface CaptureSnapshot {
  phase: 'intro' | 'recording' | 'finishing' | 'done';
  step: 'connecting' | 'reading' | 'listening';
  secondsLeft: number;
  packets: number;
  connected: boolean;
  /** Services found on the device. The device layout was read when this is above 0. */
  servicesCount: number;
  /** Readable characteristics that answered. */
  readsCount: number;
  /** Characteristics that now send updates. */
  notifyingCount: number;
  failReason: CaptureFailReason | null;
  result: { document: CaptureDocument; fileName: string } | null;
}

/**
 * Success means the device connected and its layout was read. Live updates are a bonus.
 * Pure: the sheet and the tests use it.
 */
export function captureOutcome(s: Pick<CaptureSnapshot, 'connected' | 'servicesCount' | 'packets' | 'failReason'>): CaptureOutcome {
  if (s.servicesCount > 0) return s.packets > 0 ? 'rich' : 'quiet';
  if (s.failReason) return s.failReason;
  return s.connected ? 'noServices' : 'unreachable';
}

export interface CaptureInfo {
  app: string;
  ota: string;
  ios: string;
}

/** Keeps ASCII letters, digits, `-` and `_`. */
export function captureFileName(name: string | null, at: Date): string {
  const allowed = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';
  const safe = [...(name ?? '')].filter((c) => allowed.includes(c)).join('').slice(0, 32) || 'device';
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}`;
  return `bbqlaw-capture-${safe}-${stamp}.json`;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class CaptureSession {
  private snapshot: CaptureSnapshot = {
    phase: 'intro', step: 'connecting', secondsLeft: CAPTURE_SECONDS, packets: 0, connected: false,
    servicesCount: 0, readsCount: 0, notifyingCount: 0, failReason: null, result: null,
  };
  private listeners = new Set<() => void>();
  private discovered: DiscoveredService[] = [];
  private services: CaptureDocument['services'] = [];
  private events: CaptureDocument['events'] = [];
  private startedAt = 0;
  private cancelTick: (() => void) | null = null;
  private cancelConnectTimer: (() => void) | null = null;
  private cleanups: (() => void)[] = [];

  constructor(
    private ble: BleTransport,
    private deviceId: string,
    private advertisement: CaptureAdvertisement,
    private claim: (deviceId: string) => () => void,
    private info: CaptureInfo,
    private sha256: Sha256,
    private clock: Clock = systemClock,
    private identifyAttempts: readonly unknown[] = [],
  ) {}

  getSnapshot = (): CaptureSnapshot => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  start() {
    if (this.snapshot.phase !== 'intro') return;
    this.startedAt = this.clock.now();
    this.set({ phase: 'recording' });
    const mine = (id: string) => id === this.deviceId;
    this.cleanups = [
      this.claim(this.deviceId),
      this.ble.on('connected', (e) => {
        if (!mine(e.id) || !this.recording) return;
        this.cancelConnectTimer?.();
        this.set({ connected: true, step: 'reading' });
        this.record().catch((error) => console.warn('capture:', error));
      }),
      this.ble.on('disconnected', (e) => {
        if (mine(e.id)) void this.lost(this.snapshot.connected ? 'dropped' : 'unreachable');
      }),
      this.ble.on('failedToConnect', (e) => {
        if (mine(e.id)) void this.lost('unreachable');
      }),
      this.ble.on('state', (e) => {
        if (e.state !== 'poweredOn') void this.lost('bluetoothOff');
      }),
      this.ble.on('value', (e) => {
        if (mine(e.id)) this.addEvent(e.service, e.char, e.bytes);
      }),
    ];
    this.tick();
    this.ble.state().then(
      (state) => {
        if (!this.recording) return;
        if (state !== 'poweredOn') return void this.lost('bluetoothOff');
        this.cancelConnectTimer = this.clock.schedule(CONNECT_TIMEOUT_MS, () => void this.lost('unreachable'));
        this.ble.connect(this.deviceId).catch(() => void this.lost('unreachable'));
      },
      () => void this.lost('unreachable'),
    );
  }

  /** The link ended. Once the layout is read this is a normal end; before that it is a failure. */
  private lost(reason: CaptureFailReason): Promise<void> {
    return this.snapshot.servicesCount > 0 ? this.end('disconnect') : this.end('disconnect', reason);
  }

  /** Ends the recording once. Does nothing before `start()` or after the first end. */
  async end(endedBy: CaptureEnd, failReason: CaptureFailReason | null = null): Promise<void> {
    if (this.snapshot.phase !== 'recording') return;
    this.set({ phase: 'finishing', failReason });
    this.cancelTick?.();
    this.cancelConnectTimer?.();
    // Stop listening and release the device only after the cancel is queued.
    const cancelled = this.ble.cancel(this.deviceId).catch(() => undefined);
    for (const cleanup of this.cleanups.slice(1)) cleanup();
    const fingerprint = fingerprintString(this.discovered, this.advertisement.name, this.advertisement.manufacturerData);
    const hash = await this.sha256(fingerprint);
    await cancelled;
    this.cleanups[0]?.();
    this.cleanups = [];
    // A device that never connected or dropped early has nothing worth saving.
    if (failReason && failReason !== 'noServices') return this.set({ phase: 'done' });
    const document: CaptureDocument = {
      bbqlawCapture: 2,
      ...this.info,
      endedBy,
      fingerprint: { string: fingerprint, hash },
      advertisement: this.advertisement,
      services: this.services,
      events: this.events,
      identifyAttempts: [...this.identifyAttempts],
    };
    const fileName = captureFileName(this.advertisement.name, new Date(this.clock.now()));
    this.set({ phase: 'done', result: { document, fileName } });
  }

  private tick() {
    this.cancelTick = this.clock.schedule(1000, () => {
      const secondsLeft = Math.max(0, CAPTURE_SECONDS - Math.round((this.clock.now() - this.startedAt) / 1000));
      this.set({ secondsLeft });
      if (secondsLeft === 0) void this.end('timer');
      else this.tick();
    });
  }

  private get recording() {
    return this.snapshot.phase === 'recording';
  }

  private async record() {
    try {
      this.discovered = await this.ble.discover(this.deviceId);
    } catch (error) {
      if (this.recording && this.snapshot.servicesCount === 0) void this.end('stop', 'noServices');
      else if (this.recording) console.warn('capture:', errorText(error));
      return;
    }
    if (!this.recording) return;
    if (this.discovered.length === 0) return void this.end('stop', 'noServices');
    this.set({ servicesCount: this.discovered.length });
    this.services = this.discovered.map((s) => ({
      uuid: s.service,
      characteristics: s.chars.map((c) => ({ uuid: c.uuid, props: c.props, readValue: null, readError: null })),
    }));
    const all = this.services.flatMap((s) => s.characteristics.map((c) => ({ service: s.uuid, c })));
    // Read each readable characteristic before any subscription.
    for (const { service, c } of all) {
      if (!c.props.includes('read')) continue;
      if (!this.recording) return;
      try {
        const bytes = await this.withTimeout(this.ble.read(this.deviceId, service, c.uuid));
        c.readValue = this.isRedacted(c.uuid) ? 'redacted' : toHex(bytes);
        this.set({ readsCount: this.snapshot.readsCount + 1 });
      } catch (error) {
        c.readError = errorText(error);
      }
    }
    for (const { service, c } of all) {
      if (!c.props.includes('notify') && !c.props.includes('indicate')) continue;
      if (!this.recording) return;
      await this.withTimeout(this.ble.setNotify(this.deviceId, service, c.uuid, true)).then(
        () => this.set({ notifyingCount: this.snapshot.notifyingCount + 1 }),
        (error) => console.warn(`capture: subscribe ${c.uuid}:`, errorText(error)),
      );
    }
    if (!this.recording) return;
    this.set({ step: 'listening' });
    // Nothing can send updates, so waiting out the timer would add nothing.
    if (this.snapshot.notifyingCount === 0) void this.end('stop');
  }

  private withTimeout<T>(work: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = this.clock.schedule(READ_TIMEOUT_MS, () => reject(new Error('timeout')));
      work.then(resolve, reject).finally(cancel);
    });
  }

  private isRedacted(char: string) {
    return REDACTED_CHARS.has(canonicalUUID(char) ?? '');
  }

  private addEvent(service: string, char: string, bytes: number[]) {
    if (!this.recording || this.events.length >= EVENT_CAP) return;
    this.events.push({
      t: Math.max(0, Math.round(this.clock.now() - this.startedAt)),
      service,
      char,
      hex: this.isRedacted(char) ? 'redacted' : toHex(bytes),
    });
    this.set({ packets: this.events.length });
  }

  private set(patch: Partial<CaptureSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }
}
