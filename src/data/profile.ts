import type { Coordinates } from '@apna-mistri/job-map/coordinates';
export type CustomerProfile = {
  name: string;
  /** Set at registration. Only Admin can change it. */
  phone: string;
  /** Every new booking starts with it. */
  address: string;
  coords?: Coordinates;
  /** Registration photo (data URL from the server), or null for initials. */
  photoUri: string | null;
};

/** Shown until the server profile loads; then replaced by the registration details. */
export const sampleProfile: CustomerProfile = {
  name: 'Ali Khan',
  phone: '+92 300 1234567',
  address: 'DHA Phase 5, Lahore',
  photoUri: null,
};
