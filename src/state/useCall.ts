import { useCallConnection, useVoiceCall } from '@apna-mistri/calls';

import { getApiBaseUrl } from '../services/apiConfig';
import { getServerBookingId } from '../services/customerBackend';
import { isDemoMode } from '../services/demoMode';
import { goBack } from '../utils/navigation';
import { useAuth } from './AuthProvider';
import { useCustomer } from './CustomerProvider';

export type { CallStatus } from '@apna-mistri/calls';

export function useIncomingCalls() {
  const { accessToken } = useAuth();
  const { bookings } = useCustomer();
  useCallConnection(getApiBaseUrl(), isDemoMode() ? null : accessToken, serverId => {
    // An urgent negotiation and its final booking may share a server ID.
    const booking = bookings.find(b => b.status === 'confirmed' && b.job.stage !== 'completed'
      && getServerBookingId(b.id) === serverId);
    return booking?.id ?? null;
  });
}

export function useCall(id: string | null, incoming: boolean, phone?: string) {
  return useVoiceCall(id ? getServerBookingId(id) : null, incoming, phone, isDemoMode(), goBack);
}
