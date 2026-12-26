import type { SwitchStrategy } from '../cli/cswapCli';
import type { Account, AccountsSnapshot } from '../model/types';
import { needsSignIn, canSignInAgain } from '../model/accountPolicy';
import { activeAccount } from '../model/reconcile';
import {
  accountIcon,
  accountLevel,
  accountName,
  hasCustomName,
  relativeAge,
  rowColumns,
  usableAgainAt,
  usableAgainText,
  usageColumnsText,
  type PresentationOptions,
  type RowColumns,
} from './accountTree';
import { formatPercent, fullestWindow, padDigits, quotaUsedUp, soonestReset, usageAgeMs, usageBar, WEEKLY_WINDOW } from './format';
import { hasUnavailableUsage, usageProblem } from './usageStatus';
import { withoutPassedResets } from './passedResets';
import { planName } from './limits';
import { canTakeOver, accountReadiness } from './readiness';
import { sanitizeLabel } from '../security/redact';

export type QuickSwitchAction =
  | { readonly kind: 'strategy'; readonly strategy: SwitchStrategy }
  | { readonly kind: 'account'; readonly slot: number; readonly active: boolean }
  /** An account whose login cannot work: picking it signs it in again instead of switching. */
  | { readonly kind: 'signIn'; readonly slot: number };

export type PickerTone = 'warning' | 'critical';

/**
 * The coloured icons shipped in `media/picker/` (`<icon>-<tone>-<theme>.svg`): a quick pick
 * ignores theme-icon colours, so the colour has to be in the image. Undefined for any other pair.
 */
export function colouredPickerIcon(iconId: string | undefined, tone: PickerTone | undefined): string | undefined {
  const name = `${iconId}-${tone}`;
  return ['pass-filled-warning', 'pass-filled-critical', 'warning-warning', 'error-critical'].includes(name) ? name : undefined;
}

export interface QuickSwitchItemModel {
  /** Display-ready: text from cswap is already neutralised here, and it may hold usage-bar icons. */
  readonly label: string;
  readonly description?: string;
  readonly detail?: string;
  readonly iconId?: string;
  /** An account near (`warning`) or at (`critical`) its limit, for a coloured icon. */
  readonly tone?: PickerTone;
  readonly separator?: boolean;
  readonly action?: QuickSwitchAction;
}

/**
 * The usage columns of an account's label: the sidebar's columns with one bar per window (full
 * width for a single window, shorter when several share the line), so the bars, percentages and
 * reset times line up from one account to the next.
 */
function usageColumns(account: Account, options: PresentationOptions, columns: RowColumns): string[] {
  const { t } = options;
  const problem = usageProblem(account, options.now, t);
  const windows = hasUnavailableUsage(account) ? [] : (account.usage?.windows ?? []);
  if (windows.length === 0) {
    return [problem === undefined ? t('usage unknown') : sanitizeLabel(problem.text)];
  }
  const width = Math.max(windows.length, columns.windowKeys.length) === 1 ? 10 : 6;
  const shown = usageColumnsText(account, options, columns, {
    label: sanitizeLabel,
    bar: (window) => usageBar(window.pct ?? 0, width, options.barStyle, { icons: true }),
  });
  return problem === undefined ? shown : [...shown, sanitizeLabel(problem.text)];
}

function detailLine(account: Account, active: boolean, snapshot: AccountsSnapshot, options: PresentationOptions): string {
  const { t } = options;
  const parts: string[] = [];
  if (active) {
    parts.push(t('Current'));
  }
  if (account.disabled === true) {
    parts.push(t('Disabled'));
  }
  const usableAt = active ? undefined : usableAgainAt(account, options.now);
  if (usableAt !== undefined) {
    parts.push(t('usable again {0}', usableAgainText(usableAt, options)));
  }
  if (hasCustomName(account) && account.email !== undefined) {
    parts.push(account.email);
  }
  const plan = planName(account);
  if (plan !== undefined) {
    // The subscription status is only worth showing when something is wrong with it.
    parts.push(account.plan?.expired === true ? t('{0} (expired)', plan) : plan);
  }
  for (const scope of account.usage?.scoped ?? []) {
    parts.push(`${scope.name} ${scope.pct === undefined ? '?' : formatPercent(scope.pct)}`);
  }
  const age = usageAgeMs(account, snapshot.capturedAt, options.now);
  if (age !== undefined) {
    parts.push(t('updated {0}', relativeAge(age, t)));
  }
  return parts.join(' · ');
}

export type QuickSwitchGroup = 'current' | 'available' | 'atLimit' | 'signIn' | 'other';

