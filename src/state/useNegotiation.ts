import type { Coordinates } from '@apna-mistri/job-map/coordinates';
import { useCallback, useEffect, useRef, useState } from 'react';

import { t } from '../i18n';
import type { Category } from '../data/categories';
import type { ChatImage, ChatMessage } from '../data/job';
import type { Worker } from '../data/workers';
import { bookingsApi, customerDataApi } from '../services/customerBackend';
import { connectLiveEvents } from '../services/liveEvents';
import { isDemoMode } from '../services/demoMode';
import type { TimeSlot } from '../utils/bookingTimes';
import { formatClock, formatPkr } from '../utils/format';
import { createMessage } from './messages';

/** Demo mode only (EXPO_PUBLIC_DEMO_MODE=1): the worker agrees after this long. */
const DEMO_REPLY_MS = 2500;

// An urgent talk has a real booking before confirmation, but no entry in the local list yet.
export type UrgentTalk = {
  key: string;
  workerId: string;
  messages: () => ChatMessage[];
  openBooking: (id: string) => void;
};

export type NegotiationContext = {
  watchTalk?: (talk: UrgentTalk) => () => void;
  category: Category;
  location: string;
  coords?: Coordinates;
  slot: TimeSlot;
  description: string;
};

/**
 * Price talk with one worker about an urgent job. The counteroffer goes to the server
 * and the worker's real answer (agree or another price) comes back as a live event.
 * It starts over when the screen opens again.
 */
