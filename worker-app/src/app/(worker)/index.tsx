import { router, useIsFocused } from 'expo-router';
import { StatusBar } from 'expo-status-bar';

import { t, tDay, useLanguage } from '../../i18n';
import type { Booking } from '../../data/bookings';
import { bookingTypeOf } from '../../data/bookingType';
import type { BookingRequest } from '../../data/requests';
import WorkerHomeScreen, {
  type GlyphName,
  type WorkerHomeData,
} from '../../screens/WorkerHomeScreen';
import { useBookingPeriods } from '../../state/useBookingPeriods';
import { useWorker } from '../../state/WorkerProvider';
import { openTab } from '../../utils/navigation';

/** The specialties row has room for four. */
const MAX_SPECIALTIES = 4;

const SKILL_ICONS: Record<string, GlyphName> = {
  'Leak Repair': 'pipeElbow',
  'Tap & Pipe Fix': 'faucet',
  Drainage: 'drain',
  'Water Pumps': 'pump',
};

const toRequestCard = (request: BookingRequest): WorkerHomeData['request'] => ({
  type: bookingTypeOf(request.slot !== null),
  title: t(request.description),
  icon: 'pipeRun',
  time: request.slot
    ? `${tDay(request.slot.day)}, ${request.slot.from} – ${request.slot.to}`
    : t('Immediate'),
  location: request.location,
  startingPrice: request.estimatePkr,
});

const toBookingCard = ({
  customerName,
  date,
  time,
  autoBlocked,
  urgent,
}: Booking): WorkerHomeData['booking'] => ({
  type: bookingTypeOf(!urgent),
  customer: customerName,
  // "Monday, Dec 15" -> "Mon, Dec 15"
  time: `${tDay(date.replace(/^(\w{3})\w*day,/, '$1,'))} • ${t(time)}`,
  note: autoBlocked
    ? t('Auto-blocked in My Schedule.')
    : t('Urgent booking: go as soon as you can.'),
});

export default function HomeRoute() {
  useLanguage();
  const focused = useIsFocused();
  const { profile, earnings, requests, requestSessions, newRequestCount, unreadCount, online, setOnline } = useWorker();
  const { upcoming, present, past } = useBookingPeriods();
  // These periods contain only confirmed bookings. Past contains completed jobs.
  const confirmed = past.length + present.length + upcoming.length;
  const request = requests.find(({ id }) => requestSessions[id]?.status === 'new');
  const booking = present.at(0) ?? upcoming.at(0);
  const openProfile = () => router.navigate('/edit-profile');

  return (
    <>
      {/* Home has a light header; the other screens need light status bar text. */}
      {focused ? <StatusBar style="dark" /> : null}
      <WorkerHomeScreen
        data={{
          worker: {
            location: profile.serviceArea || '',
            completionRate: confirmed ? Math.round((past.length * 100) / confirmed) : 0,
            name: profile.name,
            avatar: profile.avatar,
            verified: profile.verified,
            rating: profile.rating.toFixed(1),
            jobs: profile.jobCount,
          },
          hasUnreadNotifications: unreadCount > 0,
          specialties: profile.skills.slice(0, MAX_SPECIALTIES).map((skill) => ({
            id: skill,
            label: t(skill),
            icon: SKILL_ICONS[skill] ?? 'wrench',
          })),
          request: request ? toRequestCard(request) : null,
          booking: booking ? toBookingCard(booking) : null,
          earnings: {
            today: earnings.todayPkr,
            monthlyGoal: earnings.monthlyGoalPkr,
            goalProgress: earnings.goalPercent / 100,
          },
          pendingRequests: newRequestCount,
        }}
        initiallyOnline={online}
        onToggleOnline={setOnline}
        onOpenNotifications={() => router.navigate('/notifications')}
        onOpenProfile={openProfile}
        onManageSkills={openProfile}
        onOpenSpecialty={openProfile}
        onReviewRequest={() => request && router.navigate(`/request/${request.id}`)}
        onOpenBooking={() => booking && router.navigate(`/job/${booking.id}`)}
        onViewHistory={() => router.navigate('/bookings?period=past')}
        onOpenEarnings={() => router.navigate('/earnings')}
        onSelectTab={(tab) => (tab === 'bookings' ? router.navigate('/bookings') : openTab(tab))}
        onOpenSupport={() => router.navigate('/support')}
      />
    </>
  );
}
