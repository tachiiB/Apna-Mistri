import { createContext, use, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { t } from '../i18n';
import { bookingTypeOf } from '../data/bookingType';
import {
  bookingFromRequest,
  bookingSlot,
  sampleBookings,
  type Booking,
} from '../data/bookings';
import type { Earnings } from '../data/earnings';
import type { ChatMessage, JobSession } from '../data/job';
import { isSupportKind, sampleNotifications, type AppNotification } from '../data/notifications';
import { sampleProfile, type WorkerProfile } from '../data/profile';
import { sampleRequests, type BookingRequest, type RequestSession } from '../data/requests';
import {
  formatSlot,
  sampleAvailability,
  slotsOverlap,
  type Availability,
  type TimeSlot,
} from '../data/schedule';
import type { SupportQuery } from '../data/support';
import { isDemoMode } from '../services/apiConfig';
import { connectLiveEvents, type ServerEvent } from '../services/liveEvents';
import { mapProfile, workerApi } from '../services/workerApi';
import { dedupe, loadNotifications, saveNotifications } from '../services/notificationStore';
import { useEarnings } from './useEarnings';
import { DEFAULT_SESSION, useJobFlow } from './useJobFlow';
import { useRequestFlow, type NewNotification } from './useRequestFlow';
import { useSupportFlow } from './useSupportFlow';

type RequestActions = ReturnType<typeof useRequestFlow>['requestActions'];
type JobActions = ReturnType<typeof useJobFlow>['jobActions'];
type SupportActions = ReturnType<typeof useSupportFlow>['supportActions'];

type WorkerState = RequestActions &
  JobActions &
  SupportActions & {
    notifications: AppNotification[];
    unreadCount: number;
    markRead: (id: string) => void;
    markTargetRead: (targetId: string) => void;
    markAllRead: () => void;
    alert: AppNotification | null;
    dismissAlert: () => void;

    /** Every request from the server (sample requests in demo mode). */
    requests: BookingRequest[];
    requestSessions: Record<string, RequestSession>;
    newRequestCount: number;

    profile: WorkerProfile;
    saveProfile: (profile: WorkerProfile) => void;
    availability: Availability;
    saveAvailability: (availability: Availability) => void;
    online: boolean;
    setOnline: (online: boolean) => void;
    findConflict: (slot: TimeSlot, requestId: string) => string | null;

    bookings: Booking[];
    sessionFor: (bookingId: string) => JobSession;

    earnings: Earnings;
    setMonthlyGoal: (goalPkr: number) => void;

    supportQueries: SupportQuery[];
    /** Refetch everything from the server (no-op in demo mode). */
    refresh: () => void;
  };

const WorkerContext = createContext<WorkerState | null>(null);

const mergeMessages = (local: ChatMessage[], server: ChatMessage[]): ChatMessage[] => {
  if (!server.length) return local;
  const serverIds = new Set(server.map(({ id }) => id));
  const pending = local.filter(
    (message) => !serverIds.has(message.id) && message.id.startsWith('sent-'),
  );
  // Server history is authoritative; keep only not-yet-acknowledged local sends.
  const acknowledged = pending.filter(
    (message) =>
      !server.some(
        (item) => item.from === message.from && item.text === message.text && message.text !== '',
      ),
  );
  return [...server, ...acknowledged];
};

/**
 * Real mode: requests, bookings, profile, availability, earnings and support
 * come from the unified backend and stay live over the WebSocket
 * (booking:update / job:event / chat:message, refetch on reconnect).
 * Demo mode (EXPO_PUBLIC_DEMO_MODE=1) keeps the original sample data/timers.
 */
export function WorkerProvider({ children }: { children: ReactNode }) {
  const demo = isDemoMode();
  const [notifications, setNotifications] = useState<AppNotification[]>(
    demo ? sampleNotifications : [],
  );
  const [alertId, setAlertId] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(demo ? 'demo' : null);
  const [hydratedFor, setHydratedFor] = useState<string | null>(null);
  const [profile, setProfile] = useState<Omit<WorkerProfile, 'jobCount'> & { jobCount?: number }>(
    () => demo ? sampleProfile : mapProfile({}),
  );
  const [availability, setAvailability] = useState(sampleAvailability);
  const [online, setOnlineState] = useState(false);
  const [requests, setRequests] = useState<BookingRequest[]>(demo ? sampleRequests : []);
  const [serverBookings, setServerBookings] = useState<Booking[]>(demo ? sampleBookings : []);
  const requestsRef = useRef(requests);
  useEffect(() => { requestsRef.current = requests; }, [requests]);
  const knownRequestIds = useRef<Set<string> | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback((item: NewNotification) => {
    const request = requestsRef.current.find(({ id }) => id === item.targetId);
    const added: AppNotification = {
      ...item,
      id: item.targetId.startsWith('admin-notice-')
        ? item.targetId
        : `n-${item.targetId}|${item.kind}|${item.title}`,
      bookingType: isSupportKind(item.kind)
        ? null
        : bookingTypeOf(request ? request.slot !== null : true),
      section: 'today',
      time: 'Just now',
      unread: true,
    };
    setNotifications((items) => dedupe([added, ...items]));
    setAlertId(added.id);
  }, []);
  const dismissAlert = useCallback(() => setAlertId(null), []);
  const markTargetRead = useCallback(
    (targetId: string) =>
      setNotifications((items) =>
        items.some((item) => item.unread && item.targetId === targetId)
          ? items.map((item) => (item.targetId === targetId ? { ...item, unread: false } : item))
          : items,
      ),
    [],
  );

  const { earnings, recordPayment, setMonthlyGoal, refreshEarnings } = useEarnings();

  useEffect(() => {
    if (!accountId || hydratedFor === accountId) return;
    const saved = loadNotifications<AppNotification>('worker', accountId);
    // Hydration from on-device storage.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNotifications((items) => dedupe([...items.filter((i) => !saved.some((s) => s.id === i.id)), ...saved]));
    setHydratedFor(accountId);
  }, [accountId, hydratedFor]);
  useEffect(() => {
    if (accountId && hydratedFor === accountId) saveNotifications('worker', accountId, notifications);
  }, [accountId, hydratedFor, notifications]);

  const refreshRef = useRef<() => void>(() => {});
  const scheduleRefresh = useCallback(() => {
    if (demo) return;
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => refreshRef.current(), 250);
  }, [demo]);

  const { requestSessions, requestActions, replaceRequestSessions, patchRequestSession } =
    useRequestFlow(notify, () => requestsRef.current, scheduleRefresh);
  const { jobs, jobActions, replaceJobs, patchJob } = useJobFlow(
    notify,
    recordPayment,
    scheduleRefresh,
  );
  const { queries, supportActions, replaceQueries, patchQuery } = useSupportFlow(
    notify,
    scheduleRefresh,
  );
  const sessionsRef = useRef(requestSessions);
  const jobsRef = useRef(jobs);
  const queriesRef = useRef(queries);
  useEffect(() => { sessionsRef.current = requestSessions; }, [requestSessions]);
  useEffect(() => { jobsRef.current = jobs; }, [jobs]);
  useEffect(() => { queriesRef.current = queries; }, [queries]);

  const refresh = useCallback(async () => {
    if (demo) return;
    const [reqResult, bookResult, profileResult, supportResult] = await Promise.allSettled([
      workerApi.requests(),
      workerApi.bookings(),
      workerApi.profile(),
      workerApi.supportQueries(),
    ]);
    void refreshEarnings();

    if (profileResult.status === 'fulfilled') {
      const data = profileResult.value;
      if (data.id && data.name.trim()) {
        setAccountId(data.id);
        setProfile(data);
      }
      if (data.availability) setAvailability(data.availability);
      if (data.online !== undefined) setOnlineState(data.online);
    }

    const nextRequests: BookingRequest[] = [];
    const nextSessions: Record<string, RequestSession> = {};
    const nextBookings: Booking[] = [];
    const nextJobs: Record<string, JobSession> = {};

    if (reqResult.status === 'fulfilled') {
      for (const { request, session } of reqResult.value) {
        nextRequests.push(request);
        nextSessions[request.id] = {
          ...session,
          messages: sessionsRef.current[request.id]?.messages ?? [],
        };
      }
    }
    if (bookResult.status === 'fulfilled') {
      for (const { booking, session, requestSession } of bookResult.value) {
        nextBookings.push(booking);
        const current = jobsRef.current[booking.id];
        nextJobs[booking.id] = {
          ...session, sent: current?.sent ?? [],
          workerLocation: current?.workerLocation ?? session.workerLocation,
        };
        if (!nextSessions[booking.id]) {
          nextSessions[booking.id] = {
            ...requestSession,
            messages: sessionsRef.current[booking.id]?.messages ?? [],
          };
        }
        if (!nextRequests.some(({ id }) => id === booking.id)) {
          // Confirmed bookings also appear as requests so chats keep working.
          nextRequests.push({
            id: booking.id,
            jobNumber: booking.id.toUpperCase(),
            received: 'Just now',
            category: booking.service,
            service: booking.service,
            slot: booking.urgent ? null : bookingSlot(booking),
            location: booking.location,
            estimatePkr: booking.agreedPricePkr,
            description: booking.job,
            customerName: booking.customerName,
            avatar: booking.avatar,
            chatAvatar: booking.chatAvatar,
            rating: booking.rating,
            customerSince: booking.customerSince,
            firstMessage: '',
            customerPhone: booking.customerPhone,
            latitude: booking.latitude,
            longitude: booking.longitude,
          });
        }
      }
    }
    if (reqResult.status === 'fulfilled' || bookResult.status === 'fulfilled') {
      // Notify about genuinely new requests (not the first load).
      const ids = new Set(nextRequests.map(({ id }) => id));
      if (knownRequestIds.current) {
        for (const request of nextRequests) {
          const session = nextSessions[request.id];
          if (!knownRequestIds.current.has(request.id) && session?.status === 'new') {
            notify({
              kind: request.slot ? 'scheduledRequest' : 'urgentRequest',
              title: t(request.slot ? 'New scheduled booking request' : 'New urgent booking request'),
              lines: [
                { text: `${request.service} ▪ ${request.slot ? formatSlot(request.slot) : t('Immediate')}`, strong: true },
                { text: request.location, pin: true },
                { text: request.description },
              ],
              action: t('View request'),
              targetId: request.id,
            });
          }
        }
      }
      knownRequestIds.current = ids;
      setRequests(nextRequests);
      requestsRef.current = nextRequests;
      replaceRequestSessions(nextSessions);
      setServerBookings(nextBookings);
      replaceJobs(nextJobs);

      // Chat history for open conversations.
      const chatIds = nextRequests
        .filter(({ id }) => {
          const status = nextSessions[id]?.status;
          return status && status !== 'new' && status !== 'declined';
        })
        .map(({ id }) => id);
      await Promise.allSettled(
        chatIds.map(async (id) => {
          const messages = await workerApi.messages(id);
          const current = sessionsRef.current[id];
          if (current) {
            patchRequestSession(id, { messages: mergeMessages(current.messages, messages) });
          }
          const job = jobsRef.current[id];
          if (job) patchJob(id, { sent: mergeMessages(job.sent, messages.filter((m) => m.from === 'worker')) });
        }),
      );
    }

    if (supportResult.status === 'fulfilled') {
      const next: Record<string, SupportQuery> = {};
      for (const query of supportResult.value) {
        next[query.id] = { ...query, messages: queriesRef.current[query.id]?.messages ?? [] };
      }
      // Keep a just-submitted local query the server list does not show yet.
      for (const query of Object.values(queriesRef.current)) {
        if (!next[query.id] && query.status === 'sending') next[query.id] = query;
      }
      replaceQueries(next);
      await Promise.allSettled(
        Object.values(next)
          .filter(({ status }) => status === 'accepted')
          .map(async (query) => {
            const messages = await workerApi.supportMessages(query.id);
            const current = queriesRef.current[query.id];
            if (current) patchQuery(query.id, { messages: mergeMessages(current.messages, messages) });
          }),
      );
    }
  }, [
    demo,
    notify,
    patchJob,
    patchQuery,
    patchRequestSession,
    refreshEarnings,
    replaceJobs,
    replaceQueries,
    replaceRequestSessions,
  ]);
  useEffect(() => { refreshRef.current = () => void refresh(); }, [refresh]);

  const onAdminNotice = useEffectEvent(({ payload }: ServerEvent) => {
    const { id, title, body } = payload ?? {};
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 ||
        typeof title !== 'string' || !title.trim() || typeof body !== 'string' || !body.trim()) return;
    const targetId = 'admin-notice-' + id;
    if (notifications.some(item => item.targetId === targetId)) return;
    notify({ kind: 'supportMessage', title, lines: [{ text: body }], action: t('Notifications'), targetId });
  });

  useEffect(() => {
    if (demo) return;
    // Initial server sync; state updates land after the network replies.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
    const onEvent = (event: ServerEvent) => {
      if (event.type === 'notification' && event.actor === 'admin') return onAdminNotice(event);
      if (
        event.type === 'booking:update' ||
        event.type === 'booking:created' ||
        event.type === 'urgent:request' ||
        event.type === 'job:event' ||
        event.type === 'chat:message' ||
        event.type.startsWith('support')
      ) {
        if (event.type === 'chat:message' && event.actor === 'customer') {
          const payload = event.payload ?? {};
          const targetId = String(payload.booking_id ?? payload.bookingId ?? '');
          const request = requestsRef.current.find(({ id }) => id === targetId);
          if (request) {
            notify({
              kind: 'message',
              title: t('New message from a customer'),
              lines: [
                { text: `${request.customerName}: “${String(payload.text ?? '')}”`, strong: true },
                { text: request.description },
              ],
              action: t('Reply'),
              targetId,
            });
          }
        }
        scheduleRefresh();
      }
    };
    const disconnect = connectLiveEvents(onEvent, scheduleRefresh);
    return () => {
      disconnect();
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [demo, notify, refresh, scheduleRefresh]);

  const schedule = useMemo(() => {
    const sessionFor = (id: string) => jobs[id] ?? DEFAULT_SESSION;
    const bookings = demo
      ? [
          ...sampleBookings,
          ...sampleRequests.flatMap((request) => {
            const session = requestSessions[request.id];
            return session?.status === 'confirmed' && session.agreedPricePkr !== null
              ? [bookingFromRequest(request, session.slot, session.agreedPricePkr)]
              : [];
          }),
        ]
      : [
          ...serverBookings,
          // A request confirmed locally before the refetch lands.
          ...requests.flatMap((request) => {
            const session = requestSessions[request.id];
            return session?.status === 'confirmed' &&
              session.agreedPricePkr !== null &&
              !serverBookings.some(({ id }) => id === request.id)
              ? [bookingFromRequest(request, session.slot, session.agreedPricePkr)]
              : [];
          }),
        ];

    const findConflict = (slot: TimeSlot, requestId: string) => {
      for (const booking of bookings) {
        const taken = bookingSlot(booking);
        if (!taken || sessionFor(booking.id).stage === 'completed') continue;
        if (slotsOverlap(taken, slot)) {
          return t('You are booked then: {customerName}, {slot}.', {
            customerName: booking.customerName,
            slot: formatSlot(taken),
          });
        }
      }
      for (const { id, customerName } of requests) {
        const proposal = requestSessions[id]?.proposal;
        if (id !== requestId && proposal && slotsOverlap(proposal, slot)) {
          return t('You already proposed that time to {customerName}: {slot}.', {
            customerName,
            slot: formatSlot(proposal),
          });
        }
      }
      return null;
    };

    return { bookings, sessionFor, findConflict };
  }, [demo, jobs, requestSessions, requests, serverBookings]);

  const saveProfile = useCallback(
    (next: WorkerProfile) => {
      if (!accountId) return;
      setProfile(next);
      if (!demo) workerApi.saveProfile(next).catch(() => scheduleRefresh());
    },
    [accountId, demo, scheduleRefresh],
  );
  const saveAvailability = useCallback(
    (next: Availability) => {
      setAvailability(next);
      if (!demo) workerApi.saveAvailability(next).catch(() => scheduleRefresh());
    },
    [demo, scheduleRefresh],
  );
  const setOnline = useCallback(
    (next: boolean) => {
      setOnlineState(next);
      if (!demo) workerApi.setOnline(next).catch(() => scheduleRefresh());
    },
    [demo, scheduleRefresh],
  );

  const value = useMemo<WorkerState>(
    () => ({
      notifications,
      unreadCount: notifications.filter((item) => item.unread).length,
      markRead: (id) =>
        setNotifications((items) =>
          items.map((item) => (item.id === id ? { ...item, unread: false } : item)),
        ),
      markTargetRead,
      markAllRead: () =>
        setNotifications((items) => items.map((item) => ({ ...item, unread: false }))),
      alert: notifications.find((item) => item.id === alertId && item.unread) ?? null,
      dismissAlert,

      requests,
      requestSessions,
      newRequestCount: Object.values(requestSessions).filter(({ status }) => status === 'new')
        .length,
      ...requestActions,

      profile: { ...profile, jobCount: earnings.lifetimeJobs || profile.jobCount || 0 },
      saveProfile,
      availability,
      saveAvailability,
      online,
      setOnline,

      ...schedule,
      ...jobActions,

      earnings,
      setMonthlyGoal,

      supportQueries: Object.values(queries).reverse(),
      ...supportActions,
      refresh: scheduleRefresh,
    }),
    [
      notifications,
      alertId,
      dismissAlert,
      markTargetRead,
      requests,
      requestSessions,
      requestActions,
      profile,
      saveProfile,
      availability,
      saveAvailability,
      online,
      setOnline,
      schedule,
      jobActions,
      earnings,
      setMonthlyGoal,
      queries,
      supportActions,
      scheduleRefresh,
    ],
  );

  return <WorkerContext value={value}>{children}</WorkerContext>;
}

export function useWorker() {
  const state = use(WorkerContext);
  if (!state) throw new Error('useWorker must be used inside WorkerProvider');
  return state;
}
