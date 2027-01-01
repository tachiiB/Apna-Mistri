import type { ImageSourcePropType } from 'react-native';

import type { Booking, BookingStatus } from '../data/bookings';
import type { Category } from '../data/categories';
import { newJob, type ChatMessage, type JobStage } from '../data/job';
import type { SupportCategory, SupportQuery } from '../data/support';
import { sampleWorkers } from '../data/workers';
import { formatClock } from '../utils/format';
import {
  customerDataApi,
  registerSupportReference,
  registerServerBooking,
  type ServerBookingRow,
} from './customerBackend';

const AVATAR_BY_ID: Record<string, ImageSourcePropType> = {
  'usman-ahmed': sampleWorkers[0].avatar,
  'tariq-mahmood': sampleWorkers[1].avatar,
  'bilal-hussain': sampleWorkers[2].avatar,
  'rashid-ali': require('../../assets/customer/rashid-ali.png'),
  'asif-khan': require('../../assets/customer/asif-khan.png'),
};

const str = (v: unknown, fallback = '') => (v === null || v === undefined ? fallback : String(v));
const num = (v: unknown, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

function toMessage(row: Record<string, unknown>, from: ChatMessage['from']): ChatMessage {
  const sentAt = Date.parse(str(row.created_at)) || Date.now();
  const photoUrl = str(row.photo_url);
  return {
    id: `server-message-${str(row.id)}`,
    from,
    text: str(row.text),
    image: photoUrl ? { uri: photoUrl, width: 800, height: 600 } : undefined,
    sentAt,
    time: formatClock(sentAt),
  };
}

async function toBooking(row: ServerBookingRow): Promise<Booking> {
  const localId = registerServerBooking(row.id);
  const slot = { day: str(row.slot_day), from: str(row.slot_from), to: str(row.slot_to) };
  const proposal =
    row.proposed_day && row.status === 'timePending'
      ? { day: str(row.proposed_day), from: str(row.proposed_from), to: str(row.proposed_to) }
      : null;
  const worker = {
    id: str(row.worker_id),
    name: str(row.worker_name, 'Worker'),
    avatar: AVATAR_BY_ID[str(row.worker_id)] ?? sampleWorkers[0].avatar,
    rating: num(row.worker_rating, 4.7),
    jobs: num(row.worker_jobs),
    yearsExperience: num(row.worker_years),
    offerPkr: num(row.worker_base_offer, num(row.worker_offer_pkr, 1500)),
    phone: str(row.worker_phone) || undefined,
  };
  const status = str(row.status, 'waiting') as BookingStatus;
  const messages = (await customerDataApi.listBookingMessages(row.id)).map((m) =>
    toMessage(m, m.sender === 'worker' ? 'worker' : 'customer'),
  );
  return {
    id: localId,
    type: row.mode === 'urgent' ? 'urgent' : 'scheduled',
    status,
    worker,
    category: str(row.category, 'Plumber') as Category,
    location: str(row.location),
    slot,
    description: str(row.description),
    agreedPricePkr: row.agreed_price_pkr ? num(row.agreed_price_pkr) : null,
    messages,
    search: {
      type: row.mode === 'urgent' ? 'urgent' : 'scheduled',
      category: str(row.category, 'Plumber') as Category,
      location: str(row.location),
      urgentWindow: slot,
      date: new Date(),
      scheduledWindow: slot,
      description: str(row.description),
      offers: [],
      worker,
      slot,
      closed: [],
      replaces: null,
    },
    offer:
      status === 'negotiating' && row.mode === 'urgent' && row.last_offer_from === 'customer' && row.customer_offer_pkr
        ? { from: 'customer', amountPkr: num(row.customer_offer_pkr) }
        : status === 'negotiating' && row.worker_offer_pkr
          ? { from: 'worker', amountPkr: num(row.worker_offer_pkr) }
          : null,
    proposal,
    hold: null,
    notYetCount: num(row.not_yet_count),
    missedReplies: num(row.missed_replies),
    job: {
      ...newJob(),
      stage: (str(row.job_stage, 'confirmed') as JobStage) || 'confirmed',
      startRequested: num(row.start_requested) === 1,
      rating: row.rating_stars ? num(row.rating_stars) : null,
      workerLocation:
        row.worker_latitude && row.worker_longitude
          ? { latitude: num(row.worker_latitude), longitude: num(row.worker_longitude) }
          : null,
    },
  };
}

/** Bookings and support queries saved on the server, so a restart loses nothing. */
export async function loadCustomerData(): Promise<{ bookings: Booking[]; supportQueries: SupportQuery[] }> {
  const [bookingRows, supportRows] = await Promise.all([
    customerDataApi.listBookings(),
    customerDataApi.listSupport(),
  ]);
  const bookings = await Promise.all(bookingRows.map(toBooking));
  const supportQueries = await Promise.all(
    supportRows.map(async (row): Promise<SupportQuery> => {
      const localId = `query-server-${row.id}`;
      registerSupportReference(localId, row.id);
      const accepted = row.status === 'accepted';
      const messages = accepted
        ? (await customerDataApi.listSupportMessages(row.id)).map((m) =>
            toMessage(m, m.sender === 'admin' ? 'admin' : 'customer'),
          )
        : [];
      return {
        id: localId,
        category: str(row.category, 'Other') as SupportCategory,
        details: str(row.details),
        status: accepted ? 'accepted' : 'submitted',
        referenceId: row.id,
        submittedAt: Date.parse(str(row.created_at)) || Date.now(),
        messages,
      };
    }),
  );
  return { bookings, supportQueries };
}
