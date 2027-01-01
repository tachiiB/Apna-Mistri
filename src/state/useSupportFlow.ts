import { useMemo, useRef } from 'react';

import { t } from '../i18n';
import type { ChatImage } from '../data/job';
import type { SupportQuery, SupportQueryDraft } from '../data/support';
import { customerDataApi, getLocalSupportId, registerSupportReference, supportApi, supportReadOnly } from '../services/customerBackend';
import { toMessage } from '../services/loadCustomerData';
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
  // A late HTTP response must not undo a more recent workflow event.
  const revision = useRef(0);

  return useMemo(() => {
    const adminAccepts = (id: string) => {
      const query = read(id);
      if (query?.status !== 'submitted') return;
      const greeting = t(
        'Hello, this is Apna Mistri Admin Support. We have accepted your query about “{category}”. Please share anything else we should know.',
        { category: t(query.category) },
      );
      patch(id, { status: 'accepted', readOnly: false, messages: [createMessage('admin', greeting)] });
      notify(query, {
        icon: 'headset',
        title: t('Admin accepted your support query'),
        text: t('You can now chat with Apna Mistri Admin Support.'),
      });
    };

    const updateWorkflow = (reference: string, status: unknown) => {
      const id = getLocalSupportId(reference);
      const query = id ? read(id) : undefined;
      const readOnly = supportReadOnly(status);
      if (id && query && query.referenceId === reference && !!query.readOnly !== readOnly) {
        patch(id, { readOnly });
      }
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
      sendSupportMessage: async (id: string, text: string, image?: ChatImage) => {
        const query = read(id);
        if (query?.status !== 'accepted' || query.readOnly || (!text.trim() && !image)) return;
        if (isDemoMode()) {
          const first = !query.messages.some(({ from }) => from === 'customer');
          patch(id, { messages: [...query.messages, createMessage('customer', text, image)] });
          if (first) later(() => adminAnswers(id), DEMO_ADMIN_REPLY_MS);
          return;
        }
        if (!query.referenceId) return;
        const sentAtRevision = revision.current;
        const row = await supportApi.sendMessage(query.referenceId, text, image?.dataUrl || image?.uri)
          .catch(() => undefined);
        const current = read(id);
        if (!current || current.referenceId !== query.referenceId || row === undefined) return;
        if (!row) {
          // Admin may have closed the ticket while the phone was disconnected.
          if (sentAtRevision === revision.current) patch(id, { readOnly: true });
          return;
        }
        const message = toMessage(row, 'customer');
        if (image && message.image) message.image = image;
        if (!current.messages.some(m => m.id === message.id)) {
          patch(id, { messages: [...current.messages, message] });
        }
      },
      applySupportStatus: async (event: ServerEvent) => {
        if (event.type === 'connected') {
          // Startup already loads the tickets. Recheck missed closures/reopens on reconnect.
          const before = ++revision.current;
          if (before === 1) return;
          const rows = await customerDataApi.listSupport().catch(() => []);
          if (revision.current === before) rows.forEach(row => updateWorkflow(row.id, row.workflow_status));
          return;
        }
        if (event.actor !== 'admin' || event.payload?.audience !== 'customer') return;
        revision.current++;
        const reference = String(event.payload.id ?? '');
        if (event.type === 'support:accepted') {
          const id = getLocalSupportId(reference);
          if (id) adminAccepts(id);
        } else if (event.type === 'support:status') {
          updateWorkflow(reference, event.payload.status);
        }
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
