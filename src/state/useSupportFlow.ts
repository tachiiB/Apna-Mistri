import { useMemo } from 'react';

import { t } from '../i18n';
import type { ChatImage } from '../data/job';
import type { SupportQuery, SupportQueryDraft } from '../data/support';
import { getLocalSupportId, registerSupportReference, supportApi } from '../services/customerBackend';
import { isDemoMode } from '../services/demoMode';
import type { ServerEvent } from '../services/liveEvents';
import { useTimers, type Records } from './hooks';
import { createMessage, nextId } from './messages';
import type { NewNotification } from './useBookingFlow';

/**
 * Demo timings only in explicit demo mode (EXPO_PUBLIC_DEMO_MODE=1). Otherwise
 * Admin's real accept/message events (WebSocket) drive the chat and a failed
 * submit is retried; Admin never auto-accepts or auto-replies.
 */
const DEMO_SEND_MS = 900;
const DEMO_ACCEPT_MS = 15_000;
const DEMO_ADMIN_REPLY_MS = 3000;
const demoReferenceId = () => `SUP-${String(Date.now()).slice(-5)}`;

/** Tells the customer what Admin did with a query. */
export type NotifySupport = (query: SupportQuery, notification: NewNotification) => void;

/** A support query: sending -> submitted -> accepted. Every query has its own chat. */
export function useSupportFlow({ read, add, patch }: Records<SupportQuery>, notify: NotifySupport) {
  const later = useTimers();

  return useMemo(() => {
    const adminAccepts = (id: string) => {
      const query = read(id);
      if (query?.status !== 'submitted') return;
      const greeting = t(
        'Hello, this is Apna Mistri Admin Support. We have accepted your query about “{category}”. Please share anything else we should know.',
        { category: t(query.category) },
      );
      patch(id, { status: 'accepted', messages: [createMessage('admin', greeting)] });
      notify(query, {
        icon: 'headset',
        title: t('Admin accepted your support query'),
        text: t('You can now chat with Apna Mistri Admin Support.'),
      });
    };

    const adminAnswers = (id: string) => {
      const query = read(id);
      if (!query) return;
      const reply = createMessage(
        'admin',
        t('Thank you. We have noted this and will update you in this chat.'),
      );
      patch(id, { messages: [...query.messages, reply] });
      notify(query, {
        icon: 'headset',
        title: t('New message from Admin Support'),
        text: reply.text,
      });
    };

    return {
      /** Adds a query next to the earlier ones and returns its ID. */
      submitQuery: ({ category, details }: SupportQueryDraft) => {
        const id = nextId('query');
        add({
          id,
          category,
          details: details.trim(),
          status: 'sending',
          referenceId: null,
          submittedAt: Date.now(),
          messages: [],
        });
        const submit = (attempt: number) => {
          supportApi
            .submitQuery(category, details.trim())
            .then((res) => {
              registerSupportReference(id, res.id);
              patch(id, { status: 'submitted', referenceId: res.id });
              // No auto-accept: Admin accepts for real, or the query stays submitted.
            })
            .catch(() => {
              if (isDemoMode()) {
                later(() => {
                  patch(id, { status: 'submitted', referenceId: demoReferenceId() });
                  later(() => adminAccepts(id), DEMO_ACCEPT_MS);
                }, DEMO_SEND_MS);
              } else if (attempt < 5) {
                later(() => submit(attempt + 1), Math.min(2000 * attempt, 15000));
              }
            });
        };
        submit(1);
        return id;
      },
      sendSupportMessage: (id: string, text: string, image?: ChatImage) => {
        const query = read(id);
        if (query?.status !== 'accepted') return;
        const isFirst = !query.messages.some(({ from }) => from === 'customer');
        const live = query.referenceId !== null && getLocalSupportId(query.referenceId) === id;
        patch(id, { messages: [...query.messages, createMessage('customer', text, image)] });
        if (query.referenceId) {
          supportApi.sendMessage(query.referenceId, text).catch(() => {});
        }
        // Demo mode only: the demo admin answers once. Live replies arrive as events.
        if (isDemoMode() && isFirst && !live) later(() => adminAnswers(id), DEMO_ADMIN_REPLY_MS);
      },
      /** Admin accepted the query on the server: open its chat with the same greeting. */
      applySupportAccepted: (serverEvent: ServerEvent) => {
        const id = getLocalSupportId(String(serverEvent.payload?.id ?? ''));
        if (id) adminAccepts(id);
      },
      /** A real message from Admin Support. */
      applyAdminMessage: (serverEvent: ServerEvent) => {
        const row = serverEvent.payload ?? {};
        const id = getLocalSupportId(String(row.query_id ?? ''));
        const query = id ? read(id) : undefined;
        if (!id || !query) return;
        const reply = createMessage('admin', String(row.text ?? ''));
        patch(id, { messages: [...query.messages, reply] });
        notify(query, {
          icon: 'headset',
          title: t('New message from Admin Support'),
          text: reply.text,
        });
      },
    };
  }, [add, later, notify, patch, read]);
}
