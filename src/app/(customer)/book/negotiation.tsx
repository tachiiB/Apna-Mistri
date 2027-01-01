import { Redirect, router } from 'expo-router';

import { t, useLanguage } from '../../../i18n';
import type { Category } from '../../../data/categories';
import type { Worker } from '../../../data/workers';
import { NegotiationScreen } from '../../../screens/NegotiationScreen';
import { useCustomer } from '../../../state/CustomerProvider';
import { createMessage } from '../../../state/messages';
import { useSearch } from '../../../state/SearchProvider';
import { useNegotiation } from '../../../state/useNegotiation';
import { formatPkr } from '../../../utils/format';
import { goBack } from '../../../utils/navigation';

export default function NegotiationRoute() {
  useLanguage();
  const { worker, category } = useSearch().search;
  if (!worker || !category) return <Redirect href="/book" />;
  return <Negotiation worker={worker} category={category} />;
}

function Negotiation({ worker, category }: { worker: Worker; category: Category }) {
  const { search, removeOffer } = useSearch();
  const { addBooking, watchTalk } = useCustomer();
  const { location, urgentWindow: slot, description } = search;
  const {
    messages, notice, movedTo, counterPkr, agreed, workerOfferPkr, getServerBookingId, getMessages,
    send, offer, confirmOnServer, endOnServer,
  } = useNegotiation(worker, { category, location, coords: search.coords, slot, description, watchTalk });
  if (movedTo) return <Redirect href={`/booking/${movedTo}`} />;

  const confirm = async (amountPkr: number) => {
    if (!(await confirmOnServer(amountPkr))) return;
    const text = t('Agreed. I confirm the booking at {price}.', { price: formatPkr(amountPkr) });
    const id = addBooking({
      type: 'urgent',
      status: 'confirmed',
      worker,
      category,
      location,
      slot,
      description,
      agreedPricePkr: amountPkr,
      serverBookingId: getServerBookingId() ?? undefined,
      messages: [...getMessages(), createMessage('customer', text)],
      search,
    });
    // Closes the whole flow, so Back does not return to the negotiation.
    router.replace(`/booking/${id}`);
  };

  return (
    <NegotiationScreen
      talk={{ worker, category, location, slot, description, messages: notice ? [...messages, notice] : messages }}
      counterPkr={counterPkr}
      workerOfferPkr={workerOfferPkr}
      agreed={agreed}
      onBack={goBack}
      onSend={send}
      onOffer={offer}
      onConfirm={confirm}
      onCannotAgree={async () => {
        if (!(await endOnServer())) return;
        if (removeOffer(worker)) goBack();
        else router.dismissTo('/book/no-workers');
      }}
    />
  );
}
