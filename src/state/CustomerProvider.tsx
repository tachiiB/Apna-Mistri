import { coordinates } from '@apna-mistri/job-map/coordinates';
import { createContext, use, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode } from 'react';

import { t } from '../i18n';
import { isClosed, type Booking } from '../data/bookings';
import { isAdminNotice, type AppNotification } from '../data/notifications';
import { sampleProfile, type CustomerProfile } from '../data/profile';
import { ADMIN_SUPPORT_NAME, describeQuery, type SupportQuery } from '../data/support';
import {
  customerDataApi, getLocalBookingId, getServerBookingId, profileApi, registerServerBooking,
  setServerBookingId, type ServerBookingRow,
} from '../services/customerBackend';
import { connectLiveEvents, type ServerEvent } from '../services/liveEvents';
import { bookingFromRow, loadCustomerData, scheduledRequestId } from '../services/loadCustomerData';
import { useRecords } from './hooks';
import { dedupe, loadNotifications, saveNotifications } from '../services/notificationStore';
import { isDemoMode } from '../services/demoMode';
import { useBookingFlow, type NewNotification, type Notify } from './useBookingFlow';
import { useJobFlow } from './useJobFlow';
import type { UrgentTalk } from './useNegotiation';
import { useSupportFlow, type NotifySupport } from './useSupportFlow';

type CustomerState = Omit<ReturnType<typeof useBookingFlow>, 'applyWorkerEvent' | 'applyWorkerMessage'> &
  Omit<ReturnType<typeof useJobFlow>, 'beginJob' | 'applyJobEvent' | 'applyWorkerLocation'> &
  Omit<ReturnType<typeof useSupportFlow>, 'applySupportStatus' | 'applyAdminMessage'> & {
    watchTalk: (talk: UrgentTalk) => () => void;
    profile: CustomerProfile;
    saveProfile: (profile: CustomerProfile) => void;
    /** Newest first. */
    bookings: Booking[];
    /** Newest first. */
    supportQueries: SupportQuery[];
    /** What the workers and Admin Support did, newest first. A removed booking takes its notifications with it. */
    notifications: AppNotification[];
    unreadCount: number;
    /** Marks everything about one booking or support query as read. */
    markTargetRead: (targetId: string) => void;
    markAllRead: () => void;
    /** The notification shown as a banner, until it is read or the banner is gone. */
    alert: AppNotification | null;
    dismissAlert: () => void;
  };

const CustomerContext = createContext<CustomerState | null>(null);

/**
 * The customer's profile, bookings, support queries and notifications.
 * Bookings/support load from the server on start, so a restart loses nothing.
 */