export function useNegotiation(worker: Worker, context: NegotiationContext) {
  const [messages, setMessages] = useState<ChatMessage[]>(() =>
    isDemoMode()
      ? [createMessage('worker', t('Assalam o Alaikum! I can do the work. My offer is {price}.', { price: formatPkr(worker.offerPkr) }))]
      : [],
  );
  // One idempotency key per negotiation talk, not per worker forever.
  const [talkIdValue] = useState(() => `urgent-${worker.id}-${Date.now()}`);
  const talkId = useRef(talkIdValue);
  const [movedTo, setMovedTo] = useState<string | null>(null);
  const [counterPkr, setCounterPkr] = useState<number | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [workerOfferPkr, setWorkerOfferPkr] = useState(worker.offerPkr);
  const serverBookingId = useRef<string | null>(null);
  const creating = useRef<Promise<string> | null>(null);
  const sending = useRef(Promise.resolve());
  const latest = useRef(messages);
  const received = useRef(new Set<number>());
  const sendingPhoto = useRef<ChatImage | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submitting = useRef(false);
  const active = useRef(true);
  const [notice, setNotice] = useState<ChatMessage | null>(null);

  const connectionFailed = () => {
    if (active.current) setNotice(createMessage('system', t('Could not connect. Check your internet and try again.')));
  };
  const add = useCallback((message: ChatMessage | ChatMessage[], at = latest.current.length) => {
    if (!active.current) return;
    const current = latest.current;
    latest.current = at === current.length
      ? current.concat(message)
      : current.slice(0, at).concat(message, current.slice(at));
    setMessages(latest.current);
  }, []);

  // The same saved row can arrive over HTTP, the socket and reconnect history.
  const receiveChat = useCallback((rows: Record<string, unknown>[], at?: number) => {
    if (!active.current || !serverBookingId.current) return;
    const incoming: ChatMessage[] = [];
    for (const row of rows) {
      const { id, sender, text, photo_url: photo } = row;
      if (row.booking_id !== serverBookingId.current || typeof id !== 'number' || received.current.has(id) ||
          (sender !== 'worker' && sender !== 'customer') || typeof text !== 'string') continue;
      let image: ChatImage | undefined;
      if (typeof photo === 'string' && photo) {
        const original = sender === 'customer' ? sendingPhoto.current : undefined;
        image = original && (original.dataUrl || original.uri) === photo
          ? original : { uri: photo, width: 800, height: 600 };
      }
      if (!text && !image) continue;
      received.current.add(id);
      const sentAt = Date.parse(String(row.created_at)) || Date.now();
      incoming.push({ id: `server-message-${id}`, from: sender, text, image, sentAt, time: formatClock(sentAt) });
    }
    if (incoming.length) add(incoming, at);
  }, [add]);

  const syncChat = useCallback(() => {
    const id = serverBookingId.current;
    if (id && active.current) {
      // A delayed history response belongs before new live messages.
      const at = latest.current.length;
      void customerDataApi.listBookingMessages(id).then(rows => receiveChat(rows, at)).catch(() => {});
    }
  }, [receiveChat]);

  const { watchTalk } = context;
  useEffect(() => {
    active.current = true;
    const unwatch = watchTalk?.({
      key: 'customer-' + talkId.current, workerId: worker.id, messages: () => latest.current,
      openBooking: id => {
        active.current = false;
        if (timer.current) clearTimeout(timer.current);
        setMovedTo(id);
      },
    });
    const stop = connectLiveEvents((event) => {
      if (!active.current) return;
      if (event.type === 'connected') {
        syncChat();
        return;
      }
      if (event.type === 'chat:message') {
        if (event.payload && event.actor === event.payload.sender) receiveChat([event.payload]);
        return;
      }
      if (event.actor !== 'worker' || event.type !== 'booking:update') return;
      if (!serverBookingId.current || String(event.payload?.id ?? '') !== serverBookingId.current) return;
      if (timer.current && (event.event === 'price_agreed' || event.event === 'counter_offer' || event.event === 'declined')) clearTimeout(timer.current);
      setNotice(null);
      if (event.event === 'price_agreed') {
        if (event.payload?.status !== 'confirmed') return;
        const amountPkr = Number(event.payload?.agreed_price_pkr);
        if (!amountPkr) return;
        setCounterPkr(amountPkr);
        add(createMessage('worker', t('Agreed, {price} works for me.', { price: formatPkr(amountPkr) })));
        setAgreed(true);
      } else if (event.event === 'counter_offer') {
        const amountPkr = Number(event.payload?.worker_offer_pkr);
        if (!amountPkr) return;
        setWorkerOfferPkr(amountPkr);
        setCounterPkr(null);
        add(createMessage('worker', t('I can do it for {price}.', { price: formatPkr(amountPkr) })));
      } else if (event.event === 'declined') {
        add(createMessage('worker', t('Sorry, I cannot take this job.')));
      } else if (event.event === 'interested') {
        const amountPkr = Number(event.payload?.worker_offer_pkr);
        if (amountPkr) setWorkerOfferPkr(amountPkr);
      }
    });
    return () => {
      active.current = false;
      stop();
      unwatch?.();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [add, receiveChat, syncChat, watchTalk, worker.id]);

  const ensureServerBooking = (): Promise<string> => {
    if (serverBookingId.current) return Promise.resolve(serverBookingId.current);
    if (creating.current) return creating.current;
    creating.current = bookingsApi.create(talkId.current, {
      workerId: worker.id,
      category: context.category,
      mode: 'urgent',
      location: context.location,
      ...context.coords,
      slotDay: context.slot.day,
      slotFrom: context.slot.from,
      slotTo: context.slot.to,
      description: context.description,
    }).then(({ id }) => {
      serverBookingId.current = id;
      // A worker can reply before the create response reaches this phone.
      syncChat();
      return id;
    }).finally(() => { creating.current = null; });
    return creating.current;
  };

  return {
    messages, notice, movedTo,
    // Confirmation can take longer than a message round trip.
    getMessages: () => latest.current,
    /** The customer's counteroffer, or null while they have not made one. */
    counterPkr,
    /** The worker accepted `counterPkr`. */
    agreed,
    /** The worker's latest price (their counteroffer replaces the opening offer). */
    workerOfferPkr,
    /** Server booking created for this talk, once the backend accepted it. */
    getServerBookingId: () => serverBookingId.current,
    /** Confirm on the server: accept the worker offer (urgent confirms at once). */
    confirmOnServer: async (pricePkr: number) => {
      if (submitting.current) return false;
      submitting.current = true;
      if (isDemoMode()) return true;
      try {
        const id = await ensureServerBooking();
        if (!active.current) return false;
        const result = await bookingsApi.acceptOffer(id, { workerId: worker.id, pricePkr });
        if (!active.current) return false;
        if (result.confirmed) {
          await sending.current;
          return active.current;
        }
        if (result.offer) {
          setWorkerOfferPkr(result.offer);
          setNotice(null);
        } else {
          setNotice(createMessage('system', result.waiting ? t('Waiting for worker response') : t('Request ended')));
        }
      } catch {
        connectionFailed();
      }
      submitting.current = false;
      return false;
    },
    endOnServer: async () => {
      if (submitting.current) return false;
      submitting.current = true;
      try {
        await sending.current;
        const id = serverBookingId.current ?? await creating.current;
        if (id) await bookingsApi.endNegotiation(id);
        return active.current;
      } catch {
        submitting.current = false;
        connectionFailed();
        return false;
      }
    },
    send: (text: string, image?: ChatImage) => {
      if (!text.trim() && !image) return;
      if (isDemoMode()) return add(createMessage('customer', text, image));
      setNotice(null);
      // Keep rapid sends in order. Never retry a message POST with an unknown outcome.
      sending.current = sending.current.then(async () => {
        const id = await ensureServerBooking();
        if (!active.current) return;
        sendingPhoto.current = image;
        const saved = await bookingsApi.sendMessage(id, text, image?.dataUrl || image?.uri || '');
        receiveChat([saved]);
      }).catch(connectionFailed).finally(() => { sendingPhoto.current = undefined; });
      return sending.current;
    },
    offer: (amountPkr: number) => {
      if (submitting.current) return;
      setNotice(null);
      add(
        createMessage(
          'customer',
          t('Would {price} work for you?', { price: formatPkr(amountPkr) }),
        ),
      );
      setCounterPkr(amountPkr);
      if (isDemoMode()) {
        timer.current = setTimeout(() => {
          add(createMessage('worker', t('Agreed, {price} works for me.', { price: formatPkr(amountPkr) })));
          setAgreed(true);
        }, DEMO_REPLY_MS);
        return;
      }
      const sendOffer = (attempt: number) => {
        ensureServerBooking()
          .then(id => active.current ? bookingsApi.counter(id, amountPkr) : undefined)
          .catch(() => {
            if (!active.current || submitting.current) return;
            if (attempt < 5) {
              // No fake agreement: retry sending the real offer.
              timer.current = setTimeout(() => sendOffer(attempt + 1), Math.min(2000 * attempt, 15000));
            } else {
              setCounterPkr(null);
              connectionFailed();
            }
          });
      };
      sendOffer(1);
    },
  };
}
