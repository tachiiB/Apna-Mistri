/**
 * Demo mode is explicit opt-in only: EXPO_PUBLIC_DEMO_MODE=1.
 * In demo mode (standalone presentation without the backend) simulated
 * worker/admin replies run on timers. Otherwise (default) there are no fake
 * replies: the app waits for real server events and retries failed requests.
 */
export function isDemoMode(): boolean {
  return process.env.EXPO_PUBLIC_DEMO_MODE === '1';
}
