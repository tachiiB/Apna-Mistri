import { coordinates } from '@apna-mistri/job-map/coordinates';
import type { Booking } from '../data/bookings';
import type { Earnings } from '../data/earnings';
import type { ChatMessage, JobSession, JobStage } from '../data/job';
import type { WorkerProfile } from '../data/profile';
import type { BookingRequest, RequestSession, RequestStatus, TimeHold } from '../data/requests';
import {
  sampleAvailability,
  WEEKDAYS,
  type Availability,
  type DayHours,
  type TimeSlot,
  type Weekday,
} from '../data/schedule';
import type { SupportCategory, SupportQuery } from '../data/support';
import { formatClock, formatWeekday } from '../utils/format';
import { fetchWithTimeout, getApiBaseUrl } from './apiConfig';
import { readSession } from './auth/sessionStore';

/**
 * Worker data/actions against the unified backend. Server rows (snake_case DB
 * rows or camelCase JSON) are mapped here into the shapes the existing
 * screens already use, so no UI code changes for the backend.
 *
 *   GET   /api/worker/requests            GET   /api/worker/bookings
 *   GET   /api/worker/profile             PATCH /api/worker/profile
 *   PATCH /api/worker/availability        GET   /api/worker/earnings
 *   POST  /api/worker/bookings/:id/event  { event, ... }
 *   GET/POST /api/worker/bookings/:id/messages
 *   GET/POST /api/worker/support[/:id/messages]
 */

export type WorkerEvent =
  | 'interested'
  | 'declined'
  | 'counter_offer'
  | 'price_agreed'
  | 'send_time'
  | 'accept_time'
  | 'refuse_time'
  | 'departed'
  | 'arrived'
  | 'request_start'
  | 'request_completion'
  | 'location';

type Row = Record<string, unknown>;

const str = (row: Row, ...keys: string[]): string | undefined => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value !== '') return value;
    if (typeof value === 'number') return String(value);
  }
  return undefined;
};
const num = (row: Row, ...keys: string[]): number | undefined => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return undefined;
};
const bool = (row: Row, ...keys: string[]): boolean | undefined => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'boolean') return value;
    if (value === 1 || value === '1' || value === 'true') return true;
    if (value === 0 || value === '0' || value === 'false') return false;
  }
  return undefined;
};
const asRows = (data: unknown, ...keys: string[]): Row[] => {
  if (Array.isArray(data)) return data as Row[];
  if (data && typeof data === 'object') {
    for (const key of keys) {
      const value = (data as Row)[key];
      if (Array.isArray(value)) return value as Row[];
    }
  }
  return [];
};
const asRow = (data: unknown, ...keys: string[]): Row => {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const key of keys) {
      const value = (data as Row)[key];
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Row;
    }
    return data as Row;
  }
  return {};
};

async function authHeaders(): Promise<Record<string, string>> {
  const session = await readSession();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (session?.accessToken) headers.Authorization = `Bearer ${session.accessToken}`;
  return headers;
}

async function request(path: string, options: RequestInit = {}): Promise<unknown> {
  const res = await fetchWithTimeout(`${getApiBaseUrl()}${path}`, {
    ...options,
    headers: { ...(await authHeaders()), ...(options.headers as Record<string, string>) },
  });
  if (!res.ok) throw new Error(`${options.method ?? 'GET'} ${path} failed (${res.status})`);
  try {
    return await res.json();
  } catch {
    return {};
  }
}

const FALLBACK_AVATAR = require('../../assets/bookings/ali-khan.jpg');

function slotOf(row: Row, prefix: '' | 'proposed_' | 'proposed'): TimeSlot | null {
  const day = str(row, `${prefix}day`, prefix ? 'proposedDay' : 'slotDay', 'slot_day');
  const from = str(row, `${prefix}from`, prefix ? 'proposedFrom' : 'slotFrom', 'slot_from');
  const to = str(row, `${prefix}to`, prefix ? 'proposedTo' : 'slotTo', 'slot_to');
  return day && from && to ? { day, from, to } : null;
}

const isUrgent = (row: Row) =>
  str(row, 'mode', 'bookingType', 'type') === 'urgent' || bool(row, 'urgent') === true;

