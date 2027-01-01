import { createContext, use, useCallback, useEffect, useEffectEvent, useMemo, useState, type ReactNode } from 'react';

import { t } from '../i18n';
import type { Booking } from '../data/bookings';
import { isAdminNotice, type AppNotification } from '../data/notifications';
import { sampleProfile, type CustomerProfile } from '../data/profile';
import { ADMIN_SUPPORT_NAME, describeQuery, type SupportQuery } from '../data/support';
import { getServerBookingId, profileApi, setCustomerCoords } from '../services/customerBackend';
import { connectLiveEvents, type ServerEvent } from '../services/liveEvents';
import { loadCustomerData } from '../services/loadCustomerData';
import { useRecords } from './hooks';
import { dedupe, loadNotifications, saveNotifications } from '../services/notificationStore';
import { isDemoMode } from '../services/demoMode';
import { useBookingFlow, type NewNotification, type Notify } from './useBookingFlow';
import { useJobFlow } from './useJobFlow';
import { useSupportFlow, type NotifySupport } from './useSupportFlow';

type CustomerState = Omit<ReturnType<typeof useBookingFlow>, 'applyWorkerEvent' | 'applyWorkerMessage'> &
  Omit<ReturnType<typeof useJobFlow>, 'beginJob' | 'applyJobEvent' | 'applyWorkerLocation'> &
  Omit<ReturnType<typeof useSupportFlow>, 'applySupportStatus' | 'applyAdminMessage'> & {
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
  const [profile, setProfile] = useState(sampleProfile);
  const [alertId, setAlertId] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(isDemoMode() ? 'demo' : null);
  const [hydratedFor, setHydratedFor] = useState<string | null>(null);

  useEffect(() => {
    profileApi
      .load()
      .then((p) => {
        if (p) {
          if (p.id) setAccountId(p.id);
          if (typeof p.latitude === 'number' && typeof p.longitude === 'number') {
            setCustomerCoords({ latitude: p.latitude, longitude: p.longitude });
          }
          setProfile((prev) => ({
            ...prev,
            name: p.full_name,
            phone: p.phone,
            address: p.address,
            photoUri: p.profile_photo || null,
          }));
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
    setProfile(next);
    profileApi.save(next.name, next.address).catch(() => {});
  }, []);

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
  useEffect(() => {
    loadCustomerData()
      .then(({ bookings, supportQueries }) => {
        [...bookings].reverse().forEach((b) => {
          if (!readBookingRecord(b.id)) addBookingRecord(b);
        });
        [...supportQueries].reverse().forEach((q) => {
          if (!readSupportRecord(q.id)) addSupportRecord(q);
        });
      })
      .catch(() => {});
  }, [addBookingRecord, addSupportRecord, readBookingRecord, readSupportRecord]);

  const onAdminNotice = useEffectEvent(({ payload }: ServerEvent) => {
    const { id, title, body } = payload ?? {};
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 ||
        typeof title !== 'string' || !title.trim() || typeof body !== 'string' || !body.trim()) return;
    const targetId = 'admin-notice-' + id;
    if (received.some(item => item.targetId === targetId)) return;
    add({ targetId, bookingType: null, icon: 'bell-outline', title, text: body, about: ADMIN_SUPPORT_NAME });
  });

  // A confirmed job update can reach this socket even if the HTTP reply is lost.
  const { applyWorkerEvent, applyWorkerMessage } = flow;
  useEffect(
    () =>
      connectLiveEvents((event) => {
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
      }),
    [applyWorkerEvent, applyWorkerMessage, applyJobEvent, applyWorkerLocation, applySupportStatus, applyAdminMessage],
  );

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
