import Constants from 'expo-constants';

/**
 * Resolves the backend base URL (same rule as the Customer app):
 * 1. Uses EXPO_PUBLIC_API_URL if set.
 * 2. Extracts the dev machine's LAN IP from Expo Go runtime metadata.
 * 3. Falls back to http://localhost:3000.
 */
export function getApiBaseUrl(): string {
  const envUrl = process.env.EXPO_PUBLIC_API_URL;
  if (envUrl && envUrl.trim()) {
    return envUrl.replace(/\/+$/, '');
  }
  const rawHost =
    Constants.expoConfig?.hostUri ||
    Constants.expoGoConfig?.debuggerHost ||
    (Constants as unknown as { manifest2?: { extra?: { expoGo?: { debuggerHost?: string } } } })
      .manifest2?.extra?.expoGo?.debuggerHost ||
    '';

  if (rawHost) {
    const cleaned = rawHost.replace(/^https?:\/\//, '').replace(/^exp:\/\//, '');
    const host = cleaned.split(':')[0];
    if (host && host !== 'localhost' && host !== '127.0.0.1') {
      return `http://${host}:3000`;
    }
  }
  return 'http://localhost:3000';
}

export async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 8000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Simulation (sample data + demo timers + mock auth) only runs when explicitly
 * requested with EXPO_PUBLIC_DEMO_MODE=1. Otherwise every screen is driven by
 * the real backend, and an unreachable backend simply leaves the lists empty.
 */
export const isDemoMode = () => process.env.EXPO_PUBLIC_DEMO_MODE === '1';