export function CustomerProvider({ children }: { children: ReactNode }) {
  const [received, setReceived] = useState<AppNotification[]>([]);
  const [profile, setProfile] = useState<CustomerProfile>(() =>
    isDemoMode() ? sampleProfile : { name: '', phone: '', address: '', photoUri: null },
  );
  const [alertId, setAlertId] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(isDemoMode() ? 'demo' : null);
  const [hydratedFor, setHydratedFor] = useState<string | null>(null);

  useEffect(() => {
    profileApi
      .load()
      .then((p) => {
        if (p?.id && typeof p.full_name === 'string' && p.full_name.trim() &&
            typeof p.phone === 'string' && typeof p.address === 'string') {
          setAccountId(p.id);
          setProfile({
            name: p.full_name,
            phone: p.phone,
            address: p.address,
            coords: p.has_pin ? coordinates(p.latitude, p.longitude) : undefined,
            photoUri: p.profile_photo || null,
          });
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!accountId || hydratedFor === accountId) return;
    const saved = loadNotifications<AppNotification>('customer', accountId);
    // A replay can race profile loading. Keep the saved read state for that admin ID.
    const savedIds = new Set(saved.map(item => item.id));
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReceived((items) => dedupe([
      ...items.filter(item => !isAdminNotice(item.targetId) || !savedIds.has(item.id)),
      ...saved,
    ]));
    setHydratedFor(accountId);
  }, [accountId, hydratedFor]);
  useEffect(() => {
    if (accountId && hydratedFor === accountId) saveNotifications('customer', accountId, received);
  }, [accountId, hydratedFor, received]);

  const saveProfile = useCallback((next: CustomerProfile) => {
    if (!accountId) return;
    setProfile(next);
    profileApi.save(next.name, next.address, next.coords).catch(() => {});
  }, [accountId]);

  const add = useCallback(
    (item: NewNotification & Pick<AppNotification, 'targetId' | 'bookingType' | 'about'>) => {
      const id = isAdminNotice(item.targetId)
        ? item.targetId
        : `n-${item.targetId}|${item.title}|${item.text}`;
      const added = { ...item, id, sentAt: Date.now(), unread: true };
      setReceived((items) => dedupe([added, ...items]));
      // BACKEND(push-alerts): the banner only works while the app is open.
      setAlertId(added.id);
    },
    [],
  );
  const notify: Notify = useCallback(
    ({ id, type, worker, category }, item) =>
      add({ ...item, targetId: getServerBookingId(id), bookingType: type, about: `${worker.name} · ${t(category)}` }),
    [add],
  );
  const notifySupport: NotifySupport = useCallback(
    (query, item) =>
      add({
        ...item,
        targetId: isDemoMode() ? query.id : query.referenceId ?? query.id,
        bookingType: null,
        about: describeQuery(query),
      }),
    [add],
  );
  const dismissAlert = useCallback(() => setAlertId(null), []);
  const markAllRead = useCallback(
    () => setReceived((items) => items.map((item) => ({ ...item, unread: false }))),
    [],
  );

  const store = useRecords<Booking>();
  const { beginJob, applyJobEvent, applyWorkerLocation, ...job } = useJobFlow(store, notify);
  const flow = useBookingFlow(store, notify, beginJob);

  const supportStore = useRecords<SupportQuery>();
  const { applySupportStatus, applyAdminMessage, ...support } = useSupportFlow(supportStore, notifySupport);

  // Saved bookings/support from the server (newest first from the API).
  const addBookingRecord = store.add;
  const addSupportRecord = supportStore.add;
  const readBookingRecord = store.read;
  const readSupportRecord = supportStore.read;
  const patchBookingRecord = store.patch;
  const activeTalk = useRef<UrgentTalk | null>(null);
  const watchTalk = useCallback((talk: UrgentTalk) => {
    activeTalk.current = talk;
    return () => { if (activeTalk.current === talk) activeTalk.current = null; };
  }, []);
  // A live update can arrive while startup is still fetching the booking's messages.
  const duringLoad = useRef<Map<string, ServerBookingRow> | null>(new Map());
  const applyAdminBooking = useCallback((row: ServerBookingRow, lookup = readBookingRecord) => {
    const talk = activeTalk.current;
    if (talk && row.mode === 'urgent' && row.idempotency_key === talk.key &&
        (row.worker_id !== talk.workerId || row.status === 'ended' || row.status === 'declined')) {
      // Hand off to the same customer booking screen used after a restart.
      const id = registerServerBooking(row.id);
      if (!readBookingRecord(id)) addBookingRecord(bookingFromRow(row, id, talk.messages()));
      activeTalk.current = null;
      talk.openBooking(id);
    }
    // A scheduled request can also be reassigned before its create response arrives.
    const id = getLocalBookingId(row.id) ?? scheduledRequestId(row);
    const current = id ? lookup(id) : undefined;
    if (!id || !current) {
      duringLoad.current?.set(row.id, row);
      return;
    }
    if (current.type !== row.mode || isClosed(current) || current.job.stage === 'completed') return;
    const reassigned = current.worker.id !== (row.worker_id ?? '');
    if (!reassigned && row.status !== 'ended' && row.status !== 'declined') return;
    const serverId = getServerBookingId(id);
    if (serverId === id) setServerBookingId(id, row.id);
    else if (serverId !== row.id) return;
    const next = bookingFromRow(row, id, current.messages);
    patchBookingRecord(id, { ...next, search: { ...current.search, worker: next.worker } });
  }, [addBookingRecord, patchBookingRecord, readBookingRecord]);

  useEffect(() => {
    if (isDemoMode()) return;
    let active = true;
    loadCustomerData()
      .then(({ bookings, supportQueries }) => {
        if (!active) return;
        [...bookings].reverse().forEach((b) => {
          if (!readBookingRecord(b.id)) addBookingRecord(b);
        });
        [...supportQueries].reverse().forEach((q) => {
          if (!readSupportRecord(q.id)) addSupportRecord(q);
        });
        const pending = duringLoad.current;
        duringLoad.current = null;
        pending?.forEach(row => applyAdminBooking(row));
      })
      .catch(() => { if (active) duringLoad.current = null; });
    return () => { active = false; };
  }, [addBookingRecord, addSupportRecord, readBookingRecord, readSupportRecord, applyAdminBooking]);

  const onAdminNotice = useEffectEvent(({ payload }: ServerEvent) => {
    const { id, title, body } = payload ?? {};
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 ||
        typeof title !== 'string' || !title.trim() || typeof body !== 'string' || !body.trim()) return;
    const targetId = 'admin-notice-' + id;
    if (received.some(item => item.targetId === targetId)) return;
    add({ targetId, bookingType: null, icon: 'bell-outline', title, text: body, about: ADMIN_SUPPORT_NAME });
  });

  // Index once per reconnect instead of scanning the entire local list for each row.
  const reconcileBookings = useEffectEvent((rows: ServerBookingRow[], owner: string, newer: Set<string>) => {
    const current = new Map(store.records.map(b => [b.id, b]));
    const lookup = (id: string) => current.get(id);
    for (const row of rows) {
      if (row.customer_id === owner && !newer.has(row.id)) applyAdminBooking(row, lookup);
    }
  });

  // A confirmed job update can reach this socket even if the HTTP reply is lost.
  const { applyWorkerEvent, applyWorkerMessage } = flow;
  useEffect(() => {
    let owner: string | undefined;
    let syncing: Set<string> | undefined;
    const stop = connectLiveEvents((event) => {
      if (event.type === 'connected' && event.role === 'customer' && event.userId) {
        if (owner === event.userId) {
          // Reconcile a gap once per reconnect. A newer live row always wins.
          const newer = new Set<string>();
          syncing = newer;
          void customerDataApi.listBookings().then(rows => {
            if (syncing === newer && owner) reconcileBookings(rows, owner, newer);
          }).catch(() => {}).finally(() => { if (syncing === newer) syncing = undefined; });
        }
        if (owner !== event.userId) syncing = undefined;
        owner = event.userId;
      }
      if (event.type === 'booking:update' && event.actor === 'admin' && event.event === 'admin_update') {
        const row = event.payload;
        if (!owner || row?.customer_id !== owner || typeof row.id !== 'string' || !row.id ||
            (row.mode !== 'urgent' && row.mode !== 'scheduled') ||
            (row.worker_id !== null && (typeof row.worker_id !== 'string' || !row.worker_id ||
              typeof row.worker_name !== 'string' || !row.worker_name)) ||
            !['waiting', 'negotiating', 'timePending', 'confirmed', 'ended', 'declined'].includes(String(row.status))) return;
        syncing?.add(row.id);
        applyAdminBooking({ ...row, id: row.id });
        return;
      }
      if (event.type === 'notification' && event.actor === 'admin') return onAdminNotice(event);
      if (event.actor === 'customer') {
        if (event.type !== 'booking:update') return;
        if (event.event === 'missed_time' || event.event === 'refuse_time' || event.event === 'propose_time') {
          applyWorkerEvent(event);
        } else applyJobEvent(event);
        return;
      }
      if (event.type === 'booking:update' && event.actor === 'worker') applyWorkerEvent(event);
      else if (event.type === 'chat:message' && event.actor === 'worker') applyWorkerMessage(event);
      else if (event.type === 'job:event' && event.actor === 'worker') applyJobEvent(event);
      else if (event.type === 'worker:location') applyWorkerLocation(event);
      else if (event.type === 'support:accepted' || event.type === 'support:status' || event.type === 'connected') {
        void applySupportStatus(event);
      } else if (event.type === 'support:message' && event.actor === 'admin') applyAdminMessage(event);
    });
    return () => { syncing = undefined; stop(); };
  }, [
    applyAdminBooking, applyWorkerEvent, applyWorkerMessage, applyJobEvent, applyWorkerLocation,
    applySupportStatus, applyAdminMessage,
  ]);

  // Persist server IDs. Only expose the current screen IDs of records the customer still has.
  const resolveTarget = useMemo(() => {
    const bookings = new Map<string, string>();
    const queries = new Map<string, string>();
    for (const { id, originalRequestId } of store.records) {
      bookings.set(id, id);
      bookings.set(getServerBookingId(id), id);
      if (originalRequestId) bookings.set(originalRequestId, id);
    }
    for (const { id, referenceId } of supportStore.records) {
      queries.set(id, id);
      if (referenceId) queries.set(referenceId, id);
    }
    return ({ targetId, bookingType, about }: AppNotification) => {
      if (bookingType !== null) return bookings.get(targetId);
      if (isAdminNotice(targetId)) return targetId;
      if (queries.has(targetId)) return queries.get(targetId);
      // Older support alerts kept the exact ticket reference only in describeQuery().
      const ref = /^query-\d+-\d+$/.test(targetId) && / · (SUP-[A-Z0-9]+)$/.exec(about);
      return ref ? queries.get(ref[1]) : undefined;
    };
  }, [store.records, supportStore.records]);
  const markTargetRead = useCallback(
    (targetId: string) =>
      setReceived((items) =>
        items.map((item) => (resolveTarget(item) === targetId ? { ...item, unread: false } : item)),
      ),
    [resolveTarget],
  );
  const notifications = useMemo(() => received.flatMap(item => {
    const targetId = resolveTarget(item);
    return targetId ? [{ ...item, targetId }] : [];
  }), [received, resolveTarget]);
  const unread = notifications.filter((item) => item.unread);

  return (
    <CustomerContext
      value={{
        bookings: store.records,
        watchTalk,
        ...flow,
        ...job,
        profile,
        saveProfile,
        supportQueries: supportStore.records,
        ...support,
        notifications,
        unreadCount: unread.length,
        markTargetRead,
        markAllRead,
        alert: unread.find(({ id }) => id === alertId) ?? null,
        dismissAlert,
      }}
    >
      {children}
    </CustomerContext>
  );
}

export function useCustomer() {
  const state = use(CustomerContext);
  if (!state) throw new Error('useCustomer needs a CustomerProvider');
  return state;
}