/**
 * Where an account belongs in the picker:
 * - `current`: the active account (context, listed once);
 * - `available`: it can take over now ({@link canTakeOver}), whatever colour its usage has;
 * - `atLimit`: a limit is full or the server refuses it — only useful once that resets;
 * - `signIn`: its login has expired or needs a new sign-in — switching to it would stop the running
 *   sessions, so it is offered for signing in again;
 * - `other`: disabled, plan expired, billed per token, usage unavailable or unknown.
 */
export function quickSwitchGroup(account: Account, active: boolean, now: number): QuickSwitchGroup {
  if (active) {
    return 'current';
  }
  if (canTakeOver(account, now)) {
    return 'available';
  }
  const { state } = accountReadiness(account, now);
  if (state === 'signIn') {
    return 'signIn';
  }
  return state === 'blocked' && account.disabled !== true && account.plan?.expired !== true ? 'atLimit' : 'other';
}

export type StrategyPick =
  | { readonly kind: 'switch'; readonly slot: number }
  /** With cswap's own reason for staying. */
  | { readonly kind: 'stay'; readonly reason: 'already-best' | 'usage-unavailable' }
  | { readonly kind: 'none' };

/**
 * Used share of the limit that binds first, as cswap measures it for its strategies
 * (`oauth.account_headroom`): the plan's own windows, and the per-model limits only as far as
 * `autoswitch.model` names them (`all`, or names separated by commas). An account the server refuses
 * is at its limit until the refusal ends. A setup-token reading (`headers`) that lacks a window that
 * counts is unknown: one low window must not pass for an account with most of its quota left.
 */
function usedPct(account: Account, models: string | undefined, now: number): number | undefined {
  const { usage } = account;
  if (quotaUsedUp(account, now) !== undefined) {
    return 100;
  }
  if (usage === undefined) {
    return undefined;
  }
  const names = (models ?? '')
    .toLowerCase()
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const reported = usage.scoped.map((scope) => scope.name.toLowerCase());
  // `all` is never reported as a name, so such a reading cannot be shown complete, as in cswap.
  if (usage.source === 'headers' && !(usage.windows.some((window) => window.key === WEEKLY_WINDOW) && names.every((name) => reported.includes(name)))) {
    return undefined;
  }
  const counted = usage.scoped.filter((scope) => names.includes('all') || names.includes(scope.name.toLowerCase()));
  const values = [fullestWindow(account)?.pct, ...counted.map((scope) => scope.pct)].filter((pct): pct is number => pct !== undefined);
  return values.length === 0 ? undefined : Math.max(...values);
}

/**
 * Whether the extension picks a strategy's slot itself ({@link strategyTarget}) instead of leaving it to
 * cswap, whose strategies would miss that an account cannot be used: its login does not work, or its
 * quota is used up and only the last reading says so (cswap then takes its usage for unknown, which
 * `next-available` does not skip, and stays on an active account in that state).
 */
export function picksStrategyTarget(snapshot: AccountsSnapshot, now: number): boolean {
  return snapshot.accounts.some((account) => needsSignIn(account, now) || (account.usage === undefined && quotaUsedUp(account, now) !== undefined));
}

/**
 * The slot a strategy should land on when cswap would miss that some account cannot be used
 * ({@link picksStrategyTarget}). cswap's own strategies skip only disabled slots, slots without a stored
 * login and those it knows to be full, so they could pick an account whose login has expired and stop
 * the running sessions; then the extension picks among the
 * accounts that can take over ({@link canTakeOver}, and no limit `models` names is full): `best` the
 * one with the most quota left, `next-available` the next slot after the active one, round the
 * slots, and when none can, the next one whose usage is unknown, which cswap does not skip either.
 * Like cswap's `best`, the extension stays on an active account that has as much quota left (a
 * tie stays) or whose usage is unknown. The colour thresholds play no part.
 */
export function strategyTarget(read: AccountsSnapshot, strategy: SwitchStrategy, now: number, models?: string): StrategyPick {
  const snapshot = withoutPassedResets(read, now);
  const active = snapshot.active.slot;
  const used = (account: Account) => usedPct(account, models, now);
  const candidates = snapshot.accounts
    .filter((account) => account.slot !== active && canTakeOver(account, now) && (used(account) ?? 0) < 100)
    .sort((a, b) => a.slot - b.slot);
  if (strategy === 'best') {
    const best = [...candidates].sort((a, b) => missingLast(used(a)) - missingLast(used(b)) || a.slot - b.slot)[0];
    if (best === undefined) {
      return { kind: 'none' };
    }
    const current = activeAccount(snapshot);
    if (current !== undefined && current.disabled !== true && !needsSignIn(current, now)) {
      const currentUsed = used(current);
      const bestUsed = used(best);
      if (currentUsed === undefined || bestUsed === undefined) {
        return { kind: 'stay', reason: 'usage-unavailable' };
      }
      if (bestUsed >= currentUsed) {
        return { kind: 'stay', reason: 'already-best' };
      }
    }
    return { kind: 'switch', slot: best.slot };
  }
  const after = (accounts: readonly Account[]) => accounts.find((account) => active === undefined || account.slot > active) ?? accounts[0];
  const unread = snapshot.accounts
    .filter((account) => account.slot !== active && account.disabled !== true && accountReadiness(account, now).state === 'unknown')
    .sort((a, b) => a.slot - b.slot);
  const next = after(candidates) ?? after(unread);
  return next === undefined ? { kind: 'none' } : { kind: 'switch', slot: next.slot };
}