function receivedLabel(row: Row): string {
  const created = str(row, 'created_at', 'createdAt', 'receivedAt');
  if (!created) return 'Just now';
  const at = Date.parse(created);
  if (!Number.isFinite(at)) return created;
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

export function mapRequest(row: Row): BookingRequest {
  const id = str(row, 'id', 'bookingId') ?? '';
  const photo = str(row, 'customer_photo', 'customerPhoto', 'profile_photo', 'avatar', 'photo');
  const avatar = photo ? { uri: photo } : FALLBACK_AVATAR;
  return {
    id,
    jobNumber: str(row, 'jobNumber', 'job_number', 'reference') ?? id.toUpperCase(),
    received: receivedLabel(row),
    category: str(row, 'category', 'trade') ?? 'Plumber',
    service: str(row, 'service', 'category') ?? 'Plumbing',
    slot: isUrgent(row) ? null : slotOf(row, ''),
    location: str(row, 'location', 'address', 'area') ?? '',
    estimatePkr:
      num(row, 'estimatePkr', 'estimatedPkr', 'estimate_pkr', 'fair_estimate_pkr', 'worker_offer_pkr', 'offerPkr') ?? 0,
    estimateMaxPkr: num(row, 'estimateMaxPkr', 'estimate_max_pkr'),
    description: str(row, 'description', 'job', 'title') ?? '',
    customerName: str(row, 'customer_name', 'customerName', 'full_name', 'name') ?? 'Customer',
    avatar,
    chatAvatar: avatar,
    rating: num(row, 'customer_rating', 'customerRating'),
    customerSince: num(row, 'customer_since', 'customerSince'),
    firstMessage: str(row, 'firstMessage', 'first_message', 'message') ?? '',
    customerPhone: str(row, 'customer_phone', 'customerPhone', 'phone'),
    ...(row.has_pin ? coordinates(num(row, 'latitude', 'lat'), num(row, 'longitude', 'lng', 'lon')) : undefined),
  };
}

const REQUEST_STATUS: Record<string, RequestStatus> = {
  waiting: 'new',
  pending: 'new',
  new: 'new',
  interested: 'negotiating',
  negotiating: 'negotiating',
  timepending: 'priceAgreed',
  priceagreed: 'priceAgreed',
  confirmed: 'confirmed',
  declined: 'declined',
  ended: 'ended',
  cancelled: 'ended',
  canceled: 'ended',
};

export function mapRequestSession(row: Row, request: BookingRequest): RequestSession {
  const status =
    REQUEST_STATUS[(str(row, 'status', 'requestStatus') ?? 'new').toLowerCase()] ?? 'new';
  const workerOffer = num(row, 'worker_offer_pkr', 'workerOfferPkr', 'workerOffer');
  const customerOffer = num(row, 'customer_offer_pkr', 'customerOfferPkr', 'customerOffer');
  const lastFrom = str(row, 'last_offer_from', 'lastOfferFrom');
  const offer =
    status === 'negotiating'
      ? lastFrom === 'worker' && workerOffer
        ? { from: 'worker' as const, amountPkr: workerOffer }
        : customerOffer
          ? { from: 'customer' as const, amountPkr: customerOffer }
          : workerOffer
            ? { from: 'worker' as const, amountPkr: workerOffer }
            : null
      : null;
  const proposed = slotOf(row, 'proposed_');
  const deadline = num(row, 'deadline_at', 'deadlineAt');
  const notYetCount = num(row, 'not_yet_count', 'notYetCount') ?? 0;
  const missedReplies = num(row, 'missed_replies', 'missedReplies') ?? 0;
  // A proposed slot the customer sent back is the session slot awaiting the
  // worker; a slot the worker sent is the proposal awaiting the customer.
  const proposedBy = str(row, 'proposed_by', 'proposedBy');
  const attempt = num(row, 'time_attempt') ?? 0;
  let hold: TimeHold | null = null;
  if (status === 'priceAgreed' && request.slot) {
    const refused = proposed ?? request.slot;
    if (deadline) {
      hold = deadline > Date.now() ? { status: 'waiting', refused, deadline } : { status: 'expired', refused };
    } else if (proposedBy === 'customer' && proposed) {
      hold = { status: 'proposed', refused: request.slot };
    } else if (!proposedBy && attempt > 0) {
      hold = { status: 'expired', refused };
    }
  }
  return {
    status,
    offer,
    agreedPricePkr: num(row, 'agreed_price_pkr', 'agreedPricePkr', 'agreedPrice') ?? null,
    slot: hold && proposed && (proposedBy === 'customer' || attempt > 1) ? proposed : request.slot,
    proposal: status === 'priceAgreed' && proposed && proposedBy === 'worker' && !hold ? proposed : null,
    hold,
    notYetCount,
    missedReplies,
    messages: [],
  };
}

export function mapBooking(row: Row): Booking {
  const request = mapRequest(row);
  const slot = slotOf(row, '');
  const urgent = isUrgent(row);
  return {
    id: request.id,
    customerName: request.customerName,
    avatar: request.avatar,
    chatAvatar: request.chatAvatar,
    rating: request.rating,
    customerSince: request.customerSince,
    service: request.service,
    job: request.description,
    date: str(row, 'date') ?? (slot ? slot.day : 'Today'),
    time: slot ? `${slot.from} – ${slot.to}` : 'Immediate',
    location: request.location,
    agreedPricePkr:
      num(row, 'agreed_price_pkr', 'agreedPricePkr', 'agreedPrice', 'worker_offer_pkr') ??
      request.estimatePkr,
    autoBlocked: !urgent && slot !== null,
    urgent,
    customerPhone: request.customerPhone,
    latitude: request.latitude,
    longitude: request.longitude,
  };
}

const JOB_STAGES: JobStage[] = [
  'confirmed',
  'departed',
  'arrived',
  'inProgress',
  'completionRequested',
  'completed',
];

export function mapJobSession(row: Row): JobSession {
  const raw = str(row, 'job_stage', 'jobStage', 'stage') ?? 'confirmed';
  const stage = (JOB_STAGES.includes(raw as JobStage) ? raw : 'confirmed') as JobStage;
  const departedAt = num(row, 'departed_at', 'departedAt');
  const startedAtMs = num(row, 'started_at_ms', 'startedAtMs', 'job_started_at');
  const completedAtMs = num(row, 'completed_at_ms', 'completedAtMs', 'job_completed_at');
  const finishedAtMs = num(row, 'finished_at_ms', 'finishedAtMs') ??
    (stage === 'completed' ? completedAtMs : undefined);
  const elapsed = startedAtMs && finishedAtMs
    ? Math.max(0, Math.floor((finishedAtMs - startedAtMs) / 1000))
    : 0;
  return {
    stage,
    startRequested: bool(row, 'start_requested', 'startRequested') ?? false,
    departedAt: departedAt ?? null,
    workerLocation: coordinates(row.worker_latitude, row.worker_longitude),
    startedAt: startedAtMs ? formatClock(startedAtMs) : '',
    startedDay: startedAtMs ? formatWeekday(startedAtMs) : '',
    elapsed,
    runningSince: stage === 'inProgress' && startedAtMs ? startedAtMs : null,
    completedAt: completedAtMs ? formatClock(completedAtMs) : '',
    sent: [],
  };
}

export function mapMessage(row: Row): ChatMessage {
  const sender = str(row, 'sender', 'from', 'actor') ?? 'customer';
  const created = str(row, 'created_at', 'createdAt');
  const at = created ? Date.parse(created) : NaN;
  const photo = str(row, 'photo_url', 'photoUrl', 'image');
  return {
    id: str(row, 'id') ?? `server-${created ?? ''}-${str(row, 'text') ?? ''}`,
    from: sender === 'worker' ? 'worker' : sender === 'admin' ? 'admin' : 'customer',
    text: str(row, 'text', 'body') ?? '',
    image: photo ? { uri: photo, width: 4, height: 3 } : undefined,
    time: Number.isFinite(at) ? formatClock(at) : (str(row, 'time') ?? ''),
    sentAt: Number.isFinite(at) ? at : undefined,
  };
}

export type WorkerProfileData = Omit<WorkerProfile, 'jobCount'> & {
  id?: string;
  jobCount?: number;
  phone?: string;
  email?: string;
  latitude?: number;
  longitude?: number;
  online?: boolean;
  availability?: Availability;
};

function mapAvailability(raw: unknown): Availability | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw as Record<string, unknown>;
  const result = { ...sampleAvailability };
  let seen = false;
  for (const day of WEEKDAYS) {
    const entry = source[day] ?? source[day.toLowerCase()];
    if (entry && typeof entry === 'object') {
      const e = entry as Row;
      result[day] = {
        working: bool(e, 'working', 'isWorking', 'enabled') ?? true,
        from: str(e, 'from', 'start') ?? result[day].from,
        to: str(e, 'to', 'end') ?? result[day].to,
      } satisfies DayHours;
      seen = true;
    }
  }
  return seen ? result : undefined;
}

