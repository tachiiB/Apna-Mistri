import { useEffect, useRef, useState } from 'react';

import { t } from '../i18n';
import type { Category } from '../data/categories';
import type { ChatImage, ChatMessage } from '../data/job';
import type { Worker } from '../data/workers';
import { bookingsApi, setServerBookingId } from '../services/customerBackend';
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
  const demoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const add = (message: ChatMessage) => setMessages((current) => [...current, message]);

  useEffect(() => {
    const stop = connectLiveEvents((event) => {
      if (event.actor !== 'worker' || event.type !== 'booking:update') return;
      if (!serverBookingId.current || String(event.payload?.id ?? '') !== serverBookingId.current) return;
      if (event.event === 'price_agreed') {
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
      stop();
      if (demoTimer.current) clearTimeout(demoTimer.current);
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
    messages,
    /** The customer's counteroffer, or null while they have not made one. */
    counterPkr,
    /** The worker accepted `counterPkr`. */
    agreed,
    /** The worker's latest price (their counteroffer replaces the opening offer). */
    workerOfferPkr,
    /** Server booking created for this talk, once the backend accepted it. */
    getServerBookingId: () => serverBookingId.current,
    /** Confirm on the server: accept the worker offer (urgent confirms at once). */
    confirmOnServer: async () => {
      if (isDemoMode() && !serverBookingId.current) return;
      await ensureServerBooking();
      setServerBookingId(talkId.current, serverBookingId.current!);
      if (!agreed) await bookingsApi.acceptOffer(talkId.current);
    },
    endOnServer: async () => {
      if (!serverBookingId.current) return;
      setServerBookingId(talkId.current, serverBookingId.current);
      await bookingsApi.endNegotiation(talkId.current).catch(() => {});
    },
    send: (text: string, image?: ChatImage) => {
      add(createMessage('customer', text, image));
      if (serverBookingId.current) {
        setServerBookingId(talkId.current, serverBookingId.current);
        bookingsApi.sendMessage(talkId.current, text, image?.dataUrl || image?.uri || '').catch(() => {});
      }
    },
    offer: (amountPkr: number) => {
      add(
        createMessage(
          'customer',
          t('Would {price} work for you?', { price: formatPkr(amountPkr) }),
        ),
      );
      setCounterPkr(amountPkr);
      const sendOffer = (attempt: number) => {
        ensureServerBooking()
          .then(() => bookingsApi.counter(talkId.current, amountPkr))
          .catch(() => {
            if (isDemoMode()) {
              demoTimer.current = setTimeout(() => {
                add(
                  createMessage(
                    'worker',
                    t('Agreed, {price} works for me.', { price: formatPkr(amountPkr) }),
                  ),
                );
                setAgreed(true);
              }, DEMO_REPLY_MS);
            } else if (attempt < 5) {
              // No fake agreement: retry sending the real offer.
              demoTimer.current = setTimeout(() => sendOffer(attempt + 1), Math.min(2000 * attempt, 15000));
            }
          });
      };
      sendOffer(1);
    },
  };
}