const missingLast = (value: number | undefined): number => value ?? Number.POSITIVE_INFINITY;

/**
 * Items for the quick switch picker, arranged by what the user is likely to want: the automatic
 * strategies, the current account, accounts with the most headroom, accounts at their limit by
 * soonest reset, then disabled/unknown ones. Slot numbers stay in every label and everything
 * remains searchable. Each account shows a usage bar per window with the next reset; plan,
 * per-model usage and data age sit on the secondary line.
 */
export function buildQuickSwitchItems(read: AccountsSnapshot, options: PresentationOptions): QuickSwitchItemModel[] {
  const { t, now } = options;
  const snapshot = withoutPassedResets(read, now);
  const groups: Record<QuickSwitchGroup, Account[]> = { current: [], available: [], atLimit: [], signIn: [], other: [] };
  for (const account of snapshot.accounts) {
    groups[quickSwitchGroup(account, snapshot.active.slot === account.slot, now)].push(account);
  }
  const used = (account: Account) => missingLast(fullestWindow(account)?.pct);
  groups.available.sort((a, b) => used(a) - used(b) || a.slot - b.slot);
  // Soonest usable first: cswap 1.6 says when (all full limits reset), else the next reset.
  const freesUp = (account: Account) => missingLast(usableAgainAt(account, now) ?? soonestReset(account, now));
  groups.atLimit.sort((a, b) => freesUp(a) - freesUp(b) || a.slot - b.slot);
  groups.signIn.sort((a, b) => a.slot - b.slot);
  groups.other.sort((a, b) => a.slot - b.slot);

  // Same columns as the sidebar: slot, usage and reset first (padded), the name last.
  const columns = rowColumns(snapshot.accounts);
  const accountItem = (account: Account): QuickSwitchItemModel => {
    const active = snapshot.active.slot === account.slot;
    const detail = detailLine(account, active, snapshot, options);
    const level = accountLevel(account, options);
    return {
      label: [padDigits(String(account.slot), columns.slotDigits), ...usageColumns(account, options, columns), sanitizeLabel(accountName(account, t))].join(' · '),
      ...(detail.length > 0 ? { detail } : {}),
      iconId: accountIcon(account, active, level).id,
      ...(level === 'warning' || level === 'critical' ? { tone: level } : {}),
      action: { kind: 'account', slot: account.slot, active },
    };
  };
  const signInReason = (account: Account) => {
    const problem = usageProblem(account, now, t);
    return problem?.tone === 'error' ? sanitizeLabel(problem.text) : t('login expired');
  };
  // Not a switch target: what is wrong, and that picking it signs it in again.
  const signInItem = (account: Account): QuickSwitchItemModel => ({
    label: [
      padDigits(String(account.slot), columns.slotDigits),
      signInReason(account),
      sanitizeLabel(accountName(account, t)),
    ].join(' · '),
    detail: canSignInAgain(account)
      ? t('Pick to sign in to it again. Claude Code is not switched to it, so the sessions that are running keep working.')
      : t('Claude Code is not switched to it while its login does not work. An account added from a token or API key has no sign-in: remove it, then add the new token.'),
    iconId: 'sign-in',
    action: { kind: 'signIn', slot: account.slot },
  });
  const section = (title: string, accounts: Account[], item = accountItem): QuickSwitchItemModel[] =>
    accounts.length === 0 ? [] : [{ label: title, separator: true }, ...accounts.map(item)];

  return [
    { label: t('Pick automatically'), separator: true },
    {
      label: t('Most headroom'),
      description: t('the account with the most quota left'),
      iconId: 'sparkle',
      action: { kind: 'strategy', strategy: 'best' },
    },
    {
      label: t('Next available'),
      description: t('the next account that is not at its limit'),
      iconId: 'arrow-right',
      action: { kind: 'strategy', strategy: 'next-available' },
    },
    ...section(t('Current account'), groups.current),
    ...section(t('Available'), groups.available),
    ...section(t('At limit'), groups.atLimit),
    ...section(t('Needs signing in again'), groups.signIn, signInItem),
    ...section(t('Disabled or unknown'), groups.other),
  ];
}
