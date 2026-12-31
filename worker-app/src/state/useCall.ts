import { useEffect, useRef, useState } from 'react';
import { Linking } from 'react-native';

import { isDemoMode } from '../services/apiConfig';

/** `ringing` is an incoming call that has not been answered; `calling` is one we make. */
export type CallStatus = 'ringing' | 'calling' | 'connecting' | 'connected';

/**
 * Real call: with the customer's number, the phone's own dialer makes the call
 * (`tel:`), which works in Expo Go. The connecting sequence is simulation and
 * only plays in EXPO_PUBLIC_DEMO_MODE=1. In-app VoIP would need a WebRTC
 * service; mute/speaker then pass to that service.
 */
const DEMO_ANSWER_MS = 3000;
const DEMO_CONNECT_MS = 1200;

/** One voice call. It starts with the screen and ends when the screen closes. */
export function useCall(incoming = false, phone?: string) {
  const [status, setStatus] = useState<CallStatus>(incoming ? 'ringing' : 'calling');
  const [seconds, setSeconds] = useState(0);
  const [muted, setMuted] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(false);
  const dialled = useRef(false);

  const dial = () => {
    if (!phone || dialled.current || isDemoMode()) return;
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
    if (status === 'connected') {
      const startedAt = Date.now();
      const timer = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 500);
      return () => clearInterval(timer);
    }
    if (!isDemoMode() && !phone) return; // No number from the server: stay on Calling.
    const timer = setTimeout(
      () => setStatus(status === 'calling' ? 'connecting' : 'connected'),
      isDemoMode() ? (status === 'calling' ? DEMO_ANSWER_MS : DEMO_CONNECT_MS) : 800,
    );
    return () => clearTimeout(timer);
  }, [status, phone]);

  return {
    status,
    seconds,
    muted,
    speakerOn,
    answer: () => {
      dial();
      setStatus('connecting');
    },
    toggleMute: () => setMuted((on) => !on),
    toggleSpeaker: () => setSpeakerOn((on) => !on),
  };
}
