import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';

import { useLanguage } from '../../../i18n';
import { sampleWorkers, type Worker } from '../../../data/workers';
import { WorkersScreen } from '../../../screens/WorkersScreen';
import { isDemoMode } from '../../../services/demoMode';
import { useNearbyWorkers } from '../../../state/useNearbyWorkers';
import { useSearch } from '../../../state/SearchProvider';
import { hourSlots, type TimeSlot } from '../../../utils/bookingTimes';
import { goBack } from '../../../utils/navigation';

/** Results of a scheduled search. `?declined=1` first tells that the last worker declined. */
export default function WorkersRoute() {
  useLanguage();
  const { declined } = useLocalSearchParams<{ declined?: string }>();
  const { search, update } = useSearch();
  const [showDeclined, setShowDeclined] = useState(declined === '1');
  const { result } = useNearbyWorkers(isDemoMode() ? null : search.category, search, search.scheduledWindow);
  if (!search.category) return <Redirect href="/book" />;

  const firstSlots = new Map<string, TimeSlot>();
  const workers: Worker[] = [];
  if (isDemoMode()) {
    const first = hourSlots(search.scheduledWindow)[0];
    for (const worker of sampleWorkers) {
      if (first) firstSlots.set(worker.id, first);
      workers.push(worker);
    }
  } else if (result?.status === 'found') {
    for (const { worker, free } of result.workers) {
      if (free) firstSlots.set(worker.id, free);
      if (free || search.closed.some(item => item.workerId === worker.id)) workers.push(worker);
    }
  }
  const lastClosed = search.closed.at(-1)?.workerId;
  return (
    <WorkersScreen
      search={search}
      category={search.category}
      workers={workers}
      firstSlots={firstSlots}
      declinedBy={(showDeclined && workers.find((worker) => worker.id === lastClosed)) || null}
      onDismissDeclined={() => setShowDeclined(false)}
      onBack={goBack}
      onEdit={() => router.dismissTo('/book')}
      onViewProfile={(worker) => {
        update({ worker, slot: worker.id === search.worker?.id ? search.slot : null });
        router.push('/book/worker');
      }}
    />
  );
}
