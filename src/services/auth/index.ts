import { isDemoMode } from '../demoMode';
import { mockAuthApi } from './mock/mockAuthApi';
import { realAuthApi } from './realAuthApi';
import type { AuthApi } from './types';

/** Real backend auth; mock demo accounts only in explicit EXPO_PUBLIC_DEMO_MODE=1. */
export const authApi: AuthApi = isDemoMode() ? mockAuthApi : realAuthApi;

export type { Session } from './types';
