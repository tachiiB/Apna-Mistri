import { coordinates } from '@apna-mistri/job-map/coordinates';
import { useEffect, useMemo, useRef } from 'react';
import * as Location from 'expo-location';

import { t } from '../i18n';
import type { Booking } from '../data/bookings';
import type { Payment } from '../data/earnings';
import { sampleSession, type ChatImage, type JobSession, type JobStage } from '../data/job';
import { formatClock, formatWeekday } from '../utils/format';
import { isDemoMode } from '../services/apiConfig';
import { mapJobSession, workerApi } from '../services/workerApi';
import { useRecords, useTimers } from './hooks';
import { createMessage } from './messages';
import type { NewNotification } from './useRequestFlow';

/**
 * BACKEND(start-approval, completion-approval), demo only: the customer "answers" by
 * itself after this long. Replace the `later` calls below with the real customer events.
 */
const DEMO_START_REPLY_MS = 2500;
const DEMO_COMPLETION_REPLY_MS = 6000;

export const DEFAULT_SESSION = sampleSession('confirmed');
const sampleSessions = () => ({ 'am-4812': sampleSession('completed') });

/** Sent to the customer by itself when the worker leaves. */
const departureMessage = () =>
  createMessage('worker', t('On my way.'), {
    note: t('Departed for your location.'),
    stage: 'departed',
  });

/**
 * A confirmed job: confirmed -> departed -> arrived -> inProgress -> completionRequested
 * -> completed.
 */