export function mapProfile(data: unknown): WorkerProfileData {
  const row = asRow(data, 'worker', 'profile');
  const photo = str(row, 'profile_photo', 'profilePhoto', 'avatar', 'photo');
  const skillsRaw = row.skills;
  return {
    id: str(row, 'id'),
    name: str(row, 'name', 'full_name', 'fullName') ?? '',
    trade: str(row, 'trade', 'category') ?? 'Plumber',
    avatar: photo ? { uri: photo } : require('../../assets/worker/usman-ahmed.jpg'),
    verified: bool(row, 'verified') ?? str(row, 'status') === 'approved',
    rating: num(row, 'rating') ?? 0,
    jobCount: num(row, 'jobs', 'jobCount', 'job_count'),
    skills: Array.isArray(skillsRaw)
      ? skillsRaw.filter((s): s is string => typeof s === 'string')
      : typeof skillsRaw === 'string' && skillsRaw
        ? skillsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : [],
    yearsExperience: num(row, 'years_experience', 'yearsExperience', 'experience') ?? 0,
    serviceArea: str(row, 'serviceArea', 'service_area', 'area', 'address') ?? '',
    about: str(row, 'about', 'bio') ?? '',
    phone: str(row, 'phone'),
    email: str(row, 'email'),
    latitude: num(row, 'latitude', 'lat'),
    longitude: num(row, 'longitude', 'lng', 'lon'),
    online: bool(row, 'online', 'isOnline', 'available'),
    availability: mapAvailability(row.availability),
  };
}

