import type { Account, AccountsSnapshot } from './types';
import { epochOf } from './time';

/**
 * Client-side mirror of cswap's own write validator (`models.normalize_account_threshold`): 40–99.9
 * since cswap 1.3 (1.1 and 1.2 refused below 50). The CLI stays the authority; this gives instant
 * feedback and guarantees no value can be read as a command-line flag.
 */
export const THRESHOLD_MIN = 40;
export const THRESHOLD_MAX = 99.9;

export type Validated<T, P> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly problem: P };

export function parseThreshold(input: string): Validated<number, 'not-a-number' | 'out-of-range'> {
  const text = input.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) {
    return { ok: false, problem: 'not-a-number' };
  }
  const value = Number(text);
  if (!Number.isFinite(value)) {
    return { ok: false, problem: 'not-a-number' };
  }
  return value >= THRESHOLD_MIN && value <= THRESHOLD_MAX ? { ok: true, value } : { ok: false, problem: 'out-of-range' };
}

export function isValidSlot(slot: number): boolean {
  return Number.isSafeInteger(slot) && slot >= 1;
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

/** The accounts other than the active one that a switch must not land on ({@link needsSignIn}). */
export function accountsNeedingSignIn(snapshot: AccountsSnapshot, now: number): Account[] {
  return snapshot.accounts.filter((account) => account.slot !== snapshot.active.slot && needsSignIn(account, now));
}

/** The address cswap gives an account added from a token that names no account of its own. */
export const TOKEN_PLACEHOLDER_DOMAIN = '@token.local';

export function isTokenPlaceholder(email: string): boolean {
  return email.toLowerCase().endsWith(TOKEN_PLACEHOLDER_DOMAIN);
}

/**
 * Whether `cswap login <slot>` can sign the account in again: it refuses an API key (nothing to sign
 * in to) and an account added from a token, which records no account to sign in as.
 */
export function canSignInAgain(account: Account): boolean {
  return account.email !== undefined && !isTokenPlaceholder(account.email) && account.usageStatus !== 'api_key';
}

/** Account identity used to follow an account across slot changes: email plus organization. */
export interface AccountIdentity {
  readonly email?: string;
  readonly organizationUuid?: string;
}

export function identityOf(account: Account): AccountIdentity {
  return {
    ...(account.email === undefined ? {} : { email: account.email.toLowerCase() }),
    ...(account.organizationUuid === undefined ? {} : { organizationUuid: account.organizationUuid }),
  };
}

export function hasIdentity(account: Account, identity: AccountIdentity): boolean {
  if (identity.email === undefined) {
    return false;
  }
  return account.email?.toLowerCase() === identity.email && account.organizationUuid === identity.organizationUuid;
}
