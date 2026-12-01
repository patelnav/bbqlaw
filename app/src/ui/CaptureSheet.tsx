// Record a thermometer's details and opt-in upload (adapter-engine.md §10, spec §7).
// Nothing leaves the phone without a tap. A quiet thermometer still counts as a success.
import * as Clipboard from 'expo-clipboard';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, AppState, Text, View } from 'react-native';
import { captureOutcome, type CaptureDocument, type CaptureSession, type CaptureSnapshot } from '../engine/capture';
import { font, useColors, type Colors } from '../theme/tokens';
import { EARLY_DISCONNECT_NOTE, QUIET_HINT, QUIET_RESULT, uploadErrorMessage } from './captureCopy';
import { PrimaryButton, SheetPage, card } from './components';
import { Icon } from './icons';

export const UNSUPPORTED_COPY = "BBQlaw can't read this thermometer yet.";

type Row = { label: string; state: 'done' | 'active' | 'pending' | 'failed' };

function rows(s: CaptureSnapshot): Row[] {
  const failed = s.phase === 'done' && s.servicesCount === 0;
  const finished = s.phase === 'done' || s.phase === 'finishing';
  const step = (n: number): Row['state'] => {
    const at = { connecting: 1, reading: 2, listening: 3 }[s.step];
    if (failed && at === n) return 'failed';
    if (at > n) return 'done';
    return at === n && !finished ? 'active' : at === n ? 'done' : 'pending';
  };
  const connect = step(1);
  const read = step(2);
  const listen = step(3);
  const detail = s.readsCount > 0 ? `Layout and ${s.readsCount} details read` : 'Layout saved';
  return [
    { label: 'Thermometer found', state: 'done' },
    {
      label: connect === 'active' ? 'Connecting to thermometer…' : connect === 'failed' ? "Couldn't connect" : 'Connected',
      state: connect,
    },
    {
      label: read === 'active' ? 'Reading device details…' : read === 'failed' ? "Couldn't read details" : read === 'done' ? `Device details saved. ${detail}` : 'Read device details',
      state: read,
    },
    {
      label: listen === 'active'
        ? `Listening for live updates · ${s.secondsLeft}s`
        : listen === 'done'
          ? s.packets > 0 ? `Received ${s.packets} live updates` : 'Checked for live updates (stayed quiet)'
          : 'Listen for live updates',
      state: listen,
    },
  ];
}