export function mapEarnings(data: unknown, fallbackGoalPkr: number): Earnings {
  const row = asRow(data, 'earnings');
  const monthPkr = num(row, 'monthPkr', 'month_pkr', 'thisMonthPkr') ?? 0;
  const monthlyGoalPkr = num(row, 'monthlyGoalPkr', 'monthly_goal_pkr', 'goalPkr') ?? fallbackGoalPkr;
  return {
    todayPkr: num(row, 'todayPkr', 'today_pkr') ?? 0,
    todayJobs: num(row, 'todayJobs', 'today_jobs') ?? 0,
    monthPkr,
    monthlyGoalPkr,
    goalPercent:
      num(row, 'goalPercent', 'goal_percent') ??
      (monthlyGoalPkr > 0 ? Math.min(100, Math.floor((monthPkr * 100) / monthlyGoalPkr)) : 0),
    lifetimeJobs: num(row, 'lifetimeJobs', 'completedJobs', 'lifetime_jobs', 'jobs', 'totalJobs') ?? 0,
    lifetimePkr: num(row, 'lifetimePkr', 'lifetime_pkr', 'totalPkr') ?? 0,
  };
}

export function mapSupportQuery(row: Row): SupportQuery {
  const status = (str(row, 'status') ?? 'submitted').toLowerCase();
  const created = str(row, 'created_at', 'createdAt');
  const at = created ? Date.parse(created) : NaN;
  const category = str(row, 'category') ?? 'Other';
  return {
    id: str(row, 'id') ?? '',
    category: category as SupportCategory,
    details: str(row, 'details', 'description') ?? '',
    status: status === 'accepted' ? 'accepted' : 'submitted',
    readOnly: row.workflow_status === 'resolved' || row.workflow_status === 'closed',
    referenceId: str(row, 'referenceId', 'reference_id', 'id') ?? null,
    submittedAt: Number.isFinite(at) ? at : Date.now(),
    messages: [],
  };
}

