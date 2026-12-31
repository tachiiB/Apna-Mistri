import { isDemoMode } from '../apiConfig';
import { mockAuthApi } from './mock/mockAuthApi';
import { realAuthApi } from './realAuthApi';
import type { AuthApi } from './types';

/** Real backend auth; the mock accounts only exist in EXPO_PUBLIC_DEMO_MODE=1. */
export const authApi: AuthApi = isDemoMode() ? mockAuthApi : realAuthApi;

export { registerWorker } from './realAuthApi';
export type { Restriction, Session } from './types';
