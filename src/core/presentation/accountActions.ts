import { ACCOUNT_ACTION_IDS, type AccountAction, type AccountActionId, type ManageRow } from '../../shared/dashboardProtocol';
import type { Account } from '../model/types';
import type { Translate } from './accountTree';
import { epochOf, formatPercent } from './format';

/** Actions that make sense for the account's current state (e.g. "Clear switch threshold" only when set). */
export function availableActions(account: Account): AccountActionId[] {
  const actions: AccountActionId[] = ['setDisplayName', account.disabled === true ? 'enable' : 'disable', 'setThreshold'];
  if (account.threshold !== undefined) {
    actions.push('clearThreshold');
  }
  actions.push('setPriority');
  if ((account.priority ?? 0) > 0) {
    actions.push('clearPriority');
  }
  actions.push('move', 'remove');
  return actions;
}

export function actionLabel(action: AccountActionId, t: Translate): string {
  switch (action) {
    case 'setDisplayName':
      return t('Set display name…');
    case 'disable':
      return t('Disable in rotation…');
    case 'enable':
      return t('Enable in rotation');
    case 'setThreshold':
      return t('Set switch threshold…');
    case 'clearThreshold':
      return t('Clear switch threshold');
    case 'setPriority':
      return t('Set priority…');
    case 'clearPriority':
      return t('Reset priority to 0');
    case 'move':
      return t('Move to slot…');
    case 'remove':
      return t('Remove from cswap…');
  }
}

/**
 * The account's editable properties as a list: current value plus short actions, the same set as
 * `availableActions` (the manage flow checks against it).
 */
export function manageRows(account: Account, t: Translate): ManageRow[] {
  const action = (id: AccountActionId, label: string): AccountAction => ({ id, label });
  return [
    {
      label: t('Display name'),
      value: account.displayName ?? t('not set'),
      actions: [action('setDisplayName', account.displayName === undefined ? t('Set…') : t('Change…'))],
    },
    {
      label: t('Auto-rotation'),
      value: account.disabled === true ? t('held out') : t('included'),
      actions: [account.disabled === true ? action('enable', t('Include')) : action('disable', t('Hold out…'))],
    },
    {
      label: t('Switch threshold'),
      value: account.threshold === undefined ? t('global setting') : formatPercent(account.threshold),
      actions: [
        action('setThreshold', account.threshold === undefined ? t('Set…') : t('Change…')),
        ...(account.threshold === undefined ? [] : [action('clearThreshold', t('Use global'))]),
      ],
    },
    {
      label: t('Priority'),
      value: account.priority === undefined ? t('unknown') : account.priority === 0 ? t('0 (default)') : String(account.priority),
      actions: (account.priority ?? 0) > 0 ? [action('setPriority', t('Change…')), action('clearPriority', t('Reset'))] : [action('setPriority', t('Set…'))],
    },
    { label: t('Slot'), value: String(account.slot), actions: [action('move', t('Move…'))] },
  ];
}

/** Actions shown in the dashboard: the webview allow-list, which leaves removal to native UI. */
export function accountActions(account: Account, t: Translate): AccountAction[] {
  return availableActions(account)
    .filter((id) => (ACCOUNT_ACTION_IDS as readonly string[]).includes(id))
    .map((id) => ({ id, label: actionLabel(id, t) }));
}

/**
 * Tree item context value with state flags, matched by `when` clauses in package.json, e.g.
 * `cswap.account:inactive:enabled:nothreshold`.
 */
export function accountContextValue(account: Account, active: boolean): string {
  return [
    'cswap.account',
    active ? 'active' : 'inactive',
    account.disabled === true ? 'disabled' : 'enabled',
    account.threshold !== undefined ? 'threshold' : 'nothreshold',
    canSignInAgain(account) ? 'login' : 'nologin',
  ].join(':');
}

/**
 * Whether switching to the account would hand Claude Code a login that cannot work: the stored login
 * has expired, or cswap marks it as needing a new sign-in or holds no login for it. cswap switches
 * anyway, and the running Claude Code sessions take the new login at once, so they would fail and
 * stop; such an account is offered for signing in again instead.
 */
export function needsSignIn(account: Account, now: number): boolean {
  if (account.usageStatus === 'relogin_required' || account.usageStatus === 'no_credentials') {
    return true;
  }
  const expiresAt = epochOf(account.loginExpiresAt);
  return expiresAt !== undefined && expiresAt <= now;
}

/** The address cswap gives an account added from a token that names no account of its own. */
export const TOKEN_PLACEHOLDER_DOMAIN = '@token.local';

/**
 * Whether `cswap login <slot>` can sign the account in again: it refuses an API key (nothing to sign
 * in to) and an account added from a token, which records no account to sign in as.
 */
export function canSignInAgain(account: Account): boolean {
  const email = account.email?.toLowerCase();
  return email !== undefined && !email.endsWith(TOKEN_PLACEHOLDER_DOMAIN) && account.usageStatus !== 'api_key';
}
