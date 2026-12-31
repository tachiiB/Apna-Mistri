import { realAuthApi } from './realAuthApi';
import type { AuthApi } from './types';

export const authApi: AuthApi = realAuthApi;

export type { Session } from './types';
