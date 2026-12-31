import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  calculateEarnings,
  SAMPLE_MONTHLY_GOAL_PKR,
  samplePayments,
  type Earnings,
  type Payment,
} from '../data/earnings';
import { isDemoMode } from '../services/apiConfig';
import { workerApi } from '../services/workerApi';
import { readSaved, save } from '../utils/storage';
import { useToday } from './hooks';

const STORAGE_KEY = 'worker-earnings';

type SavedEarnings = { payments: Payment[]; monthlyGoalPkr: number };

const load = (): SavedEarnings =>
  readSaved<SavedEarnings>(STORAGE_KEY) ?? {
    payments: samplePayments(Date.now()),
    monthlyGoalPkr: SAMPLE_MONTHLY_GOAL_PKR,
  };

/**
 * What the worker earned, and the monthly goal, kept on this phone.
 * BACKEND(earnings): load the payments from the server and save the goal there.
 */
export function useEarnings() {
  const demo = isDemoMode();
  const [saved, setSaved] = useState(load);
  const [serverEarnings, setServerEarnings] = useState<Earnings | null>(null);
  const today = useToday();

  useEffect(() => save(STORAGE_KEY, saved), [saved]);

  /** A job counts once, however often its completion is reported. */
  const recordPayment = useCallback(
    (payment: Payment) =>
      setSaved((current) =>
        current.payments.some(({ bookingId }) => bookingId === payment.bookingId)
          ? current
          : { ...current, payments: [...current.payments, payment] },
      ),
    [],
  );
  const setMonthlyGoal = useCallback(
    (monthlyGoalPkr: number) => {
      setSaved((current) => ({ ...current, monthlyGoalPkr }));
      setServerEarnings((current) =>
        current
          ? {
              ...current,
              monthlyGoalPkr,
              goalPercent:
                monthlyGoalPkr > 0
                  ? Math.min(100, Math.floor((current.monthPkr * 100) / monthlyGoalPkr))
                  : 0,
            }
          : current,
      );
      if (!demo) workerApi.saveMonthlyGoal(monthlyGoalPkr).catch(() => {});
    },
    [demo],
  );
  const refreshEarnings = useCallback(async () => {
    if (demo) return;
    try {
      setServerEarnings(await workerApi.earnings(saved.monthlyGoalPkr));
    } catch {
      // Keep the last known figures; the next live event retries.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demo]);

  const localEarnings = useMemo(
    () => calculateEarnings(saved.payments, saved.monthlyGoalPkr, today),
    [saved, today],
  );
  const earnings = demo
    ? localEarnings
    : (serverEarnings ?? { ...localEarnings, todayPkr: 0, todayJobs: 0, monthPkr: 0, goalPercent: 0, lifetimeJobs: 0, lifetimePkr: 0 });
  return { earnings, recordPayment, setMonthlyGoal, refreshEarnings };
}
