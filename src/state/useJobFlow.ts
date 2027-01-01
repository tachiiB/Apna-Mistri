import { useMemo, useRef } from 'react';

import { t } from '../i18n';
import type { Booking } from '../data/bookings';
import { DEMO_TRIP_MS, jobSeconds, type ChatMessage, type Job } from '../data/job';
import { firstName } from '../data/workers';
import { formatClock, formatDuration } from '../utils/format';
import {
  bookingsApi, getCustomerCoords, getLocalBookingId, getServerBookingId, isLiveBooking,
  type ServerBookingRow,
} from '../services/customerBackend';
import { isDemoMode } from '../services/demoMode';
import type { ServerEvent } from '../services/liveEvents';
import { useTimers, type Records } from './hooks';
import { createMessage } from './messages';
import type { Notify } from './useBookingFlow';

/**
 * Demo timings only in explicit demo mode (EXPO_PUBLIC_DEMO_MODE=1) for a booking
 * the server never accepted. Otherwise the worker's real job events and shared
 * location (WebSocket) drive every step; nothing is simulated.
 */
const DEMO_DEPART_MS = 8000;
const DEMO_START_REQUEST_MS = 3000;
const DEMO_ASK_AGAIN_MS = 8000;
const DEMO_WORK_MS = 20_000;

const timestamp = () => Date.now();

const answers = {
  confirm_start: { send: bookingsApi.confirmStart, stage: 'inProgress' },
  refuse_start: { send: bookingsApi.refuseStart, stage: 'arrived' },
  confirm_complete: { send: bookingsApi.confirmComplete, stage: 'completed' },
};
type JobAnswer = keyof typeof answers;

/**
 * A confirmed job. The worker departs, arrives and marks the work done. The timer only starts when
 * the customer confirms the start, and the job is only completed when the customer confirms that.
 */
