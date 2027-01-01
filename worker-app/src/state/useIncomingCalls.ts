import { useCallConnection } from '@apna-mistri/calls';
import { router, usePathname } from 'expo-router';
import { useEffect, useEffectEvent, useRef } from 'react';
import { Keyboard } from 'react-native';

import { getApiBaseUrl, isDemoMode } from '../services/apiConfig';
import { useAuth } from './AuthProvider';
import { useWorker } from './WorkerProvider';

/**
 * BACKEND(calls), demo only: the customer calls once, this long after the worker has
 * departed. Real invites open the same route through the call connection.
 */
const DEMO_CALL_AFTER_MS = 8000;

/** Opens the call screen when a customer calls, whatever screen the worker is on. */
export function useIncomingCalls() {
  const { bookings, sessionFor } = useWorker();
  const { accessToken } = useAuth();
  useCallConnection(getApiBaseUrl(), isDemoMode() ? null : accessToken, id =>
    bookings.some(b => b.id === id) && sessionFor(id).stage !== 'completed' ? id : null,
  );
  const pathname = usePathname();
  const called = useRef(new Set<string>());
  const callerId = bookings.find(({ id }) => sessionFor(id).stage === 'departed')?.id;

  const ring = useEffectEvent((id: string) => {
    // Once per job, and not while the worker is already in a call.
    if (called.current.has(id) || pathname.startsWith('/call/')) return;
    called.current.add(id);
    Keyboard.dismiss();
    router.push(`/call/${id}?incoming=1`);
  });

  useEffect(() => {
    // The original timed incoming call is exclusive to the demo.
    if (!callerId || !isDemoMode()) return;
    const timer = setTimeout(() => ring(callerId), DEMO_CALL_AFTER_MS);
    return () => clearTimeout(timer);
  }, [callerId]);
}
