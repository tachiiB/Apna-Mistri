import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import type { Worker } from '../../data/workers';
import { isDemoMode } from '../../services/demoMode';
import { workersApi } from '../../services/workers';

import { useLanguage } from '../../i18n';
import { sampleWorkers } from '../../data/workers';
import { HomeScreen } from '../../screens/HomeScreen';
import { useCustomer } from '../../state/CustomerProvider';
import { useUnreadChatCount } from '../../state/useChats';
import { openNotifications, openSupport, openTab } from '../../utils/navigation';

export default function HomeRoute() {
  useLanguage();
  const { unreadCount, profile } = useCustomer();
  const [nearby, setNearby] = useState<Worker[]>(isDemoMode() ? sampleWorkers : []);
  useEffect(() => {
    if (isDemoMode() || (!profile.address && !profile.coords)) return;
    let live = true;
    workersApi
      .findNearby({ category: 'Plumber', location: profile.address, coords: profile.coords })
      .then((rows) => live && setNearby(rows.map((n) => n.worker)))
      .catch(() => live && setNearby([]));
    return () => { live = false; };
  }, [profile.address, profile.coords]);
  return (
    <HomeScreen
      workers={nearby}
      notificationCount={unreadCount}
      unreadChats={useUnreadChatCount()}
      onBook={(type, category) => router.push({ pathname: '/book', params: { type, category } })}
      onFindWorkers={(typing) =>
        router.navigate({ pathname: '/book/find', params: typing ? { typing: '1' } : {} })
      }
      onHowItWorks={() => router.navigate('/how-it-works')}
      onSupport={openSupport}
      onNotificationsPress={openNotifications}
      onTabPress={openTab}
    />
  );
}
