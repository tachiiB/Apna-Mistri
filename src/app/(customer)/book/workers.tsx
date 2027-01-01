import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';

import { useLanguage } from '../../../i18n';
import { sampleWorkers } from '../../../data/workers';
import { WorkersScreen } from '../../../screens/WorkersScreen';
import { isDemoMode } from '../../../services/demoMode';
import { useNearbyWorkers } from '../../../state/useNearbyWorkers';
import { useSearch } from '../../../state/SearchProvider';
import { goBack } from '../../../utils/navigation';

/** Results of a scheduled search. `?declined=1` first tells that the last worker declined. */
export default function WorkersRoute() {
  useLanguage();
  const { declined } = useLocalSearchParams<{ declined?: string }>();
  const { search, update } = useSearch();
  const [showDeclined, setShowDeclined] = useState(declined === '1');
  const { result } = useNearbyWorkers(isDemoMode() ? null : search.category, search);
  if (!search.category) return <Redirect href="/book" />;

  // Live: real nearby workers of this category. Sample workers only in demo mode.
  const workers = isDemoMode()
    ? sampleWorkers
    : result?.status === 'found'
      ? result.workers.map((n) => n.worker)
      : [];
  const lastClosed = search.closed.at(-1)?.workerId;
  return (
    <WorkersScreen
      search={search}
      category={search.category}
      workers={workers}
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
