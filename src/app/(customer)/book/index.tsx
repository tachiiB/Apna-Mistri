import { router } from 'expo-router';

import { useLanguage } from '../../../i18n';
import { sampleWorkers } from '../../../data/workers';
import { SetupScreen } from '../../../screens/SetupScreen';
import { workersApi } from '../../../services/workers';
import { isDemoMode } from '../../../services/demoMode';
import { useCustomer } from '../../../state/CustomerProvider';
import { useSearch } from '../../../state/SearchProvider';
import { goBack } from '../../../utils/navigation';

export default function SetupRoute() {
  useLanguage();
  const { search, update } = useSearch();
  const { profile } = useCustomer();

  const startSearch = async () => {
    const description = search.description.trim();
    if (search.type === 'urgent' && search.category) {
      let offers = sampleWorkers;
      if (!isDemoMode()) {
        const nearby = await workersApi.findNearby({
          category: search.category,
          location: search.location || profile.address,
          coords: search.coords,
          description,
        }).catch(() => []);
        offers = nearby.map((n) => n.worker);
      }
      update({ description, offers });
      router.push('/book/offers');
    } else {
      update({ description, slot: null });
      router.push('/book/workers');
    }
  };

  return (
    <SetupScreen
      search={search}
      savedAddress={profile.address}
      savedCoords={profile.coords}
      onChange={update}
      onBack={goBack}
      onSearch={startSearch}
    />
  );
}
