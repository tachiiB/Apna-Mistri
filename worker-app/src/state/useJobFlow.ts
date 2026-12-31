import { useMemo } from 'react';

import { t } from '../i18n';
import type { Booking } from '../data/bookings';
import type { Payment } from '../data/earnings';
import { sampleSession, type ChatImage, type JobSession, type JobStage } from '../data/job';
import { formatClock, formatWeekday } from '../utils/format';
import { isDemoMode } from '../services/apiConfig';
import { workerApi, type WorkerEvent } from '../services/workerApi';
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
  getProfileCoords: () => { latitude: number; longitude: number } | null = () => null,
) {
  const demo = isDemoMode();
  const { records, read, patch, replaceAll } = useRecords<JobSession>(
    demo ? sampleSessions : () => ({}),
    DEFAULT_SESSION,
  );
  const later = useTimers();
  const report = (id: string, event: WorkerEvent, extra: Record<string, unknown> = {}) => {
    if (demo) return;
    workerApi.event(id, event, extra).then(onServerChange, onServerChange);
  };
  /** GPS when the device offers it, otherwise the profile coordinates. */
  const reportLocation = (id: string) => {
    if (demo) return;
    const fallback = getProfileCoords();
    const send = (coords: { latitude: number; longitude: number } | null) => {
      if (coords) report(id, 'location', coords);
    };
    const geo = (
      globalThis as {
        navigator?: {
          geolocation?: {
            getCurrentPosition: (
              ok: (pos: { coords: { latitude: number; longitude: number } }) => void,
              err?: () => void,
              opts?: Record<string, unknown>,
            ) => void;
          };
        };
      }
    ).navigator?.geolocation;
    if (geo) {
      geo.getCurrentPosition(
        (pos) => send({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
        () => send(fallback),
        { timeout: 5000 },
      );
    } else {
      send(fallback);
    }
  };

  const actions = useMemo(() => {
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
      depart: (id: string) => {
        const session = read(id);
        if (session?.stage !== 'confirmed') return;
        patch(id, {
          stage: 'departed',
          departedAt: Date.now(),
          sent: [...session.sent, departureMessage()],
        });
        report(id, 'departed');
        reportLocation(id);
      },
      arrive: (id: string) => {
        if (read(id)?.stage === 'departed') {
          patch(id, { stage: 'arrived' });
          report(id, 'arrived');
          reportLocation(id);
        }
      },
      /** The timer only starts once the customer has approved. */
      // BACKEND(start-refused): the customer can also answer "Not yet".
      requestStart: ({ id, customerName, job }: Booking) => {
        const session = read(id);
        if (session?.stage !== 'arrived' || session.startRequested) return;
        patch(id, { startRequested: true });
        report(id, 'request_start');
        if (!demo) return;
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
      requestCompletion: ({ id, customerName, job, agreedPricePkr }: Booking) => {
        const session = read(id);
        if (session?.stage !== 'inProgress') return;
        const now = Date.now();
        const running = Math.floor((now - (session.runningSince ?? now)) / 1000);
        patch(id, {
          stage: 'completionRequested',
          elapsed: session.elapsed + running,
          runningSince: null,
        });
        report(id, 'request_completion');
        // The job is only completed once the customer has confirmed.
        if (!demo) return;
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [later, notify, patch, read, recordPayment]);

  return { jobs: records, jobActions: actions, replaceJobs: replaceAll, patchJob: patch };
}
