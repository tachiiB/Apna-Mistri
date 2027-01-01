import { router } from 'expo-router';

import { isAdminNotice, type AppNotification } from '../data/notifications';
import { openNotifications, openResponse } from '../utils/navigation';
import { useCustomer } from './CustomerProvider';

/** Marks a notification as read and opens what the customer has to see or answer. */
export function useOpenNotification() {
  const { bookings, markTargetRead } = useCustomer();

  return ({ targetId, bookingType }: AppNotification, fromRequestSent = false) => {
    markTargetRead(targetId);
    if (isAdminNotice(targetId)) return openNotifications();
    if (bookingType === null) return router.navigate(`/support/${targetId}`);
    // The booking may have moved on since the notification was sent.
    const booking = bookings.find(({ id }) => id === targetId);
    if (booking) openResponse(booking, fromRequestSent);
  };
}
