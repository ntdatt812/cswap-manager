import type { Tone } from '../../shared/dashboardProtocol';
import type { Account } from '../model/types';
import { isTokenAccount, tokenRefused } from '../model/accountPolicy';
import type { Translate } from './accountTree';
import { quotaUsedUp } from './format';

export function hasUnavailableUsage(account: Account): account is Account & { readonly usageStatus: string } {
  return account.usageStatus !== undefined && account.usageStatus.toLowerCase() !== 'ok';
}

/** Meanings taken from the CLI's own documentation of `usageStatus`; unknown values pass through. */
export function usageStatusText(status: string, t: Translate): string {
  switch (status) {
    case 'ok':
      return t('OK');
    case 'token_expired':
      return t('token expired (refresh pending)');
    case 'api_key':
      return t('API key (no subscription quota)');
    case 'keychain_unavailable':
      return t('keychain unavailable');
    case 'relogin_required':
      return t('re-login required');
    case 'foreign_credential':
      return t('live login belongs to another account');
    case 'no_credentials':
      return t('no stored credentials');
    case 'unavailable':
      return t('usage unavailable');
    default:
      return status;
  }
}

export function usageStatusTone(status: string): Tone {
  switch (status) {
    case 'ok':
      return 'ok';
    case 'api_key':
      return 'neutral';
    case 'relogin_required':
    case 'no_credentials':
    case 'foreign_credential':
      return 'error';
    default:
      return 'warning';
  }
}

/** Why cswap's last usage reading failed (`usageError`); an unknown kind is shown as it is. */
export function usageErrorText(kind: string, t: Translate): string {
  switch (kind) {
    case 'http-429':
      return t('too many usage requests; cswap waits before asking again');
    case 'http-401':
      return t('the login was refused');
    case 'timeout':
    case 'network':
      return t('no connection to the usage service');
    case 'tls-cert':
      return t('the TLS certificate was refused');
    case 'setup-token':
      return t('usage of token accounts is turned off');
    case 'refresh-failed':
      return t('the login could not be renewed');
    case 'login-unverified':
      return t('the login could not be checked');
    case 'bad-response':
      return t('the answer could not be read');
    default: {
      const status = /^http-(\d{3})$/.exec(kind)?.[1];
      return status === undefined ? kind : t('the server answered with error {0}', status);
    }
  }
}

export interface UsageProblem {
  readonly text: string;
  readonly tone: Tone;
  /** Why the usage could not be read, when cswap says so and the text does not. */
  readonly reason?: string;
}

/**
 * What stands in the way of using an account, or of knowing its usage; undefined when cswap read its
 * usage and nothing refuses it. A quota that is used up and a dead token come before cswap's status,
 * which for both can be no more than `unavailable`.
 */
export function usageProblem(account: Account, now: number, t: Translate): UsageProblem | undefined {
  if (tokenRefused(account)) {
    return { text: t('token expired or revoked'), tone: 'error' };
  }
  if (quotaUsedUp(account, now) !== undefined) {
    return { text: t('quota used up'), tone: 'error' };
  }
  if (!hasUnavailableUsage(account)) {
    return undefined;
  }
  // Nothing renews a token. A session that runs on the account can hold an older one than cswap does.
  const sessionToken = account.usageStatus === 'token_expired' && isTokenAccount(account);
  return {
    text: sessionToken ? t('the token of a running session has expired') : usageStatusText(account.usageStatus, t),
    tone: usageStatusTone(account.usageStatus),
    ...(account.usageError === undefined ? {} : { reason: usageErrorText(account.usageError, t) }),
  };
}

/** The problem with its reason, where there is room for both. */
export function usageProblemInFull({ text, reason }: UsageProblem): string {
  return reason === undefined ? text : `${text} (${reason})`;
}