export function useJobFlow(
  notify: (notification: NewNotification) => void,
  recordPayment: (payment: Payment) => void,
  onServerChange: () => void = () => {},
) {
  const demo = isDemoMode();
  const { records, read, patch, replaceAll } = useRecords<JobSession>(
    demo ? sampleSessions : () => ({}),
    DEFAULT_SESSION,
  );
  const later = useTimers();
  const pending = useRef(new Set<string>());
  // One foreground watch per trip, including while the permission dialog is open.
  const watches = useRef(new Map<string, { sub?: Location.LocationSubscription }>());
  useEffect(() => {
    if (demo) return;
    const current = watches.current;
    for (const [id, watch] of current) {
      if (records[id]?.stage === 'departed') continue;
      current.delete(id);
      watch.sub?.remove();
    }
    for (const [id, job] of Object.entries(records)) {
      if (job.stage !== 'departed' || current.has(id)) continue;
      const watch: { sub?: Location.LocationSubscription } = {};
      let lastSent = 0;
      const active = () => current.get(id) === watch && read(id)?.stage === 'departed';
      current.set(id, watch);
      void (async () => {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (!active()) return;
        if (status !== 'granted') {
          current.delete(id);
          return;
        }
        const sub = await Location.watchPositionAsync(
          { accuracy: Location.Accuracy.Balanced, distanceInterval: 20, timeInterval: 10000 },
          (pos) => {
            const now = Date.now();
            const point = coordinates(pos.coords.latitude, pos.coords.longitude);
            if (!point || !active() || now - lastSent < 10000) return;
            lastSent = now;
            patch(id, { workerLocation: point });
            workerApi.event(id, 'location', point).catch(() => {});
          },
        );
        if (active()) watch.sub = sub;
        else sub.remove();
      })().catch(() => { if (active()) current.delete(id); });
    }
  }, [records, demo, patch, read]);
  useEffect(() => {
    const current = watches.current;
    return () => {
      for (const watch of current.values()) watch.sub?.remove();
      current.clear();
    };
  }, []);

  const actions = useMemo(() => {
    const advance = async (
      id: string,
      event: 'departed' | 'arrived' | 'request_start' | 'request_completion',
      from: JobStage,
      stage: JobStage,
    ) => {
      const session = read(id);
      if (session?.stage !== from || session.startRequested || pending.current.has(id)) return false;
      const startRequested = event === 'request_start';
      let confirmed: JobSession | undefined;
      if (!demo) {
        pending.current.add(id);
        try {
          const row = await workerApi.event(id, event) as Record<string, unknown>;
          if (row?.id !== id || row.status !== 'confirmed' || row.job_stage !== stage ||
              row.start_requested !== Number(startRequested)) return false;
          confirmed = mapJobSession(row);
        } catch {
          return false;
        } finally {
          pending.current.delete(id);
          onServerChange();
        }
      }
      // The live refresh may have advanced the job while the POST was in flight.
      const current = read(id);
      if (current?.stage !== from || current.startRequested) return false;
      const changes: Partial<JobSession> = { stage, startRequested };
      if (event === 'departed') {
        changes.departedAt = confirmed?.departedAt ?? Date.now();
        changes.sent = [...current.sent, departureMessage()];
      } else if (event === 'request_completion') {
        const now = Date.now();
        changes.elapsed = confirmed?.elapsed ?? current.elapsed + Math.floor((now - (current.runningSince ?? now)) / 1000);
        changes.runningSince = null;
      }
      patch(id, changes);
      return true;
    };

    return {
      /** Jump straight to a stage, filled with the sample times. */
      openStage: (id: string, stage: JobStage) => {
        if (!demo) return; // Deep-link stage jumps are a demo presentation aid.
        const now = Date.now();
        patch(id, {
          ...sampleSession(stage),
          departedAt: stage === 'departed' ? now : null,
          sent: stage === 'departed' ? [departureMessage()] : [],
          runningSince: stage === 'inProgress' ? now : null,
        });
      },
      depart: (id: string) => advance(id, 'departed', 'confirmed', 'departed'),
      arrive: (id: string) => advance(id, 'arrived', 'departed', 'arrived'),
      requestStart: async ({ id, customerName, job }: Booking) => {
        if (!(await advance(id, 'request_start', 'arrived', 'arrived')) || !demo) return;
        later(() => {
          const current = read(id);
          if (current?.stage !== 'arrived' || !current.startRequested) return;
          const now = Date.now();
          patch(id, {
            stage: 'inProgress',
            startRequested: false,
            startedAt: formatClock(now),
            startedDay: formatWeekday(now),
            elapsed: 0,
            runningSince: now,
          });
          notify({
            kind: 'jobStarted',
            title: t('Job started'),
            lines: [
              { text: t('The customer approved. The timer is running.'), strong: true },
              { text: `${customerName} ▪ ${t(job)}` },
            ],
            action: t('View job'),
            targetId: id,
          });
        }, DEMO_START_REPLY_MS);
      },
      // BACKEND(completion-unanswered): nothing happens when the customer never confirms.
      requestCompletion: async ({ id, customerName, job, agreedPricePkr }: Booking) => {
        if (!(await advance(id, 'request_completion', 'inProgress', 'completionRequested')) || !demo) return;
        later(() => {
          if (read(id)?.stage !== 'completionRequested') return;
          const completedAt = Date.now();
          patch(id, { stage: 'completed', completedAt: formatClock(completedAt) });
          // The customer pays the worker directly, so a confirmed job counts as earned.
          recordPayment({ bookingId: id, amountPkr: agreedPricePkr, completedAt });
          notify({
            kind: 'jobConfirmed',
            title: t('Customer confirmed job completion'),
            lines: [
              { text: t('Job completed'), strong: true },
              { text: `${customerName} ▪ ${t(job)}` },
            ],
            action: t('View job'),
            targetId: id,
          });
        }, DEMO_COMPLETION_REPLY_MS);
      },
      sendJobMessage: (id: string, text: string, image?: ChatImage) => {
        const session = read(id) ?? DEFAULT_SESSION;
        // BACKEND(messages): send this to the customer. The chat closes with the job.
        if (session.stage === 'completed') return;
        patch(id, {
          sent: [...session.sent, createMessage('worker', text, { stage: session.stage, image })],
        });
        if (!demo) workerApi.sendMessage(id, text, image?.uri).then(onServerChange, onServerChange);
      },
    };
  }, [demo, later, notify, onServerChange, patch, read, recordPayment]);

  return { jobs: records, jobActions: actions, replaceJobs: replaceAll, patchJob: patch };
}
