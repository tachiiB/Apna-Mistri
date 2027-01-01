import type { IconName } from '../components/MdIcon';
import type { BookingType } from './bookingType';

/**
 * Something a worker or Admin Support did. It first shows as a banner over any screen, then stays in the list of
 * notifications.
 */
export type AppNotification = {
  id: string;
  /** The booking, support query or standalone admin notice it is about. */
  targetId: string;
  /** Null when it is from Admin Support, not about a booking. */
  bookingType: BookingType | null;
  icon: IconName;
  title: string;
  text: string;
  /** Smaller last line, e.g. who and what it is about. */
  about: string;
  /** Timestamp. */
  sentAt: number;
  /** Until the customer opens what it is about. */
  unread: boolean;
};

export const isAdminNotice = (targetId: string) => targetId?.startsWith('admin-notice-');
