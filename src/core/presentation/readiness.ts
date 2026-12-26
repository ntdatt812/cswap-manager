import type { Account, AccountsSnapshot } from '../model/types';
import { needsSignIn, canSignInAgain } from '../model/accountPolicy';
import { accountName, usableAgainText, type PresentationOptions, type TooltipModel, type TooltipRow, type Translate } from './accountTree';
import { availability, type Availability } from './format';
import { hasUnavailableUsage } from './usageStatus';

/** Whether an account can serve requests now: {@link Availability}, or `signIn` when its login cannot work. */
export type AccountReadiness = Availability | { readonly state: 'signIn' };

/**
 * From what cswap reports, never a guess: an account whose usage cannot be read is `unknown`, not
 * usable. An API key has no plan limit to run into, so it counts as usable.
 */
export function accountReadiness(account: Account, now: number): AccountReadiness {
  if (needsSignIn(account, now)) {
    return { state: 'signIn' };
  }
  if (account.plan?.expired === true) {
    return { state: 'blocked' };
  }
  if (account.usageStatus === 'api_key') {
    return { state: 'usable' };
  }
  const state = availability(account, now);
  // Without a current reading only a limit that is still running says anything about the account.
  return hasUnavailableUsage(account) && state.state !== 'blocked' ? { state: 'unknown' } : state;
}

/**
 * Whether switching to the account helps now: in rotation, signed in, its usage known and no limit
 * full. Not an API key, which is billed per token instead of using a plan: that is chosen by hand.
 */
export function canTakeOver(account: Account, now: number): boolean {
  return account.disabled !== true && account.usageStatus !== 'api_key' && accountReadiness(account, now).state === 'usable';
}

/** Whether the account is one to use: not held out of rotation (disabled), or in use all the same. */
export function inUse(account: Account, snapshot: AccountsSnapshot): boolean {
  return account.disabled !== true || account.slot === snapshot.active.slot;
}

export interface UsableAccounts {
  /** The accounts counted: every one in rotation, and the active one. */
  readonly total: number;
  readonly usable: number;
  /** Accounts whose usage cswap could not read, so they may or may not be usable. */
  readonly unknown: number;
  /** Whether an account other than the active one can, or may, take over now. */
  readonly spare: boolean;
  /** The account at its limit that can be used again first, when cswap knows when. */
  readonly next?: { readonly slot: number; readonly at: number };
}

/** How many accounts can be used now. Accounts held out of rotation (disabled) are not counted. */
export function usableAccounts(snapshot: AccountsSnapshot, now: number): UsableAccounts {
  const counted = snapshot.accounts
    .filter((account) => inUse(account, snapshot))
    .map((account) => ({ slot: account.slot, readiness: accountReadiness(account, now) }));
  const count = (state: AccountReadiness['state']) => counted.filter((entry) => entry.readiness.state === state).length;
  const next = counted
    .flatMap(({ slot, readiness }) => (readiness.state === 'blocked' && readiness.until !== undefined ? [{ slot, at: readiness.until }] : []))
    .sort((a, b) => a.at - b.at || a.slot - b.slot)[0];
  return {
    total: counted.length,
    usable: count('usable'),
    unknown: count('unknown'),
    spare: counted.some((entry) => entry.slot !== snapshot.active.slot && (entry.readiness.state === 'usable' || entry.readiness.state === 'unknown')),
    ...(next === undefined ? {} : { next }),
  };
}

export interface UsableTextOptions extends PresentationOptions {
  /** A short clock time ("15:00", "Wed 15:00"); the full date and time when absent. */
  readonly formatClock?: (epoch: number) => string;
}

/**
 * The count for the status bar: `1/5 usable`, and while no other account can take over, the one that
 * is usable again first: `1/5 usable, #3 at 15:00`. Nothing with a single account.
 */
export function usableAccountsText(snapshot: AccountsSnapshot, options: UsableTextOptions): string | undefined {
  const { t, now } = options;
  const { total, usable, spare, next } = usableAccounts(snapshot, now);
  if (total < 2) {
    return undefined;
  }
  return spare || next === undefined
    ? t('{0}/{1} usable', usable, total)
    : t('{0}/{1} usable, #{2} at {3}', usable, total, next.slot, (options.formatClock ?? options.formatDateTime)(next.at));
}

/** The same for a tooltip, in full, with the accounts that need signing in again or a new token. */
export function usableAccountsRows(snapshot: AccountsSnapshot, options: PresentationOptions): TooltipRow[] {
  const { t, now } = options;
  const { total, usable, unknown, next } = usableAccounts(snapshot, now);
  if (total < 2) {
    return [];
  }
  const slots = (accounts: readonly Account[]) => accounts.map((account) => `#${account.slot}`).join(', ');
  const signIn = accountsToSignIn(snapshot, now);
  const newToken = snapshot.accounts.filter((account) => inUse(account, snapshot) && !canSignInAgain(account) && needsSignIn(account, now)).sort((a, b) => a.slot - b.slot);
  const count = t('{0} of {1}', usable, total);
  return [
    { label: t('Usable now'), value: unknown === 0 ? count : t('{0} ({1} unknown)', count, unknown) },
    ...(next === undefined ? [] : [{ label: t('Usable next'), value: `#${next.slot} ${usableAgainText(next.at, options)}` }]),
    ...(signIn.length === 0 ? [] : [{ label: t('Needs signing in again'), value: slots(signIn) }]),
    ...(newToken.length === 0 ? [] : [{ label: t('Needs a new token'), value: slots(newToken) }]),
  ];
}

/**
 * The accounts that cannot be used until they are signed in to again, in slot order: only those cswap
 * can sign in (`cswap login <slot>`), and not the ones the user holds out of rotation.
 */
export function accountsToSignIn(snapshot: AccountsSnapshot, now: number): Account[] {
  return snapshot.accounts
    .filter((account) => inUse(account, snapshot) && canSignInAgain(account) && needsSignIn(account, now))
    .sort((a, b) => a.slot - b.slot);
}

export interface SignInItemModel {
  /** May contain `$(codicon)` syntax. */
  readonly text: string;
  readonly tooltip: TooltipModel;
  readonly accessibilityLabel: string;
}

/** The status bar item that stays until every account listed is signed in again; undefined when none is. */
export function signInItem(accounts: readonly Account[], t: Translate): SignInItemModel | undefined {
  if (accounts.length === 0) {
    return undefined;
  }
  const label = accounts.length === 1 ? t('#{0} needs sign-in', accounts[0]?.slot ?? '?') : t('{0} need sign-in', accounts.length);
  return {
    text: `$(sign-in) ${label}`,
    tooltip: {
      title: t('Needs signing in again'),
      rows: accounts.map((account) => ({ label: `#${account.slot}`, value: accountName(account, t) })),
      notes: [
        t('Until then these accounts cannot be used. Signing in again does not switch accounts.'),
        accounts.length === 1 ? t('Click to sign in to it again.') : t('Click to sign in to them again, one after the other.'),
      ],
    },
    accessibilityLabel: `Cswap: ${label}`,
  };
}
