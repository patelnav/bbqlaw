// Identify an unknown thermometer (spec §6). Nothing connects or writes before
// "Check compatibility". Recording stays reachable from every step.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import type { IdentifySession } from '../engine/identify';
import { fahrenheitToCelsius, tempUnit } from '../state/temperature';
import { font, useColors } from '../theme/tokens';
import { noMatchCopy } from './captureCopy';
import { PrimaryButton, SheetPage, card } from './components';

export function IdentifySheet({ session, deviceName, celsius, onMatched, onCapture, onClose }: {
  session: IdentifySession;
  deviceName: string;
  celsius: boolean;
  onMatched: (adapter: { id: string; name: string }) => void;
  onCapture: () => void;
  onClose: () => void;
}) {
  const c = useColors();
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const matched = useRef(onMatched);
  matched.current = onMatched;

  useEffect(() => () => void session.cancel(), [session]);
  useEffect(() => {
    if (state.phase === 'matched' && state.adapter) matched.current(state.adapter);
  }, [state.phase, state.adapter]);

  const body = { ...font.ui(15), color: c.fg2 };
  const headline = { ...font.display(24), color: c.fg1, textAlign: 'center' as const };
  const capture = (title: string, kind: 'primary' | 'bordered' | 'ghost') => (
    <PrimaryButton title={title} kind={kind} fullWidth onPress={onCapture} />
  );
  const noMatch = noMatchCopy(state.trials);
  const reading = state.readingF === null
    ? '—'
    : `${(celsius ? fahrenheitToCelsius(state.readingF) : state.readingF).toFixed(1)}${tempUnit(celsius)}`;

  const content = () => {
    switch (state.phase) {
      case 'intro':
        return (
          <>
            <Text style={body}>
              BBQlaw will connect and check whether this works like a thermometer it already knows. Only do this with your own thermometer.
            </Text>
            <PrimaryButton title="Check compatibility" fullWidth onPress={() => session.start()} />
            {capture('Record details instead', 'bordered')}
          </>
        );
      case 'confirm':
        return (
          <>
            <View style={[card(c), { alignItems: 'center', gap: 6, padding: 22 }]}>
              <Text style={{ ...font.ui(15, '600'), color: c.fg2 }}>It reads</Text>
              <Text style={{ ...font.display(64), fontVariant: ['tabular-nums'], color: c.ember }}>{reading}</Text>
              <Text style={{ ...font.ui(15, '600'), color: c.fg2 }}>now.</Text>
            </View>
            <Text style={[body, { textAlign: 'center' }]}>Does that match the thermometer's screen?</Text>
            <PrimaryButton title="Yes" fullWidth onPress={() => session.confirm(true)} />
            <PrimaryButton title="No" kind="bordered" fullWidth onPress={() => session.confirm(false)} />
          </>
        );
      case 'noMatch':
        return (
          <>
            <Text style={headline}>{noMatch.title}</Text>
            <Text style={[body, { textAlign: 'center' }]}>{noMatch.body}</Text>
            {capture('Record device details', 'primary')}
          </>
        );
      case 'error':
        return (
          <>
            <Text style={[body, { color: c.danger, textAlign: 'center' }]}>{state.error}</Text>
            <PrimaryButton title="Try again" fullWidth onPress={() => session.start()} />
            {capture('Record details instead', 'bordered')}
          </>
        );
      default: {
        const docked = state.phase === 'docked';
        return (
          <>
            <View style={[card(c), { alignItems: 'center', gap: 12, padding: 24 }]}>
              <ActivityIndicator size="large" color={c.ember} />
              <Text style={headline}>
                {docked ? 'Take the probe out of the base' : state.adapter ? `Trying ${state.adapter.name}…` : 'Connecting…'}
              </Text>
              {state.adapter && !docked ? (
                <Text style={{ ...font.mono(13), color: c.fg3 }}>Checking {state.trial} of {state.trials}</Text>
              ) : null}
            </View>
            <Text style={[body, { textAlign: 'center' }]}>
              {docked ? 'BBQlaw needs a live temperature to check.' : 'Each check takes up to 30 seconds. Keep the thermometer nearby.'}
            </Text>
            {capture('Record details instead', 'ghost')}
          </>
        );
      }
    }
  };

  return (
    <SheetPage title="Set up this thermometer" closeLabel="Close" onClose={onClose}>
      <Text style={{ ...font.ui(13, '600'), color: c.fg3, paddingBottom: 12 }}>{deviceName}</Text>
      <View style={{ gap: 14 }}>{content()}</View>
    </SheetPage>
  );
}
