import type { CapacityOverview, Insight, TimelineItem } from '../../shared/dashboardProtocol';
import type { Account, AccountsSnapshot } from '../model/types';
import { needsSignIn } from '../model/accountPolicy';
import { activeAccount } from '../model/reconcile';
import { accountLevel, accountName, loginDue, slotLabel, type PresentationOptions } from './accountTree';
import { compactDuration, formatPercent, usageLevel, fullestWindow, futureResets, planWindows, clamp, quotaUsedUp } from './format';
import { accountsToSignIn, inUse, canTakeOver } from './readiness';
import { hasUnavailableUsage, usageProblem } from './usageStatus';

/** How far ahead the reset timeline looks. */
export const TIMELINE_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
/** "Use it before it resets" only for quota worth spending, resetting soon. */
export const USE_BEFORE_RESET_MIN_LEFT = 25;
export const USE_BEFORE_RESET_WITHIN_MS = 3 * 24 * 60 * 60 * 1000;

export interface InsightOptions extends PresentationOptions {
  /** Locale-aware number with one decimal ("3.1", "3,1"). */
  readonly formatDecimal?: (value: number) => string;
}

/** Usage of the window that limits the account (its fullest rate window). */
export function limitingPct(account: Account): number | undefined {
  return fullestWindow(account)?.pct;
}

/** Quota left on the limiting window, 0–100: none once it is used up; undefined when unknown. */
export function remainingPct(account: Account, now: number): number | undefined {
  const used = quotaUsedUp(account, now) === undefined ? limitingPct(account) : 100;
  return used === undefined ? undefined : clamp(100 - used, 0, 100);
}

/**
 * When the limiting window's quota comes back: the reset of the fullest window (the latest one when
 * several are equally full), so a reset is always paired with the percentage it refers to. Of a quota
 * that is used up, when it ends being so.
 */
export function nextReset(account: Account, now: number): number | undefined {
  const usedUp = quotaUsedUp(account, now);
  if (usedUp !== undefined) {
    return usedUp.until;
  }
  const used = limitingPct(account);
  if (used === undefined) {
    return undefined;
  }
  const resets = futureResets(planWindows(account.usage).filter((window) => window.pct === used), now);
  return resets.length === 0 ? undefined : Math.max(...resets);
}

/** An account worth suggesting: it can take over, its quota left is known, and it is not almost used up itself. */
function worthSwitchingTo(account: Account, options: PresentationOptions): boolean {
  return canTakeOver(account, options.now) && remainingPct(account, options.now) !== undefined && accountLevel(account, options) !== 'critical';
}

const label = (account: Account, options: PresentationOptions) => slotLabel(account, options.t);

/** Accounts that cannot be used without a new sign-in, with the button that does it, and logins about to expire. */
function loginInsights(snapshot: AccountsSnapshot, options: PresentationOptions): Insight[] {
  const { t, now } = options;
  const slots = (accounts: readonly Account[]) => accounts.map((account) => `#${account.slot}`).join(', ');
  const lapsed = accountsToSignIn(snapshot, now);
  const soon = snapshot.accounts
    .flatMap((account) => {
      const due = loginDue(account, now);
      return due === undefined || !inUse(account, snapshot) || needsSignIn(account, now) ? [] : [{ account, expiresAt: due.expiresAt }];
    })
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const [first] = soon;
  return [
    ...(lapsed.length === 0
      ? []
      : [
          {
            id: 'relogin' as const,
            tone: 'error' as const,
            title: t('Needs signing in again'),
            text: t('{0} cannot be used until signed in to again. Signing in again does not switch accounts.', slots(lapsed)),
            actionLabel: t('Sign In Again'),
          },
        ]),
    ...(first === undefined
      ? []
      : [
          {
            id: 'relogin-soon' as const,
            tone: 'warning' as const,
            title: t('Re-login due soon'),
            text: t(
              '{0}: the stored login expires in {1}. Log in again with /login in Claude Code; the extension then stores the new login.',
              slots(soon.map((entry) => entry.account)),
              compactDuration(first.expiresAt - now),
            ),
          },
        ]),
  ];
}

/**
 * Suggestions from cswap's own numbers: switch before the active account runs out, spend quota that
 * is about to reset unused, renew logins. Never a forecast: only usage, limits and reset times.
 */
