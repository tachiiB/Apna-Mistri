import { Redirect, useLocalSearchParams } from 'expo-router';

import { useLanguage } from '../../../i18n';
import { CallScreen } from '../../../screens/CallScreen';
import { useCall } from '../../../state/useCall';
import { useWorker } from '../../../state/WorkerProvider';
import { goBack } from '../../../utils/navigation';

/** Voice call with the customer of a booking; `?incoming=1` when they call. Leaving ends it. */
export default function CallRoute() {
  useLanguage();
  const { id, incoming } = useLocalSearchParams<{ id: string; incoming?: string }>();
  const { bookings, requests } = useWorker();
  const booking =
    bookings.find((item) => item.id === id) ??
    requests
      .filter((item) => item.id === id)
      .map((item) => ({
        customerName: item.customerName,
        avatar: item.avatar,
        chatAvatar: item.chatAvatar,
        customerPhone: item.customerPhone,
      }))[0];
  const { status, seconds, muted, speakerOn, answer, toggleMute, toggleSpeaker } = useCall(
    incoming === '1',
    booking?.customerPhone,
  );

  if (!booking) return <Redirect href="/chats" />;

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
      onEnd={goBack}
    />
  );
}
