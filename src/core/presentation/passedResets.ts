import type { Account, AccountUsage, AccountsSnapshot, UsageMetrics } from '../model/types';
import { epochOf } from '../model/time';

/** A reset time that has passed: the stored figures describe the window that ended. */
export function resetPassed(resetsAt: string | undefined, now: number): boolean {
  const epoch = epochOf(resetsAt);
  return epoch !== undefined && epoch <= now;
}

/** Figures that belong to one window period; its reset time and name stay. */
const PERIOD_FIGURES = ['pct', 'expectedPct', 'aheadOfPace', 'projectedExhaustionAt', 'willLastToReset', 'used'] as const;

function withoutEndedFigures<T extends UsageMetrics>(metrics: T, now: number): T {
  if (metrics.pct === undefined || !resetPassed(metrics.resetsAt, now)) {
    return metrics;
  }
  const copy: Partial<Record<keyof UsageMetrics, unknown>> = { ...metrics };
  for (const key of PERIOD_FIGURES) {
    delete copy[key];
  }
  return copy as T;
}

function usageWithoutPassedResets(usage: AccountUsage | undefined, now: number): AccountUsage | undefined {
  if (usage === undefined) {
    return undefined;
  }
  const windows = usage.windows.map((window) => withoutEndedFigures(window, now));
  const scoped = usage.scoped.map((scope) => withoutEndedFigures(scope, now));
  const unchanged = windows.every((window, index) => window === usage.windows[index]) && scoped.every((scope, index) => scope === usage.scoped[index]);
  return unchanged ? usage : { ...usage, windows, scoped };
}

/**
 * An account whose windows past their reset time show no figure: until cswap reads the account
 * again, the stored percentage is the one of the window that ended. cswap 1.3's `list` shows `?`
 * for such a window; so does every view here, and the colours follow (an unknown figure is not
 * yellow or red). The reset time stays, so the row can say it has passed.
 */
export function accountWithoutPassedResets(account: Account, now: number): Account {
  const usage = usageWithoutPassedResets(account.usage, now);
  const lastGoodUsage = usageWithoutPassedResets(account.lastGoodUsage, now);
  if (usage === account.usage && lastGoodUsage === account.lastGoodUsage) {
    return account;
  }
  return { ...account, ...(usage === undefined ? {} : { usage }), ...(lastGoodUsage === undefined ? {} : { lastGoodUsage }) };
}

/** {@link accountWithoutPassedResets} for every account; the same snapshot when nothing has passed. */
export function withoutPassedResets(snapshot: AccountsSnapshot, now: number): AccountsSnapshot {
  const accounts = snapshot.accounts.map((account) => accountWithoutPassedResets(account, now));
  return accounts.every((account, index) => account === snapshot.accounts[index]) ? snapshot : { ...snapshot, accounts };
}