export function buildInsights(snapshot: AccountsSnapshot, options: PresentationOptions): Insight[] {
  const { t, now } = options;
  const insights: Insight[] = [];
  const logins = loginInsights(snapshot, options);
  const active = activeAccount(snapshot);
  const others = snapshot.accounts.filter((account) => account !== active && worthSwitchingTo(account, options));
  const byHeadroom = [...others].sort((a, b) => (remainingPct(b, now) ?? 0) - (remainingPct(a, now) ?? 0) || a.slot - b.slot);

  let suggested: number | undefined;
  if (active !== undefined) {
    const level = accountLevel(active, options);
    const activeLeft = remainingPct(active, now);
    // Only an account with more quota left than the active one is worth switching to.
    const best = byHeadroom.find((candidate) => activeLeft === undefined || (remainingPct(candidate, now) ?? 0) > activeLeft);
    if (level === 'critical' || level === 'warning' || hasUnavailableUsage(active)) {
      if (best !== undefined) {
        suggested = best.slot;
        // Say when the active account resets: if that is soon, waiting can beat switching.
        const activeReset = nextReset(active, now);
        const bestLeft = formatPercent(remainingPct(best, now) ?? 0);
        const dead = activeLeft === undefined && needsSignIn(active, now);
        insights.push({
          id: 'switch-now',
          tone: level === 'critical' || dead ? 'error' : 'warning',
          title: dead
            ? t('The active account cannot be used')
            : activeLeft === undefined
              ? t('The usage of the active account is not known')
              : activeLeft === 0
                ? t('The quota of the active account is used up')
                : level === 'critical'
                  ? t('The active account is almost used up')
                  : t('The active account is running low'),
          text:
            activeLeft === undefined
              ? t('{0}: {1}. {2} has {3} left.', label(active, options), usageProblem(active, now, t)?.text ?? t('usage unknown'), label(best, options), bestLeft)
              : activeReset === undefined
                ? t('{0} has {1} left; {2} has {3} left.', label(active, options), formatPercent(activeLeft), label(best, options), bestLeft)
                : t('{0} has {1} left and resets in {2}; {3} has {4} left.', label(active, options), formatPercent(activeLeft), compactDuration(activeReset - now), label(best, options), bestLeft),
          switchSlot: best.slot,
          actionLabel: t('Switch to #{0}', best.slot),
        });
      } else {
        const resets = snapshot.accounts
          .map((account) => ({ account, at: nextReset(account, now) }))
          .filter((entry): entry is { account: Account; at: number } => entry.at !== undefined)
          .sort((a, b) => a.at - b.at);
        const first = resets[0];
        insights.push({
          id: 'all-limited',
          tone: 'warning',
          title: t('No other account has quota to spare'),
          text: first === undefined ? t('No reset time is known yet.') : t('The first reset is {0} in {1}.', label(first.account, options), compactDuration(first.at - now)),
        });
      }
    }

    // Quota that resets soon is lost if nobody uses it: suggest spending it first.
    const activeReset = nextReset(active, now);
    const perishable = others
      .map((account) => ({ account, left: remainingPct(account, now) ?? 0, at: nextReset(account, now) }))
      .filter(
        (entry): entry is { account: Account; left: number; at: number } =>
          entry.at !== undefined &&
          entry.account.slot !== suggested &&
          entry.left >= USE_BEFORE_RESET_MIN_LEFT &&
          entry.at - now <= USE_BEFORE_RESET_WITHIN_MS &&
          (activeReset === undefined || entry.at < activeReset),
      )
      .sort((a, b) => a.at - b.at)[0];
    if (perishable !== undefined) {
      insights.push({
        id: 'use-before-reset',
        tone: 'active',
        title: t('Use quota before it resets'),
        text: t('{0} still has {1} left and resets in {2}; what is not used by then is lost.', label(perishable.account, options), formatPercent(perishable.left), compactDuration(perishable.at - now)),
        switchSlot: perishable.account.slot,
        actionLabel: t('Switch to #{0}', perishable.account.slot),
      });
    }

    if (insights.length === 0 && logins.length === 0 && activeLeft !== undefined) {
      insights.push({
        id: 'all-good',
        tone: 'ok',
        title: t('All good'),
        text: t('{0} has {1} left. Nothing to do right now.', label(active, options), formatPercent(activeLeft)),
      });
    }
  }

  return [...insights, ...logins];
}

/** Quota left across accounts in rotation with known usage, counted in full accounts. */
export function buildCapacity(snapshot: AccountsSnapshot, options: InsightOptions): CapacityOverview | undefined {
  const { t, now } = options;
  const known = (account: Account) => !hasUnavailableUsage(account) || quotaUsedUp(account, now) !== undefined;
  const counted = snapshot.accounts.filter((account) => account.disabled !== true && known(account) && remainingPct(account, options.now) !== undefined);
  if (counted.length === 0) {
    return undefined;
  }
  const left = counted.reduce((sum, account) => sum + (remainingPct(account, now) ?? 0), 0);
  const share = left / counted.length;
  const decimal = options.formatDecimal ?? ((value: number) => value.toFixed(1));
  const excluded = snapshot.accounts.length - counted.length;
  return {
    value: `${decimal(left / 100)} / ${counted.length}`,
    caption: t('full accounts of quota left'),
    ...(excluded > 0 ? { detail: t('{0} not counted (disabled or usage unknown)', excluded) } : {}),
    pct: share,
    level: usageLevel(100 - share, options.thresholds),
  };
}

/** Next reset per account within the horizon, soonest first. */
export function buildTimeline(snapshot: AccountsSnapshot, options: PresentationOptions): TimelineItem[] {
  const { t, now } = options;
  return snapshot.accounts
    .map((account) => ({ account, at: nextReset(account, now) }))
    .filter((entry): entry is { account: Account; at: number } => entry.at !== undefined && entry.at - now <= TIMELINE_HORIZON_MS)
    .sort((a, b) => a.at - b.at || a.account.slot - b.account.slot)
    .map(({ account, at }) => {
      const left = remainingPct(account, now);
      return {
        slot: account.slot,
        name: accountName(account, t),
        active: account.slot === snapshot.active.slot,
        whenText: t('in {0}', compactDuration(at - now)),
        position: clamp(((at - now) / TIMELINE_HORIZON_MS) * 100, 0, 100),
        remainingText: left === undefined ? t('usage unknown') : t('{0} left', formatPercent(left)),
        level: accountLevel(account, options),
      };
    });
}
