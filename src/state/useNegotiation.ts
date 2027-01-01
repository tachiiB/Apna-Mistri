import { useEffect, useRef, useState } from 'react';

import { t } from '../i18n';
import type { Category } from '../data/categories';
import type { ChatImage, ChatMessage } from '../data/job';
import type { Worker } from '../data/workers';
import { bookingsApi } from '../services/customerBackend';
import { connectLiveEvents } from '../services/liveEvents';
import { isDemoMode } from '../services/demoMode';
import type { TimeSlot } from '../utils/bookingTimes';
import { formatPkr } from '../utils/format';
import { createMessage } from './messages';

/** Demo mode only (EXPO_PUBLIC_DEMO_MODE=1): the worker agrees after this long. */
const DEMO_REPLY_MS = 2500;

export type NegotiationContext = {
  category: Category;
  location: string;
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
  const [counterPkr, setCounterPkr] = useState<number | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [workerOfferPkr, setWorkerOfferPkr] = useState(worker.offerPkr);
  const serverBookingId = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submitting = useRef(false);
  const active = useRef(true);
  const [notice, setNotice] = useState<ChatMessage | null>(null);

  const connectionFailed = () => {
    if (active.current) setNotice(createMessage('system', t('Could not connect. Check your internet and try again.')));
  };
  const add = (message: ChatMessage) => setMessages((current) => [...current, message]);

  useEffect(() => {
    active.current = true;
    const stop = connectLiveEvents((event) => {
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
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  const ensureServerBooking = async (): Promise<string> => {
    if (serverBookingId.current) return serverBookingId.current;
    const created = await bookingsApi.create(talkId.current, {
      workerId: worker.id,
      category: context.category,
      mode: 'urgent',
      location: context.location,
      slotDay: context.slot.day,
      slotFrom: context.slot.from,
      slotTo: context.slot.to,
      description: context.description,
    });
    serverBookingId.current = created.id;
    return created.id;
  };

  return {
    messages, notice,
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
        if (result.confirmed) return true;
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
      if (!serverBookingId.current) return true;
      submitting.current = true;
      try {
        await bookingsApi.endNegotiation(serverBookingId.current);
        return active.current;
      } catch {
        submitting.current = false;
        connectionFailed();
        return false;
      }
    },
    send: (text: string, image?: ChatImage) => {
      add(createMessage('customer', text, image));
      if (serverBookingId.current) {
        bookingsApi.sendMessage(serverBookingId.current, text, image?.dataUrl || image?.uri || '').catch(() => {});
      }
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
          .then(id => bookingsApi.counter(id, amountPkr))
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