export function useJobFlow({ read, patch }: Records<Booking>, notify: Notify) {
  const later = useTimers();
  const pending = useRef(new Map<string, Promise<ServerBookingRow>>());

  return useMemo(() => {
    const update = (id: string, changes: Partial<Job>, ...messages: ChatMessage[]) => {
      const booking = read(id);
      if (!booking) return;
      patch(id, {
        job: { ...booking.job, ...changes },
        messages: [...booking.messages, ...messages],
      });
    };

    const workerDeparts = (id: string) => {
      const booking = read(id);
      if (booking?.job.stage !== 'confirmed') return;
      update(
        id,
        { stage: 'departed', departedAt: timestamp() },
        { ...createMessage('worker', t('On my way.')), note: t('Departed for your location.') },
      );
      notify(booking, {
        icon: 'map-marker',
        title: t('{name} is on the way', { name: firstName(booking.worker) }),
        text: t('You can follow them on the map.'),
      });
      if (isDemoMode() && !isLiveBooking(id)) later(() => workerArrives(id), DEMO_TRIP_MS);
    };

    const workerArrives = (id: string) => {
      const booking = read(id);
      if (booking?.job.stage !== 'departed') return;
      update(id, { stage: 'arrived' }, createMessage('worker', t('I’m here.')));
      notify(booking, {
        icon: 'map-marker-check',
        title: t('{name} has arrived', { name: firstName(booking.worker) }),
        text: t('They will ask you to start the job.'),
      });
      if (isDemoMode() && !isLiveBooking(id)) later(() => workerAsksToStart(id), DEMO_START_REQUEST_MS);
    };

    const workerAsksToStart = (id: string) => {
      const booking = read(id);
      if (booking?.job.stage !== 'arrived' || booking.job.startRequested) return;
      update(id, { startRequested: true });
      notify(booking, {
        icon: 'tools',
        title: t('{name} wants to start the job', { name: firstName(booking.worker) }),
        text: t('Confirm the start when you are ready.'),
      });
    };

    const workerFinishes = (id: string, finishedAt = timestamp()) => {
      const booking = read(id);
      if (booking?.job.stage !== 'inProgress') return;
      update(
        id,
        { stage: 'completionRequested', finishedAt },
        createMessage('worker', t('The work is done. Please have a look.')),
      );
      notify(booking, {
        icon: 'check-circle-outline',
        title: t('{name} marked the work done', { name: firstName(booking.worker) }),
        text: t('Check the work and confirm that it is completed.'),
      });
    };

    const awaiting = (booking: Booking | undefined, action: JobAnswer) => {
      if (booking?.status !== 'confirmed') return false;
      return action === 'confirm_complete'
        ? booking.job.stage === 'completionRequested'
        : booking.job.stage === 'arrived' && booking.job.startRequested;
    };

    // HTTP and the booking:update echo can arrive in either order.
    const applyAnswer = (id: string, action: JobAnswer, row?: Record<string, unknown>) => {
      const booking = read(id);
      if (!booking || !awaiting(booking, action)) return;
      const demo = isDemoMode() && !isLiveBooking(id);
      if (!demo) {
        if (!isLiveBooking(id) || row?.id !== getServerBookingId(id) || row.worker_id !== booking.worker.id ||
            row.mode !== booking.type || row.status !== 'confirmed' || row.job_stage !== answers[action].stage ||
            row.start_requested !== 0) return;
        if (action === 'confirm_complete' && row.earnings_credited !== 1) return;
        if (action === 'confirm_start' && (!Number.isSafeInteger(row.started_at_ms) || Number(row.started_at_ms) <= 0)) return;
        pending.current.delete(id);
      }
      if (action === 'confirm_start') {
        const now = demo ? timestamp() : Number(row?.started_at_ms);
        update(
          id,
          { stage: 'inProgress', startRequested: false, startedAt: now },
          createMessage('system', t('Job started ▪ {time}', { time: formatClock(now) })),
        );
        if (demo) later(() => workerFinishes(id), DEMO_WORK_MS);
      } else if (action === 'refuse_start') {
        update(id, { startRequested: false }, createMessage('customer', t('Not yet, please wait a little.')));
        if (demo) later(() => workerAsksToStart(id), DEMO_ASK_AGAIN_MS);
      } else {
        update(
          id,
          { stage: 'completed' },
          createMessage('system', t('Job completed ▪ {duration}', { duration: formatDuration(jobSeconds(booking.job)) })),
        );
      }
    };

    const answer = async (id: string, action: JobAnswer) => {
      if (!awaiting(read(id), action) || pending.current.has(id)) return;
      if (!isLiveBooking(id)) {
        if (isDemoMode()) applyAnswer(id, action);
        return;
      }
      const request = answers[action].send(id);
      pending.current.set(id, request);
      const row = await request.catch(() => null);
      // A socket acknowledgement may already have cleared this particular request.
      if (pending.current.get(id) !== request) return;
      pending.current.delete(id);
      if (row) applyAnswer(id, action, row);
    };

    return {
      /** Call this once a booking is confirmed. */
      beginJob: (id: string) => {
        if (isDemoMode() && !isLiveBooking(id)) later(() => workerDeparts(id), DEMO_DEPART_MS);
      },
      confirmStart: (id: string) => answer(id, 'confirm_start'),
      refuseStart: (id: string) => answer(id, 'refuse_start'),
      confirmCompletion: (id: string) => answer(id, 'confirm_complete'),
      /** Saves the rating on the server, which updates the worker's rating. */
      rateWorker: (id: string, rating: number) => {
        const booking = read(id);
        if (booking?.job.stage !== 'completed' || booking.job.rating !== null) return;
        update(id, { rating });
        bookingsApi.rate(id, rating).catch(() => update(id, { rating: null }));
      },
      /** A worker step or a server-confirmed customer answer. */
      applyJobEvent: (serverEvent: ServerEvent) => {
        if (serverEvent.actor === 'customer') {
          const { event, payload } = serverEvent;
          if (event !== 'confirm_start' && event !== 'refuse_start' && event !== 'confirm_complete') return;
          const localId = getLocalBookingId(String(payload?.id ?? ''));
          if (localId) applyAnswer(localId, event, payload);
          return;
        }
        const id = getLocalBookingId(String(serverEvent.payload?.bookingId ?? ''));
        if (!id || read(id)?.status !== 'confirmed') return;
        switch (serverEvent.event) {
          case 'departed':
            workerDeparts(id);
            return;
          case 'arrived':
            workerArrives(id);
            return;
          case 'request_start':
            if (read(id)?.job.stage === 'departed') workerArrives(id);
            workerAsksToStart(id);
            return;
          case 'request_completion':
            workerFinishes(id, Number(serverEvent.payload?.finishedAt) || timestamp());
            return;
          default:
            return;
        }
      },
      /** The worker's shared position; moves the map marker by real distance covered. */
      applyWorkerLocation: (serverEvent: ServerEvent) => {
        const id = getLocalBookingId(String(serverEvent.payload?.bookingId ?? ''));
        const booking = id ? read(id) : undefined;
        if (!id || booking?.status !== 'confirmed') return;
        const latitude = Number(serverEvent.payload?.latitude);
        const longitude = Number(serverEvent.payload?.longitude);
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
        const home = getCustomerCoords();
        let { tripProgress, tripStartKm } = booking.job;
        if (home) {
          const km = haversineKm(latitude, longitude, home.latitude, home.longitude);
          if (tripStartKm === null || km > tripStartKm) tripStartKm = Math.max(km, 0.05);
          tripProgress = Math.min(Math.max(1 - km / tripStartKm, 0), 1) * 0.9;
        }
        update(id, { workerLocation: { latitude, longitude }, tripProgress, tripStartKm });
      },
    };
  }, [later, notify, patch, read]);
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
