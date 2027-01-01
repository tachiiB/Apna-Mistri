import { Redirect, useLocalSearchParams } from 'expo-router';

import { useLanguage } from '../../../i18n';
import { CallScreen } from '../../../screens/CallScreen';
import { useCustomer } from '../../../state/CustomerProvider';
import { useCall } from '../../../state/useCall';

/** Voice call with the worker of a booking; `?incoming=1` when they call. Leaving ends it. */
export default function CallRoute() {
  useLanguage();
  const { id, incoming } = useLocalSearchParams<{ id: string; incoming?: string }>();
  const { bookings } = useCustomer();
  const booking = bookings.find((item) => item.id === id);
  const allowed = booking?.status === 'confirmed' && booking.job.stage !== 'completed';
  const { status, seconds, muted, speakerOn, answer, end, toggleMute, toggleSpeaker } = useCall(
    allowed ? id : null,
    incoming === '1',
    booking?.worker.phone,
  );
  if (!booking || !allowed) return <Redirect href="/bookings" />;

  return (
    <CallScreen
      name={booking.worker.name}
      avatar={booking.worker.avatar}
      status={status}
      seconds={seconds}
      muted={muted}
      speakerOn={speakerOn}
      onToggleMute={toggleMute}
      onToggleSpeaker={toggleSpeaker}
      onAnswer={answer}
      onEnd={end}
    />
  );
}
