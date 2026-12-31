import { useEffect, useRef, useState } from 'react';
import { Linking } from 'react-native';

import { isDemoMode } from '../services/demoMode';

/** `ringing` is an incoming call that has not been answered; `calling` is one we make. */
export type CallStatus = 'ringing' | 'calling' | 'connecting' | 'connected';

/**
 * Real call: with the worker's number, the phone's own dialer makes the call
 * (`tel:`), which works in Expo Go. The connecting sequence is simulated only
 * in explicit demo mode (EXPO_PUBLIC_DEMO_MODE=1); otherwise a call with no
 * number simply stays unconnected instead of faking an answer. In-app VoIP
 * needs the worker app + a WebRTC service; mute/speaker then pass to it.
 */
const DEMO_ANSWER_MS = 3000;
const DEMO_CONNECT_MS = 1200;

/** One voice call. It starts with the screen and ends when the screen closes. */
export function useCall(incoming = false, phone?: string) {
  // With a real number the call is handed to the phone dialer at once.
  const [status, setStatus] = useState<CallStatus>(
    incoming ? 'ringing' : phone && !isDemoMode() ? 'connected' : 'calling',
  );
  const [seconds, setSeconds] = useState(0);
  const [muted, setMuted] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(false);
  const dialled = useRef(false);

  const dial = () => {
    if (!phone || dialled.current) return;
    dialled.current = true;
    Linking.openURL(`tel:${phone}`).catch(() => {});
  };

  useEffect(() => {
    if (!incoming) dial();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Rings until it is answered or declined.
    if (status === 'ringing') return;
    // No demo mode: no simulated connecting sequence. A call with no number
    // stays in 'calling' rather than inventing an answer.
    if (!isDemoMode() && status !== 'connected') return;
    if (status === 'connected') {
      const startedAt = Date.now();
      const timer = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 500);
      return () => clearInterval(timer);
    }
    const timer = setTimeout(
      () => setStatus(status === 'calling' ? 'connecting' : 'connected'),
      status === 'calling' ? DEMO_ANSWER_MS : DEMO_CONNECT_MS,
    );
    return () => clearTimeout(timer);
  }, [status]);

  return {
    status,
    seconds,
    muted,
    speakerOn,
    answer: () => {
      dial();
      setStatus(phone && !isDemoMode() ? 'connected' : 'connecting');
    },
    toggleMute: () => setMuted((on) => !on),
    toggleSpeaker: () => setSpeakerOn((on) => !on),
  };
}
