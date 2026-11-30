import type { SwitchStrategy } from '../cli/cswapCli';
import type { Account, AccountsSnapshot } from '../model/types';
import {
  accountLevel,
  accountName,
  hasCustomName,
  hasUnavailableUsage,
  relativeAge,
  rowColumns,
  usageColumnsText,
  type PresentationOptions,
  type RowColumns,
} from './accountTree';
import { epochOf, formatPercent, maxUsagePct, padDigits, usageAgeMs, usageBar } from './format';
import { sanitizeLabel } from './statusBar';
import { usageStatusText } from './usageStatus';
import { withoutPassedResets } from './passedResets';

export type QuickSwitchAction =
  | { readonly kind: 'strategy'; readonly strategy: SwitchStrategy }
  | { readonly kind: 'account'; readonly slot: number; readonly active: boolean };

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
  if (account.usageStatus !== undefined && hasUnavailableUsage(account)) {
    return [sanitizeLabel(usageStatusText(account.usageStatus, t))];
  }
  const windows = account.usage?.windows ?? [];
  if (windows.length === 0) {
    return [t('usage unknown')];
  }
  const width = Math.max(windows.length, columns.windowKeys.length) === 1 ? 10 : 6;
  return usageColumnsText(account, options, columns, {
    label: sanitizeLabel,
    bar: (window) => usageBar(window.pct ?? 0, width, options.barStyle, { icons: true }),
  });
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
  if (hasCustomName(account) && account.email !== undefined) {
    parts.push(account.email);
  }
  const plan = account.plan?.displayName ?? account.plan?.label;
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

function accountIcon(account: Account, active: boolean, options: PresentationOptions): string {
  if (active) {
    return 'pass-filled';
  }
  if (hasUnavailableUsage(account)) {
    return 'circle-slash';
  }
  switch (accountLevel(account, options.thresholds)) {
    case 'critical':
      return 'error';
    case 'warning':
      return 'warning';
    default:
      return 'account';
  }
}

export type QuickSwitchGroup = 'current' | 'available' | 'atLimit' | 'other';

/**
 * Where an account belongs in the picker:
 * - `current`: the active account (context, listed once);
 * - `available`: usage known and below the critical threshold, in rotation;
 * - `atLimit`: at or above the critical threshold — only useful once it resets;
 * - `other`: disabled, usage unavailable or unknown.
 */
export function quickSwitchGroup(account: Account, active: boolean, options: PresentationOptions): QuickSwitchGroup {
  if (active) {
    return 'current';
  }
  if (account.disabled === true || hasUnavailableUsage(account) || (account.usage?.windows.length ?? 0) === 0) {
    return 'other';
  }
  return accountLevel(account, options.thresholds) === 'critical' ? 'atLimit' : 'available';
}

function soonestFutureReset(account: Account, now: number): number | undefined {
  const resets = (account.usage?.windows ?? [])
    .map((window) => epochOf(window.resetsAt))
    .filter((epoch): epoch is number => epoch !== undefined && epoch > now);
  return resets.length === 0 ? undefined : Math.min(...resets);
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
  const groups: Record<QuickSwitchGroup, Account[]> = { current: [], available: [], atLimit: [], other: [] };
  for (const account of snapshot.accounts) {
    groups[quickSwitchGroup(account, snapshot.active.slot === account.slot, options)].push(account);
  }
  groups.available.sort((a, b) => missingLast(maxUsagePct(a)) - missingLast(maxUsagePct(b)) || a.slot - b.slot);
  groups.atLimit.sort((a, b) => missingLast(soonestFutureReset(a, now)) - missingLast(soonestFutureReset(b, now)) || a.slot - b.slot);
  groups.other.sort((a, b) => a.slot - b.slot);

  // Same columns as the sidebar: slot, usage and reset first (padded), the name last.
  const columns = rowColumns(snapshot.accounts);
  const accountItem = (account: Account): QuickSwitchItemModel => {
    const active = snapshot.active.slot === account.slot;
    const detail = detailLine(account, active, snapshot, options);
    const level = hasUnavailableUsage(account) ? 'unknown' : accountLevel(account, options.thresholds);
    return {
      label: [padDigits(String(account.slot), columns.slotDigits), ...usageColumns(account, options, columns), sanitizeLabel(accountName(account, t))].join(' · '),
      ...(detail.length > 0 ? { detail } : {}),
      iconId: accountIcon(account, active, options),
      ...(level === 'warning' || level === 'critical' ? { tone: level } : {}),
      action: { kind: 'account', slot: account.slot, active },
    };
  };
  const section = (title: string, accounts: Account[]): QuickSwitchItemModel[] =>
    accounts.length === 0 ? [] : [{ label: title, separator: true }, ...accounts.map(accountItem)];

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
    ...section(t('Disabled or unknown'), groups.other),
  ];
}
