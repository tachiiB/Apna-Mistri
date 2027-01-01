import { isRunningInExpoGo } from 'expo';
import { router, usePathname } from 'expo-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, Keyboard, Linking, NativeModules } from 'react-native';

import { CallClient, type View } from './client';

export type { CallStatus } from './client';

// One signed-in app owns one call socket. Never load native WebRTC in Expo Go.
let client: CallClient | undefined;
function nativeClient(api: string) {
  if (isRunningInExpoGo() || !NativeModules.WebRTCModule || !NativeModules.InCallManager) return;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const rtc = require('react-native-webrtc') as typeof import('react-native-webrtc');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const route = require('react-native-incall-manager').default as typeof import('react-native-incall-manager').default;
  const url = api.replace(/^http/, 'ws') + '/ws/calls';
  // React Native supports headers on the WebSocket constructor. Keep JWTs out of URLs.
  const Socket = WebSocket as unknown as new (url: string, protocols: string[],
    options: { headers: { Authorization: string } }) => WebSocket;
  return new CallClient(
    token => new Socket(url, [], { headers: { Authorization: 'Bearer ' + token } }),
    {
      permission: () => rtc.permissions.request({ name: 'microphone' }),
      microphone: () => rtc.mediaDevices.getUserMedia({ audio: true, video: false }),
      peer: iceServers => new rtc.RTCPeerConnection({ iceServers }),
      route,
    },
  );
}

export function useCallConnection(api: string, token: string | null,
  localBooking: (serverId: string) => string | null) {
  const path = usePathname();
  useLayoutEffect(() => {
    if (!token) {
      client?.stop();
      client = undefined;
      return;
    }
    client ??= nativeClient(api);
    client?.authenticate(token);
  }, [api, token]);
  useLayoutEffect(() => {
    if (!client) return;
    client.incoming = serverId => {
      if (AppState.currentState !== 'active' || path.startsWith('/call/')) return false;
      const id = localBooking(serverId);
      if (!id) return false;
      Keyboard.dismiss();
      router.push({ pathname: '/call/[id]', params: { id, incoming: '1' } });
      return true;
    };
  });
  useLayoutEffect(() => () => {
    client?.stop();
    client = undefined;
  }, []);
}

export function useVoiceCall(bookingId: string | null, incoming: boolean, phone: string | undefined,
  demo: boolean, goBack: () => void) {
  const [view, setView] = useState<View>({
    status: incoming ? 'ringing' : 'calling', muted: false, speakerOn: false, started: 0,
  });
  const [seconds, setSeconds] = useState(0);
  const number = useRef(phone);
  useLayoutEffect(() => { number.current = phone; }, [phone]);

  useEffect(() => {
    if (demo || !bookingId) return;
    const session = client;
    const changed = (state: View | null) => state ? setView({ ...state }) : goBack();
    // Defer the side effect until the route survives Strict Mode's setup/cleanup cycle.
    const start = setTimeout(() => {
      const fallback = () => {
        if (number.current) void Linking.openURL('tel:' + number.current).catch(() => {});
        goBack();
      };
      if (!session) return incoming ? goBack() : fallback();
      if (session.changed) return goBack();
      session.changed = changed;
      if (incoming) changed(session.ringing(bookingId));
      else void session.dial(bookingId, fallback);
    }, 0);
    return () => {
      clearTimeout(start);
      if (session?.changed === changed) {
        session.changed = undefined;
        session.end();
      }
    };
  }, [bookingId, demo, goBack, incoming]);

  useEffect(() => {
    if (!demo || view.status === 'connected' || view.status === 'ringing') return;
    const calling = view.status === 'calling';
    const timer = setTimeout(() => setView(v => ({ ...v,
      status: calling ? 'connecting' : 'connected', started: calling ? 0 : Date.now(),
    })), calling ? 3000 : 1200);
    return () => clearTimeout(timer);
  }, [demo, view.status]);

  useEffect(() => {
    if (!view.started) return;
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - view.started) / 1000)), 500);
    return () => clearInterval(timer);
  }, [view.started]);

  return {
    ...view, seconds,
    end: () => demo || !client?.changed ? goBack() : client.end(),
    answer: () => demo ? setView(v => ({ ...v, status: 'connecting' })) : void client?.answer(),
    toggleMute: () => demo ? setView(v => ({ ...v, muted: !v.muted })) : client?.toggleMute(),
    toggleSpeaker: () => demo ? setView(v => ({ ...v, speakerOn: !v.speakerOn })) : client?.toggleSpeaker(),
  };
}
