import { useVoiceCall } from '@apna-mistri/calls';

import { isDemoMode } from '../services/apiConfig';
import { goBack } from '../utils/navigation';

export type { CallStatus } from '@apna-mistri/calls';

export function useCall(id: string | null, incoming: boolean, phone?: string) {
  return useVoiceCall(id, incoming, phone, isDemoMode(), goBack);
}
