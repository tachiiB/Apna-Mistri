export type Coordinates = { latitude: number; longitude: number };

/** A usable pin is a pair. A missing coordinate must never become zero. */
export function coordinates(latitude: unknown, longitude: unknown): Coordinates | undefined {
  if (typeof latitude === 'number' && Math.abs(latitude) <= 90 &&
      typeof longitude === 'number' && Math.abs(longitude) <= 180) {
    return { latitude, longitude };
  }
}
