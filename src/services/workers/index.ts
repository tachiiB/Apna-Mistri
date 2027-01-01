import { isDemoMode } from '../demoMode';
import { mockWorkersApi } from './mock/mockWorkersApi';
import { realWorkersApi } from './realWorkersApi';
import type { WorkersApi } from './types';

export const workersApi: WorkersApi = isDemoMode() ? mockWorkersApi : realWorkersApi;
