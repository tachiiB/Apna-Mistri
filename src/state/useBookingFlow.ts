import { useMemo } from 'react';

import { t } from '../i18n';
import type { AppNotification } from '../data/notifications';
import {
  demoReplies,
  isClosed,
  MAX_MISSED_REPLIES,
  NEW_TIME_LIMIT_MS,
  type Booking,
  type NewBooking,
  type TimeHold,
} from '../data/bookings';
import { newJob, type ChatImage } from '../data/job';
import { firstName } from '../data/workers';
import { formatSlot, hourLater, type TimeSlot } from '../utils/bookingTimes';
import { formatPkr } from '../utils/format';
import { bookingsApi, currentOffer, getLocalBookingId, isLiveBooking, registerServerBooking } from '../services/customerBackend';
import { isDemoMode } from '../services/demoMode';
import type { ServerEvent } from '../services/liveEvents';
import { useTimers, type Records } from './hooks';
import { createMessage, nextId } from './messages';

/**
 * Demo timings, used ONLY in explicit demo mode (EXPO_PUBLIC_DEMO_MODE=1) for a
 * booking the server never accepted. Otherwise real worker events drive every
 * step and failed creates are retried; there are no fake replies.
 */
const DEMO_ANSWER_MS = 6000;
const DEMO_PRICE_REPLY_MS = 2500;
const DEMO_SEND_TIME_MS = 3000;
const DEMO_TIME_REPLY_MS = 3500;

export type NewNotification = Pick<AppNotification, 'icon' | 'title' | 'text'>;
/** Tells the customer what the worker of a booking did. */
export type Notify = (booking: Booking, alert: NewNotification) => void;

/**
 * The customer's bookings, and the talk that turns a scheduled request into one. Price first, then
 * time: the booking is confirmed when both sides agree on the two.
 *
 * When the customer answers "Not yet" to a time, they have to propose another one before
 * `NEW_TIME_LIMIT_MS` runs out, and the worker accepts it or asks for another. Letting the time run
 * out `MAX_MISSED_REPLIES` times ends the request. A confirmed booking never ends by itself.
 */