export const workerApi = {
  async requests(): Promise<{ request: BookingRequest; session: RequestSession }[]> {
    const data = await request('/api/worker/requests');
    return asRows(data, 'requests', 'bookings', 'items').map((row) => {
      const mapped = mapRequest(row);
      return { request: mapped, session: mapRequestSession(row, mapped) };
    });
  },
  async bookings(): Promise<{ booking: Booking; session: JobSession; requestSession: RequestSession }[]> {
    const data = await request('/api/worker/bookings');
    return asRows(data, 'bookings', 'items').map((row) => ({
      booking: mapBooking(row),
      session: mapJobSession(row),
      requestSession: mapRequestSession(row, mapRequest(row)),
    }));
  },
  async profile(): Promise<WorkerProfileData> {
    return mapProfile(await request('/api/worker/profile'));
  },
  async saveProfile(profile: WorkerProfile): Promise<void> {
    await request('/api/worker/profile', {
      method: 'PATCH',
      body: JSON.stringify({
        name: profile.name,
        trade: profile.trade,
        category: profile.trade,
        skills: profile.skills,
        yearsExperience: profile.yearsExperience,
        years_experience: profile.yearsExperience,
        serviceArea: profile.serviceArea,
        area: profile.serviceArea,
        about: profile.about,
      }),
    });
  },
  async saveAvailability(availability: Availability): Promise<void> {
    await request('/api/worker/availability', {
      method: 'PATCH',
      body: JSON.stringify({ availability }),
    });
  },
  async setOnline(online: boolean): Promise<void> {
    await request('/api/worker/availability', {
      method: 'PATCH',
      body: JSON.stringify({ online, available: online }),
    });
  },
  async earnings(fallbackGoalPkr: number): Promise<Earnings> {
    return mapEarnings(await request('/api/worker/earnings'), fallbackGoalPkr);
  },
  async saveMonthlyGoal(monthlyGoalPkr: number): Promise<void> {
    await request('/api/worker/earnings/goal', {
      method: 'PATCH',
      body: JSON.stringify({ goalPkr: monthlyGoalPkr, monthlyGoalPkr }),
    });
  },
  async event(
    bookingId: string,
    event: WorkerEvent,
    extra: Record<string, unknown> = {},
  ): Promise<unknown> {
    return request(`/api/worker/bookings/${encodeURIComponent(bookingId)}/event`, {
      method: 'POST',
      body: JSON.stringify({ event, ...extra }),
    });
  },
  async messages(bookingId: string): Promise<ChatMessage[]> {
    const data = await request(`/api/worker/bookings/${encodeURIComponent(bookingId)}/messages`);
    return asRows(data, 'messages', 'items').map(mapMessage);
  },
  async sendMessage(bookingId: string, text: string, photoUrl?: string): Promise<ChatMessage> {
    const data = await request(`/api/worker/bookings/${encodeURIComponent(bookingId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ sender: 'worker', text, photoUrl }),
    });
    return mapMessage(asRow(data, 'message'));
  },
  async supportQueries(): Promise<SupportQuery[]> {
    const data = await request('/api/worker/support');
    return asRows(data, 'queries', 'support', 'items').map(mapSupportQuery);
  },
  async submitSupport(category: string, details: string): Promise<SupportQuery> {
    const data = await request('/api/worker/support', {
      method: 'POST',
      body: JSON.stringify({ category, details }),
    });
    return mapSupportQuery(asRow(data, 'query'));
  },
  async supportMessages(queryId: string): Promise<ChatMessage[]> {
    const data = await request(`/api/worker/support/${encodeURIComponent(queryId)}/messages`);
    return asRows(data, 'messages', 'items').map(mapMessage);
  },
  async sendSupportMessage(queryId: string, text: string, photoUrl?: string): Promise<ChatMessage> {
    const data = await request(`/api/worker/support/${encodeURIComponent(queryId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ sender: 'worker', text, photoUrl }),
    });
    const row = asRow(data, 'message');
    if (row.query_id !== queryId || row.sender !== 'worker' || typeof row.id !== 'number')
      throw new Error('Support message does not match this query.');
    return mapMessage(row);
  },
};

export type { Weekday };
