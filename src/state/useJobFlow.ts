import { useMemo } from 'react';

import { t } from '../i18n';
import type { Booking } from '../data/bookings';
import { DEMO_TRIP_MS, jobSeconds, type ChatMessage, type Job } from '../data/job';
import { firstName } from '../data/workers';
import { formatClock, formatDuration } from '../utils/format';
import { bookingsApi, getCustomerCoords, getLocalBookingId, isLiveBooking } from '../services/customerBackend';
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

/**
 * A confirmed job. The worker departs, arrives and marks the work done. The timer only starts when
 * the customer confirms the start, and the job is only completed when the customer confirms that.
 */
export function useJobFlow({ read, patch }: Records<Booking>, notify: Notify) {
  const later = useTimers();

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

    const workerFinishes = (id: string) => {
      const booking = read(id);
      if (booking?.job.stage !== 'inProgress') return;
      update(
        id,
        { stage: 'completionRequested', finishedAt: timestamp() },
        createMessage('worker', t('The work is done. Please have a look.')),
      );
      notify(booking, {
        icon: 'check-circle-outline',
        title: t('{name} marked the work done', { name: firstName(booking.worker) }),
        text: t('Check the work and confirm that it is completed.'),
      });
    };

    return {
      /** Call this once a booking is confirmed. */
      beginJob: (id: string) => {
        if (isDemoMode() && !isLiveBooking(id)) later(() => workerDeparts(id), DEMO_DEPART_MS);
      },
      /** The worker may start, and the timer runs. */
      confirmStart: (id: string) => {
        if (!read(id)?.job.startRequested) return;
        const now = timestamp();
        bookingsApi.confirmStart(id).catch(() => {});
        update(
          id,
          { stage: 'inProgress', startRequested: false, startedAt: now },
          createMessage('system', t('Job started ▪ {time}', { time: formatClock(now) })),
        );
        if (isDemoMode() && !isLiveBooking(id)) later(() => workerFinishes(id), DEMO_WORK_MS);
      },
      /** "Not yet": the worker waits and can ask again. No new time is agreed here. */
      refuseStart: (id: string) => {
        if (!read(id)?.job.startRequested) return;
        update(
          id,
          { startRequested: false },
          createMessage('customer', t('Not yet, please wait a little.')),
        );
        if (isLiveBooking(id)) bookingsApi.refuseStart(id).catch(() => {});
        else if (isDemoMode()) later(() => workerAsksToStart(id), DEMO_ASK_AGAIN_MS);
      },
      /** Completes the job and closes its chat. */
      confirmCompletion: (id: string) => {
        const booking = read(id);
        if (booking?.job.stage !== 'completionRequested') return;
        bookingsApi.confirmComplete(id).catch(() => {});
        update(
          id,
          { stage: 'completed' },
          createMessage(
            'system',
            t('Job completed ▪ {duration}', { duration: formatDuration(jobSeconds(booking.job)) }),
          ),
        );
      },
      /** Saves the rating on the server, which updates the worker's rating. */
      rateWorker: (id: string, rating: number) => {
        const booking = read(id);
        if (booking?.job.stage !== 'completed' || booking.job.rating !== null) return;
        update(id, { rating });
        bookingsApi.rate(id, rating).catch(() => update(id, { rating: null }));
      },
      /** A real job step from the worker's phone. */
      applyJobEvent: (serverEvent: ServerEvent) => {
        const id = getLocalBookingId(String(serverEvent.payload?.bookingId ?? ''));
        if (!id || !read(id)) return;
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
            workerFinishes(id);
            return;
          default:
            return;
        }
      },
      /** The worker's shared position; moves the map marker by real distance covered. */
      applyWorkerLocation: (serverEvent: ServerEvent) => {
        const id = getLocalBookingId(String(serverEvent.payload?.bookingId ?? ''));
        const booking = id ? read(id) : undefined;
        if (!id || !booking) return;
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