function Checklist({ items, c }: { items: Row[]; c: Colors }) {
  return (
    <View style={[card(c), { padding: 16, gap: 12 }]}>
      {items.map((row, i) => (
        <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <View style={{ width: 20, alignItems: 'center' }}>
            {row.state === 'done' ? <Icon name="sealCheck" size={20} color={c.ember} />
              : row.state === 'failed' ? <Icon name="warning" size={20} color={c.warning} />
              : row.state === 'active' ? <ActivityIndicator size="small" color={c.ember} />
              : <View style={{ width: 14, height: 14, borderRadius: 7, borderWidth: 1.5, borderColor: c.lineStrong }} />}
          </View>
          <Text style={{ ...font.ui(15, row.state === 'active' ? '600' : '400'), color: row.state === 'pending' ? c.fg3 : c.fg1, flex: 1 }}>
            {row.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

export function CaptureSheet({ session, deviceName, unreadable, autoStart = false, onUpload, onUploaded, onShare, onRetry, onClose }: {
  session: CaptureSession;
  deviceName: string;
  /** Opened because a matched device did not fit its adapter. */
  unreadable: boolean;
  /** Starts at once, for "Try again". */
  autoStart?: boolean;
  onUpload: (document: CaptureDocument) => Promise<string>;
  /** Called after a successful upload. */
  onUploaded?: (document: CaptureDocument) => void;
  onShare: (document: CaptureDocument, fileName: string) => Promise<void>;
  onRetry: () => void;
  onClose: () => void;
}) {
  const c = useColors();
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [sending, setSending] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (autoStart) session.start();
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'background') void session.end('background');
    });
    return () => {
      subscription.remove();
      void session.end('dismissed');
    };
  }, [session, autoStart]);

  const body = { ...font.ui(15), color: c.fg2 };
  const small = { ...font.ui(13), color: c.fg3, textAlign: 'center' as const };
  const headline = { ...font.display(24), color: c.fg1, textAlign: 'center' as const };
  const result = state.result;
  const outcome = captureOutcome(state);
  const send = (document: CaptureDocument) => {
    setSending(true);
    setError(null);
    onUpload(document)
      .then((next) => {
        setCode(next);
        onUploaded?.(document);
      }, (e) => setError(uploadErrorMessage(e)))
      .finally(() => setSending(false));
  };

  const failureView = (title: string, text: string) => (
    <View style={{ gap: 14 }}>
      <Checklist items={rows(state)} c={c} />
      <Text style={headline}>{title}</Text>
      <Text style={[body, { textAlign: 'center' }]}>{text}</Text>
      <PrimaryButton title="Try again" fullWidth onPress={onRetry} />
      <PrimaryButton title="Close" kind="ghost" fullWidth onPress={onClose} />
    </View>
  );

  const content = () => {
    if (state.phase === 'intro') {
      return (
        <View style={{ gap: 16 }}>
          {unreadable ? <Text style={{ ...font.ui(17, '700'), color: c.fg1 }}>{UNSUPPORTED_COPY}</Text> : null}
          <Text style={body}>
            {unreadable ? '' : "BBQlaw doesn't support this thermometer yet. "}
            BBQlaw will connect for up to 60 seconds to read its Bluetooth details. It only listens and never changes your thermometer.
          </Text>
          <PrimaryButton title="Start recording" fullWidth onPress={() => session.start()} />
        </View>
      );
    }
    if (state.phase !== 'done') {
      const listening = state.step === 'listening';
      return (
        <View style={{ gap: 16, alignItems: 'stretch' }}>
          <Checklist items={rows(state)} c={c} />
          <Text style={body}>
            {state.step === 'connecting' ? 'Keep it powered on and nearby.'
              : state.step === 'reading' ? 'Reading Bluetooth layout and basic info.'
              : state.packets > 0 ? `Receiving live updates (${state.packets} so far).` : QUIET_HINT}
          </Text>
          {listening ? (
            <>
              <Text style={small}>Optional: warm the probe in your hand or press a button on the base.</Text>
              <PrimaryButton title="Finish now" kind="bordered" fullWidth onPress={() => void session.end('stop')} />
            </>
          ) : null}
        </View>
      );
    }
    if (outcome === 'bluetoothOff') {
      return (
        <View style={{ gap: 14 }}>
          <Text style={headline}>Bluetooth is off</Text>
          <Text style={[body, { textAlign: 'center' }]}>Turn on Bluetooth in iPhone Settings or Control Center, then try again.</Text>
          <PrimaryButton title="Try again" fullWidth onPress={onRetry} />
          <PrimaryButton title="Close" kind="ghost" fullWidth onPress={onClose} />
        </View>
      );
    }
    if (outcome === 'unreachable') {
      return failureView(
        "Couldn't reach thermometer",
        "Make sure it's powered on, awake, not connected to another app, and near your phone.",
      );
    }
    if (outcome === 'dropped') {
      return failureView(
        'Connection dropped early',
        'BBQlaw connected briefly, then lost the thermometer before reading its details. Move closer and try again.',
      );
    }
    if (!result) return null;
    const limited = outcome === 'noServices';
    const sent = code !== null;
    return (
      <View style={{ gap: 12 }}>
        {sent ? (
          <View style={[card(c), { alignItems: 'center', gap: 8, padding: 18 }]}>
            <Icon name="sealCheck" size={28} color={c.ember} />
            <Text style={{ ...font.display(26), color: c.fg1 }}>Sent to BBQlaw</Text>
            <Text style={{ ...font.ui(13, '600'), color: c.fg3 }}>Reference code</Text>
            <Text selectable style={{ ...font.mono(18, '700'), color: c.ember }}>{code}</Text>
            <PrimaryButton title={copied ? 'Copied' : 'Copy'} kind="bordered" onPress={() => {
              Clipboard.setStringAsync(code).then(() => setCopied(true), () => undefined);
            }} />
            <Text style={small}>
              We'll use this to add support. Later, open Settings and tap Update library to get new thermometer support.
            </Text>
          </View>
        ) : (
          <>
            <Checklist items={rows(state)} c={c} />
            <View style={[card(c), { alignItems: 'center', gap: 6, padding: 18 }]}>
              <Text style={headline}>{limited ? 'Limited info found' : outcome === 'rich' ? 'Details and readings ready' : 'Device details ready'}</Text>
              <Text style={[body, { textAlign: 'center' }]}>
                {limited
                  ? "BBQlaw connected, but this thermometer didn't share its layout. Try again, or send its basic Bluetooth info anyway."
                  : outcome === 'quiet' ? QUIET_RESULT : 'We got its details and live readings.'}
              </Text>
              {!limited && result.document.endedBy === 'disconnect' ? <Text style={small}>{EARLY_DISCONNECT_NOTE}</Text> : null}
            </View>
            {limited ? <PrimaryButton title="Try again" fullWidth onPress={onRetry} /> : null}
            <PrimaryButton title={limited ? 'Send basic info' : 'Send to BBQlaw'} kind={limited ? 'bordered' : 'primary'} fullWidth busy={sending}
              onPress={() => send(result.document)} />
            <Text style={small}>
              Sends this thermometer's Bluetooth name, layout, and any readings to BBQlaw. No account or location. Deleted after 90 days.
            </Text>
          </>
        )}
        {error ? <Text style={{ ...small, color: c.danger }}>{error}</Text> : null}
        <PrimaryButton title="Share file" kind="bordered" fullWidth onPress={() => {
          onShare(result.document, result.fileName).catch(() => setError("Couldn't share the file. Try again."));
        }} />
        <PrimaryButton title="Done" kind="ghost" fullWidth onPress={onClose} />
      </View>
    );
  };

  return (
    <SheetPage title="Help add this thermometer" closeLabel={state.phase === 'recording' ? 'Cancel' : 'Close'} onClose={onClose}>
      <Text style={{ ...font.ui(13, '600'), color: c.fg3, paddingBottom: 12 }}>{deviceName}</Text>
      {content()}
    </SheetPage>
  );
}
