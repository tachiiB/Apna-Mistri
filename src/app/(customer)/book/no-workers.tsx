import { router } from 'expo-router';

import { useLanguage } from '../../../i18n';
import { sampleWorkers } from '../../../data/workers';
import { NoWorkersScreen } from '../../../screens/NoWorkersScreen';
import { isDemoMode } from '../../../services/demoMode';
import { workersApi } from '../../../services/workers';
import { useSearch } from '../../../state/SearchProvider';
import { useUnreadChatCount } from '../../../state/useChats';
import { openTab } from '../../../utils/navigation';

export default function NoWorkersRoute() {
  useLanguage();
  const { search, update } = useSearch();
  return (
    <NoWorkersScreen
      unreadChats={useUnreadChatCount()}
      search={search}
      onTryAgain={async () => {
        if (isDemoMode()) {
          update({ offers: sampleWorkers });
        } else if (search.category) {
          try {
            const nearby = await workersApi.findNearby({
              category: search.category,
              location: search.location,
              coords: search.coords,
              description: search.description,
            });
            update({ offers: nearby.map((n) => n.worker) });
          } catch {
            update({ offers: [] });
          }
        }
        router.replace('/book/offers');
      }}
      onEdit={() => router.dismissTo('/book')}
      onCancel={() => openTab('home')}
      onTabPress={openTab}
    />
  );
}
