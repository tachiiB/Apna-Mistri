import { coordinates } from '@apna-mistri/job-map/coordinates';
import type { ImageSourcePropType } from 'react-native';

import type { Booking, BookingStatus, TimeHold } from '../data/bookings';
import type { Category } from '../data/categories';
import { newJob, type ChatMessage, type JobStage } from '../data/job';
import type { SupportCategory, SupportQuery } from '../data/support';
import { sampleWorkers } from '../data/workers';
import { formatClock } from '../utils/format';
import {
  currentOffer,
  customerDataApi,
  registerSupportReference,
  registerServerBooking,
  supportReadOnly,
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

export function toMessage(row: Record<string, unknown>, from: ChatMessage['from']): ChatMessage {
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

export function scheduledRequestId(row: ServerBookingRow) {
  return row.mode === 'scheduled' ? /^customer-(booking-\d+-\d+)$/.exec(str(row.idempotency_key))?.[1] : undefined;
}

/** One mapping for startup and admin snapshots. Updating a booking never reloads its chat. */
export function bookingFromRow(row: ServerBookingRow, localId: string, messages: ChatMessage[]): Booking {
  const requested = { day: str(row.slot_day), from: str(row.slot_from), to: str(row.slot_to) };
  const pending = row.mode === 'scheduled' && row.status === 'timePending';
  const proposed = pending && row.proposed_day && row.proposed_from && row.proposed_to
    ? { day: str(row.proposed_day), from: str(row.proposed_from), to: str(row.proposed_to) }
    : null;
  const deadline = num(row.deadline_at);
  const attempt = num(row.time_attempt) || (row.proposed_by === 'customer' && deadline ? 2 : 1);
  const slot = proposed && (row.proposed_by === 'customer' || attempt > 1) ? proposed : requested;
  let hold: TimeHold | null = null;
  if (pending && deadline > 0) {
    const refused = proposed ?? requested;
    hold = deadline > Date.now()
      ? { status: 'waiting', refused, attempt, deadline }
      : { status: 'expired', refused, attempt };
  } else if (proposed && row.proposed_by === 'customer') {
    hold = { status: 'proposed', refused: requested, attempt };
  } else if (pending && row.proposed_by == null && num(row.time_attempt) > 0) {
    hold = { status: 'expired', refused: proposed ?? requested, attempt };
  }
  const proposal = !hold && row.proposed_by === 'worker' ? proposed : null;
  const startedAt = num(row.started_at_ms) || null;
  // Older completed rows only recorded customer confirmation.
  const finishedAt = num(row.finished_at_ms) || (row.job_stage === 'completed' ? num(row.completed_at_ms) : 0) || null;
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
  return {
    id: localId,
    originalRequestId: scheduledRequestId(row),
    cancelledByAdmin: status === 'ended' && !!row.cancellation_reason,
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
      coords: row.has_pin ? coordinates(row.latitude, row.longitude) : undefined,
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
    offer: currentOffer(row),
    proposal,
    hold,
    notYetCount: num(row.not_yet_count),
    missedReplies: num(row.missed_replies),
    job: {
      ...newJob(),
      departedAt: num(row.departed_at) || null,
      startedAt,
      finishedAt,
      stage: (str(row.job_stage, 'confirmed') as JobStage) || 'confirmed',
      startRequested: num(row.start_requested) === 1,
      rating: row.rating_stars ? num(row.rating_stars) : null,
      workerLocation: coordinates(row.worker_latitude, row.worker_longitude) ?? null,
    },
  };
}

/** Bookings and support queries saved on the server, so a restart loses nothing. */
export async function loadCustomerData(): Promise<{ bookings: Booking[]; supportQueries: SupportQuery[] }> {
  const [bookingRows, supportRows] = await Promise.all([
    customerDataApi.listBookings(),
    customerDataApi.listSupport(),
  ]);
  const bookings = await Promise.all(bookingRows.map(async row => {
    const localId = registerServerBooking(row.id);
    const messages = (await customerDataApi.listBookingMessages(row.id)).map(m =>
      toMessage(m, m.sender === 'worker' ? 'worker' : 'customer'),
    );
    return bookingFromRow(row, localId, messages);
  }));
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
        readOnly: supportReadOnly(row.workflow_status),
        referenceId: row.id,
        submittedAt: Date.parse(str(row.created_at)) || Date.now(),
        messages,
      };
    }),
  );
  return { bookings, supportQueries };
}
