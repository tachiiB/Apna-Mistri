import { Redirect, useLocalSearchParams } from 'expo-router';

import { useLanguage } from '../../../i18n';
import { CallScreen } from '../../../screens/CallScreen';
import { useCall } from '../../../state/useCall';
import { useWorker } from '../../../state/WorkerProvider';

/** Voice call with the customer of a booking; `?incoming=1` when they call. Leaving ends it. */
export default function CallRoute() {
  useLanguage();
  const { id, incoming } = useLocalSearchParams<{ id: string; incoming?: string }>();
  const { bookings, requests, requestSessions, sessionFor } = useWorker();
  const booking =
    bookings.find((item) => item.id === id) ??
    requests
      .filter((item) => item.id === id && requestSessions[id]?.status === 'confirmed')
      .map((item) => ({
        customerName: item.customerName,
        avatar: item.avatar,
        chatAvatar: item.chatAvatar,
        customerPhone: item.customerPhone,
      }))[0];
  const allowed = !!booking && sessionFor(id).stage !== 'completed';
  const { status, seconds, muted, speakerOn, answer, end, toggleMute, toggleSpeaker } = useCall(
    allowed ? id : null,
    incoming === '1',
    booking?.customerPhone,
  );

  if (!booking || !allowed) return <Redirect href="/chats" />;

  return (
    <CallScreen
      name={booking.customerName}
      avatar={booking.chatAvatar ?? booking.avatar}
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