export function useBookingFlow(
  { read, add, remove, patch }: Records<Booking>,
  notify: Notify,
  /** Called with the ID of each booking that gets confirmed. */
  onConfirmed: (id: string) => void,
) {
  const later = useTimers();

  return useMemo(() => {
    const accepting = new Set<string>();
    const say = (id: string, from: 'worker' | 'customer', text: string, image?: ChatImage) => [
      ...(read(id)?.messages ?? []),
      createMessage(from, text, image),
    ];

    const workerPrice = (booking: Booking, amountPkr: number | null) => {
      const { id, status, offer, description } = booking;
      if (status !== 'waiting' && status !== 'negotiating') return;
      if (amountPkr === null && status !== 'waiting') return;
      if (offer?.from === 'worker' && offer.amountPkr === amountPkr) return;
      const name = firstName(booking.worker);
      const messages = status === 'waiting'
        ? [createMessage('customer', description), ...booking.messages] : [...booking.messages];
      if (amountPkr === null) {
        patch(id, { status: 'negotiating', messages, offer: null });
        notify(booking, {
          icon: 'message-text', title: t('{name} wants to do the job', { name }),
          text: t('Waiting for worker response'),
        });
        return;
      }
      const price = formatPkr(amountPkr);
      messages.push(createMessage('worker', offer
        ? lowerOffer(amountPkr)
        : t('Assalam o Alaikum! I can do the work. My offer is {price}.', { price })));
      patch(id, { status: 'negotiating', messages, offer: { from: 'worker', amountPkr } });
      notify(booking, {
        icon: offer ? 'cash-multiple' : 'message-text',
        title: offer ? t('{name} sent a new price', { name }) : t('{name} wants to do the job', { name }),
        text: offer?.from === 'customer'
          ? t('{price} (you offered {price2})', { price, price2: formatPkr(offer.amountPkr) })
          : t('Their offer is {price}. Agree on the price in the chat.', { price }),
      });
    };

    const workerAnswersRequest = (id: string) => {
      const booking = read(id);
      if (booking?.status !== 'waiting') return;
      const { worker } = booking;
      const name = firstName(worker);

      if (demoReplies[worker.id]?.declines) {
        patch(id, { status: 'declined' });
        notify(booking, {
          icon: 'close-circle',
          title: t('{name} declined your request', { name }),
          text: t('Your search is saved. You can choose another worker.'),
        });
        return;
      }

      workerPrice(booking, worker.offerPkr);
    };

    const agree = (id: string, amountPkr: number, from: 'worker' | 'customer') => {
      const urgent = read(id)?.type === 'urgent';
      patch(id, {
        status: urgent ? 'confirmed' : 'timePending',
        agreedPricePkr: amountPkr,
        offer: null,
        messages: say(
          id,
          from,
          t('Agreed, {price} works for me.', { price: formatPkr(amountPkr) }),
        ),
      });
      if (urgent) return onConfirmed(id);
      if (isDemoMode() && !isLiveBooking(id)) {
        later(() => {
          const booking = read(id);
          if (!booking) return;
          const moves = demoReplies[booking.worker.id]?.movesTime;
          workerSendsTime(id, moves ? hourLater(booking.slot) : booking.slot);
        }, DEMO_SEND_TIME_MS);
      }
    };

    const workerAnswersOffer = (id: string, offer: Booking['offer']) => {
      const booking = read(id);
      if (booking?.status !== 'negotiating' || !offer || booking.offer !== offer) return;
      const { worker } = booking;
      const name = firstName(worker);

      const between = Math.ceil((worker.offerPkr + offer.amountPkr) / 200) * 100;
      if (
        demoReplies[worker.id]?.countersOnce &&
        between < worker.offerPkr &&
        !booking.messages.some(({ text }) => text === lowerOffer(between))
      ) {
        workerPrice(booking, between);
        return;
      }
      agree(id, offer.amountPkr, 'worker');
      notify(booking, {
        icon: 'check-circle-outline',
        title: t('Price agreed: {price}', { price: formatPkr(offer.amountPkr) }),
        text: t('{name} sends you a time to approve next.', { name }),
      });
    };

    /** The time waits for the customer's answer. It can be the requested one or another. */
    const workerSendsTime = (id: string, slot: TimeSlot) => {
      const booking = read(id);
      if (booking?.status !== 'timePending') return;
      const previous = booking.proposal;
      if (previous && previous.day === slot.day && previous.from === slot.from && previous.to === slot.to) return;
      if (booking.hold && booking.hold.status !== 'expired') return;
      patch(id, {
        proposal: slot,
        hold: null,
        messages: say(id, 'worker', t('Would {slot} work for you?', { slot: formatSlot(slot) })),
      });
      notify(booking, {
        icon: 'calendar-clock',
        title: t('{name} sent a time', { name: firstName(booking.worker) }),
        text: t('{slot}. Accept it to confirm the booking.', { slot: formatSlot(slot) }),
      });
    };

    const missedTime = (booking: Booking, missedReplies: number) => {
      if (booking.status !== 'timePending' || !booking.hold || !Number.isInteger(missedReplies) ||
          missedReplies <= booking.missedReplies) return;
      const { id } = booking;
      const { refused, attempt } = booking.hold;
      const name = firstName(booking.worker);
      if (missedReplies >= MAX_MISSED_REPLIES) {
        patch(id, { status: 'ended', hold: null, missedReplies });
        notify(booking, {
          icon: 'close-circle',
          title: t('Your request ended'),
          text: t('No new time was proposed. You can choose another worker.'),
        });
        return;
      }
      patch(id, { hold: { status: 'expired', refused, attempt }, missedReplies });
      notify(booking, {
        icon: 'clock-outline',
        title: t('You didn’t propose a new time'),
        text:
          missedReplies === MAX_MISSED_REPLIES - 1
            ? t('{name} can ask once more. The next miss ends this request.', { name })
            : t('{name} can ask you again.', { name }),
      });
      if (isDemoMode() && !isLiveBooking(id)) later(() => workerSendsTime(id, refused), DEMO_TIME_REPLY_MS);
    };

    const waitForNewTime = (id: string, refused: TimeSlot, attempt: number, deadline = Date.now() + NEW_TIME_LIMIT_MS) => {
      const hold: TimeHold = { status: 'waiting', refused, attempt, deadline };
      patch(id, { hold });
      // Live expiry is persisted and broadcast by the server even with both phones closed.
      if (isLiveBooking(id) || !isDemoMode()) return;
      later(() => {
        const booking = read(id);
        if (booking?.hold === hold) missedTime(booking, booking.missedReplies + 1);
      }, NEW_TIME_LIMIT_MS);
    };

    const notYet = (booking: Booking, count: number, deadline?: number) => {
      if (!booking.proposal) return;
      patch(booking.id, {
        proposal: null, notYetCount: count,
        messages: say(booking.id, 'customer', t('Not yet, that time doesn’t work for me.')),
      });
      waitForNewTime(booking.id, booking.proposal, 1, deadline);
    };

    const proposedTime = (booking: Booking, slot: TimeSlot) => {
      if (booking.hold?.status !== 'waiting') return;
      const { id } = booking;
      const { refused, attempt } = booking.hold;
      const hold: TimeHold = { status: 'proposed', refused, attempt };
      patch(id, {
        slot, hold,
        messages: say(id, 'customer', t('Could you do {slot} instead?', { slot: formatSlot(slot) })),
      });
      if (isDemoMode() && !isLiveBooking(id)) later(() => workerAnswersTime(id, hold), DEMO_TIME_REPLY_MS);
    };

    const workerAnswersTime = (id: string, hold: TimeHold) => {
      const booking = read(id);
      if (booking?.hold !== hold) return;
      const name = firstName(booking.worker);

      if (demoReplies[booking.worker.id]?.refusesFirstTime && hold.attempt === 1) {
        patch(id, {
          messages: say(id, 'worker', t('I’m not free then. Please suggest another time.')),
        });
        notify(booking, {
          icon: 'calendar-clock',
          title: t('{name} isn’t free at that time', { name }),
          text: t('Propose another time before the countdown ends.'),
        });
        waitForNewTime(id, hold.refused, hold.attempt + 1);
        return;
      }
      const when = formatSlot(booking.slot);
      patch(id, {
        status: 'confirmed',
        hold: null,
        messages: say(id, 'worker', t('{when} works for me. See you then.', { when })),
      });
      notify(booking, { icon: 'check-decagram', title: t('Booking confirmed'), text: when });
      onConfirmed(id);
    };

    // Either transport can acknowledge a refusal or proposal first.
    const applyTimeReply = (id: string, row: Record<string, unknown>) => {
      const booking = read(id);
      if (booking?.status !== 'timePending' || row.status !== 'timePending' ||
          row.mode !== 'scheduled' || row.worker_id !== booking.worker.id || getLocalBookingId(String(row.id)) !== id) return;
      const { proposed_day: day, proposed_from: from, proposed_to: to } = row;
      if (typeof day !== 'string' || typeof from !== 'string' || typeof to !== 'string') return;
      if (row.proposed_by === 'customer' && row.deadline_at == null) {
        proposedTime(booking, { day, from, to });
      } else if (row.proposed_by === 'worker' && typeof row.deadline_at === 'number' &&
                 booking.proposal?.day === day && booking.proposal.from === from && booking.proposal.to === to) {
        notYet(booking, Number(row.not_yet_count), row.deadline_at);
      }
    };

    return {
      /** Saves a booking and returns its ID. A scheduled request goes to the worker. */
      addBooking: (booking: NewBooking) => {
        const id = booking.serverBookingId ? registerServerBooking(booking.serverBookingId) : nextId('booking');
        const existing = read(id);
        if (existing) {
          if (existing.status === 'negotiating' && booking.status === 'confirmed') {
            patch(id, { status: 'confirmed', agreedPricePkr: booking.agreedPricePkr, offer: null });
            onConfirmed(id);
          }
          return id;
        }
        if (booking.search.replaces) remove(booking.search.replaces);
        add({
          ...booking,
          id,
          offer: null,
          proposal: null,
          hold: null,
          notYetCount: 0,
          missedReplies: 0,
          job: newJob(),
        });
        if (booking.serverBookingId || (booking.type === 'urgent' && isDemoMode())) {
          if (booking.status === 'confirmed') onConfirmed(id);
          return id;
        }
        const createOnServer = (attempt: number) => {
          bookingsApi
            .create(id, {
              workerId: booking.worker.id,
              category: booking.category,
              mode: booking.type,
              location: booking.location,
              ...booking.search.coords,
              slotDay: booking.slot.day,
              slotFrom: booking.slot.from,
              slotTo: booking.slot.to,
              description: booking.description,
            })
            .then(() => {
              // Server accepted it: real worker events drive this booking from here.
              if (booking.status === 'confirmed') onConfirmed(id);
            })
            .catch(() => {
              if (isDemoMode()) {
                // Explicit demo mode only: standalone simulated behaviour.
                if (booking.status === 'confirmed') onConfirmed(id);
                else later(() => workerAnswersRequest(id), DEMO_ANSWER_MS);
              } else if (attempt < 5) {
                // No fake replies: retry the real create (idempotency key
                // makes a retry after a lost response safe).
                later(() => createOnServer(attempt + 1), Math.min(2000 * attempt, 15000));
              }
            });
        };
        createOnServer(1);
        return id;
      },
      /** Takes a request that did not work out off the list. */
      removeBooking: (id: string) => {
        const booking = read(id);
        if (booking && isClosed(booking)) remove(id);
      },
      acceptOffer: async (id: string) => {
        const booking = read(id);
        if (booking?.status !== 'negotiating' || booking.offer?.from !== 'worker') return;
        if (accepting.has(id)) return;
        if (isLiveBooking(id)) {
          const offer = booking.offer;
          accepting.add(id);
          const result = await bookingsApi.acceptOffer(id, {
            mode: booking.type, workerId: booking.worker.id, pricePkr: offer.amountPkr,
          }).catch(() => null);
          accepting.delete(id);
          const current = read(id);
          if (current?.status !== 'negotiating' || current.offer !== offer) return;
          if (!result?.confirmed && !result?.timePending) {
            if (result?.offer) workerPrice(current, result.offer);
            else if (result?.waiting && booking.type === 'scheduled') patch(id, { offer: null });
            return;
          }
        } else if (!isDemoMode()) return;
        agree(id, booking.offer.amountPkr, 'customer');
      },
      sendOffer: (id: string, amountPkr: number) => {
        const booking = read(id);
        if (booking?.status !== 'negotiating' || booking.offer?.from !== 'worker') return;
        if (accepting.has(id)) return;
        const offer = { from: 'customer', amountPkr } as const;
        patch(id, {
          offer,
          messages: say(
            id,
            'customer',
            t('Would {price} work for you?', { price: formatPkr(amountPkr) }),
          ),
        });
        bookingsApi.counter(id, amountPkr).catch(() => {});
        if (isDemoMode() && !isLiveBooking(id)) later(() => workerAnswersOffer(id, offer), DEMO_PRICE_REPLY_MS);
      },
      endNegotiation: (id: string) => {
        if (accepting.has(id) || read(id)?.status !== 'negotiating') return;
        bookingsApi.endNegotiation(id).catch(() => {});
        patch(id, {
          status: 'ended',
          offer: null,
          messages: say(id, 'customer', t('Sorry, we can’t agree on a price.')),
        });
      },
      /** Accepts the worker's time, which confirms the booking. */
      acceptTime: async (id: string) => {
        const booking = read(id);
        if (booking?.status !== 'timePending' || !booking.proposal || !booking.agreedPricePkr || accepting.has(id)) return;
        if (isLiveBooking(id)) {
          const proposal = booking.proposal;
          accepting.add(id);
          const confirmed = await bookingsApi.acceptTime(id, {
            workerId: booking.worker.id, pricePkr: booking.agreedPricePkr, ...proposal,
          }).catch(() => false);
          accepting.delete(id);
          const current = read(id);
          if (!confirmed || current?.status !== 'timePending' || current.proposal !== proposal) return;
        } else if (!isDemoMode()) return;
        patch(id, {
          status: 'confirmed',
          slot: booking.proposal,
          proposal: null,
          messages: say(id, 'customer', t('That works for me. See you then!')),
        });
        onConfirmed(id);
      },
      /** "Not yet": the customer has to propose another time before the countdown ends. */
      refuseTime: async (id: string) => {
        const booking = read(id);
        if (booking?.status !== 'timePending' || !booking.proposal || accepting.has(id)) return;
        if (!isLiveBooking(id)) {
          if (isDemoMode()) notYet(booking, booking.notYetCount + 1);
          return;
        }
        accepting.add(id);
        const row = await bookingsApi.refuseTime(id).catch(() => null);
        accepting.delete(id);
        if (row && read(id)?.proposal === booking.proposal) applyTimeReply(id, row);
      },
      proposeTime: async (id: string, slot: TimeSlot) => {
        const booking = read(id);
        if (booking?.hold?.status !== 'waiting' || accepting.has(id)) return;
        if (!isLiveBooking(id)) {
          if (isDemoMode()) proposedTime(booking, slot);
          return;
        }
        accepting.add(id);
        const row = await bookingsApi.proposeTime(id, slot, booking.hold.deadline).catch(() => null);
        accepting.delete(id);
        if (row && read(id)?.hold === booking.hold) applyTimeReply(id, row);
      },
      /** Sends the message to the worker through the server (kept locally if offline). */
      sendMessage: (id: string, text: string, image?: ChatImage) => {
        // The chat closes with the job.
        const booking = read(id);
        if (!booking || isClosed(booking) || booking.job.stage === 'completed') return;
        bookingsApi.sendMessage(id, text, image?.dataUrl || image?.uri || '').catch(() => {});
        patch(id, { messages: say(id, 'customer', text, image) });
      },
      /** A worker update or the server acknowledgement of a customer time action. */
      applyWorkerEvent: (serverEvent: ServerEvent) => {
        const row = serverEvent.payload ?? {};
        const id = getLocalBookingId(String(row.id ?? ''));
        if (!id) return;
        const booking = read(id);
        if (!booking || isClosed(booking) || row.worker_id !== booking.worker.id || row.mode !== booking.type) return;
        if (serverEvent.actor === 'customer') {
          if (serverEvent.event === 'missed_time') missedTime(booking, Number(row.missed_replies));
          else if (serverEvent.event === 'refuse_time' || serverEvent.event === 'propose_time') applyTimeReply(id, row);
          return;
        }
        const name = firstName(booking.worker);
        const slotOf = (day: unknown, from: unknown, to: unknown): TimeSlot | null =>
          day && from && to ? { day: String(day), from: String(from), to: String(to) } : null;

        switch (serverEvent.event) {
          case 'interested':
          case 'counter_offer': {
            const offer = currentOffer(row);
            if (offer?.from === 'worker') workerPrice(booking, offer.amountPkr);
            else if (serverEvent.event === 'interested' && row.status === 'negotiating' && !offer)
              workerPrice(booking, null);
            return;
          }
          case 'declined': {
            if (booking.status !== 'waiting' && booking.status !== 'negotiating') return;
            patch(id, { status: 'declined', offer: null });
            notify(booking, {
              icon: 'close-circle',
              title: t('{name} declined your request', { name }),
              text: t('Your search is saved. You can choose another worker.'),
            });
            return;
          }
          case 'price_agreed': {
            const amountPkr = row.agreed_price_pkr;
            if (typeof amountPkr !== 'number' || !Number.isSafeInteger(amountPkr) || amountPkr <= 0 ||
                booking.status !== 'negotiating') return;
            if (row.status !== (booking.type === 'urgent' ? 'confirmed' : 'timePending')) return;
            agree(id, amountPkr, 'worker');
            if (booking.type === 'urgent') return;
            notify(booking, {
              icon: 'check-circle-outline',
              title: t('Price agreed: {price}', { price: formatPkr(amountPkr) }),
              text: t('{name} sends you a time to approve next.', { name }),
            });
            const proposal = slotOf(row.proposed_day, row.proposed_from, row.proposed_to);
            if (proposal) workerSendsTime(id, proposal);
            return;
          }
          case 'send_time': {
            if (row.status !== 'timePending' || row.proposed_by !== 'worker') return;
            // The time event can beat the HTTP price acknowledgement.
            if (booking.status === 'negotiating' && booking.offer?.from === 'worker' &&
                row.agreed_price_pkr === booking.offer.amountPkr) agree(id, booking.offer.amountPkr, 'customer');
            const proposal = slotOf(row.proposed_day, row.proposed_from, row.proposed_to);
            if (proposal) workerSendsTime(id, proposal);
            return;
          }
          case 'refuse_time': {
            if (booking.hold?.status !== 'proposed' || typeof row.deadline_at !== 'number') return;
            patch(id, { messages: say(id, 'worker', t('I’m not free then. Please suggest another time.')) });
            notify(booking, {
              icon: 'calendar-clock',
              title: t('{name} isn’t free at that time', { name }),
              text: t('Propose another time before the countdown ends.'),
            });
            waitForNewTime(id, booking.slot, booking.hold.attempt + 1, row.deadline_at);
            return;
          }
          case 'accept_time': {
            if (booking.status !== 'timePending' || row.status !== 'confirmed' ||
                !booking.agreedPricePkr || row.agreed_price_pkr !== booking.agreedPricePkr) return;
            const slot = slotOf(row.slot_day, row.slot_from, row.slot_to);
            if (!slot) return;
            const when = formatSlot(slot);
            patch(id, {
              status: 'confirmed',
              slot, proposal: null, hold: null,
              messages: say(id, 'worker', t('{when} works for me. See you then.', { when })),
            });
            notify(booking, { icon: 'check-decagram', title: t('Booking confirmed'), text: when });
            onConfirmed(id);
            return;
          }
          default:
            return;
        }
      },
      /** A real chat message from the worker. */
      applyWorkerMessage: (serverEvent: ServerEvent) => {
        const row = serverEvent.payload ?? {};
        const id = getLocalBookingId(String(row.booking_id ?? ''));
        const booking = id ? read(id) : undefined;
        if (!id || !booking || isClosed(booking)) return;
        const text = String(row.text ?? '');
        const photoUrl = String(row.photo_url ?? '');
        patch(id, {
          messages: [
            ...booking.messages,
            createMessage('worker', text, photoUrl ? { uri: photoUrl, width: 800, height: 600 } : undefined),
          ],
        });
        notify(booking, {
          icon: 'message-text',
          title: t('New message from {name}', { name: firstName(booking.worker) }),
          text: text || t('Photo'),
        });
      },
    };
  }, [add, later, notify, onConfirmed, patch, read, remove]);
}

const lowerOffer = (amountPkr: number) =>
  t('I can do it for {price}.', { price: formatPkr(amountPkr) });
