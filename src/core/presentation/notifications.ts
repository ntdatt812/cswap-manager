import { createHash } from 'node:crypto';
import { displayNameKey } from '../model/displayNames';
import { activeAccount } from '../model/reconcile';
import type { Account, AccountsSnapshot, UsageWindow } from '../model/types';
import { epochOf } from '../model/time';
import { needsSignIn } from '../model/accountPolicy';
import { isRecord } from '../model/json';
import { loginDue } from './accountTree';
import { hasUnavailableUsage } from './usageStatus';
import { inUse } from './readiness';
import { fullestWindow, clamp, quotaUsedUp } from './format';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** `cswapManager.notifyAtUsage` when it is not set: alert at 90% (0 turns the alert off). */
export const DEFAULT_USAGE_ALERT_PCT = 90;

/** The login-expiry reminder comes this long before a stored login expires. */
export const LOGIN_REMINDER_WITHIN_MS = 3 * DAY_MS;

/** At most this many shown notices are remembered; the oldest are forgotten first. */
export const MAX_NOTICE_RECORDS = 50;

/** Longest notice id read back from storage; a longer record is dropped as malformed. */
export const MAX_NOTICE_ID_LENGTH = 200;

/** A usage window key longer than this is named by a hash in a notice id, which keeps ids readable back. */
const MAX_ID_PART_LENGTH = 64;

/**
 * Reset and expiry times this close together are the same time: cswap's readings of a window's
 * reset time move slightly from one fetch to the next, while a new period moves it by hours.
 */
const SAME_TIME_MS = HOUR_MS;

/** A usage alert without a reset time is forgotten after this long. */
const UNTIMED_NOTICE_MS = 7 * DAY_MS;

/**
 * A notice already shown, remembered so a refresh or a window reload does not repeat it. Holds no
 * email: accounts are named by `displayNameKey` (a short hash), or by slot when they have no email.
 */
export interface NoticeRecord {
  /** Kind, account key and usage window or login phase, e.g. `usage|<key>|fiveHour`. */
  readonly id: string;
  /** The reset or login-expiry time the notice was about (epoch ms), when cswap gave one. */
  readonly at?: number;
  /** Forgotten after this time (epoch ms); without it, kept until newer notices push it out. */
  readonly until?: number;
}

/** Clamps a usage alert level to 0–100; anything that is not a number is the default. */
export function normalizeUsageAlertPct(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value, 0, 100) : DEFAULT_USAGE_ALERT_PCT;
}

/** Names an account without its email: {@link displayNameKey}, or the slot when it has no email. */
export function accountKey(account: Account): string {
  return displayNameKey(account) ?? `slot${account.slot}`;
}

/** cswap's own window key, or `#` and a short hash of it when it is long. */
function idPart(value: string): string {
  return value.length <= MAX_ID_PART_LENGTH ? value : `#${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

function sameTime(a: number | undefined, b: number | undefined): boolean {
  return a === undefined || b === undefined ? a === b : Math.abs(a - b) < SAME_TIME_MS;
}

const inForce = (record: NoticeRecord, now: number): boolean => record.until === undefined || record.until > now;

/** Whether this notice (same account, window or phase, and time) was shown already and has not lapsed. */
export function noticeShown(records: readonly NoticeRecord[], notice: NoticeRecord, now: number): boolean {
  return records.some((record) => record.id === notice.id && sameTime(record.at, notice.at) && inForce(record, now));
}

/** The records to keep once `notice` is shown: lapsed ones dropped, newest last, at most {@link MAX_NOTICE_RECORDS}. */
export function rememberNotice(records: readonly NoticeRecord[], notice: NoticeRecord, now: number): NoticeRecord[] {
  return [...records.filter((record) => inForce(record, now)), notice].slice(-MAX_NOTICE_RECORDS);
}

/** Once per account and weekly period: `resetAt` is when the period that just began ends. */
export function weeklyResetNotice(account: Account, resetAt: number): NoticeRecord {
  return { id: `weekly|${accountKey(account)}`, at: resetAt, until: resetAt };
}

/** Once per account and renewed login, which `expiresAt` tells apart. */
export function renewedLoginNotice(account: Account, expiresAt: number): NoticeRecord {
  return { id: `renewed|${accountKey(account)}`, at: expiresAt, until: expiresAt };
}

/** The offer to add a login cswap does not manage; made again after a day if that is still so. */
export const UNMANAGED_LOGIN_NOTICE_ID = 'unmanaged';

export function unmanagedLoginNotice(now: number): NoticeRecord {
  return { id: UNMANAGED_LOGIN_NOTICE_ID, until: now + DAY_MS };
}

function isNoticeRecord(value: unknown): value is NoticeRecord {
  const optionalTime = (time: unknown) => time === undefined || (typeof time === 'number' && Number.isFinite(time));
  return isRecord(value) && typeof value.id === 'string' && value.id.length <= MAX_NOTICE_ID_LENGTH && optionalTime(value.at) && optionalTime(value.until);
}

/** Records read back from storage; anything malformed is dropped. */
export function readNoticeRecords(value: unknown): NoticeRecord[] {
  return Array.isArray(value) ? value.filter(isNoticeRecord).slice(-MAX_NOTICE_RECORDS) : [];
}

export interface UsageAlert {
  readonly account: Account;
  /** The window that limits the account (the fullest one, as on the status bar); absent when its quota is used up without a full window saying so. */
  readonly window?: UsageWindow;
  readonly pct: number;
  /** When a used-up quota comes back, when cswap says so. */
  readonly until?: number;
  /** Once per account, window and reset period. */
  readonly notice: NoticeRecord;
}

/**
 * The active account's limiting window when its usage is at or above `alertPct` (0 = off), or that its
 * quota is used up whatever its figures say ({@link quotaUsedUp}). Nothing when the usage is not
 * available, or when the window's reset time has passed (an old reading).
 */
export function usageAlert(snapshot: AccountsSnapshot, alertPct: number, now: number): UsageAlert | undefined {
  const account = activeAccount(snapshot);
  if (!(alertPct > 0) || account === undefined) {
    return undefined;
  }
  const usedUp = quotaUsedUp(account, now);
  // The last reading's window too: a full one was alerted about by its name, and must not be again.
  const window = fullestWindow(usedUp === undefined ? account : { ...account, usage: account.usage ?? account.lastGoodUsage });
  const full = usedUp !== undefined && (window?.pct ?? 0) >= 100 && (epochOf(window?.resetsAt) ?? Infinity) > now;
  if (usedUp !== undefined && !full) {
    const { until } = usedUp;
    const id = `usage|${accountKey(account)}|used-up`;
    return { account, pct: 100, ...(until === undefined ? { notice: { id, until: now + UNTIMED_NOTICE_MS } } : { until, notice: { id, at: until, until } }) };
  }
  if (hasUnavailableUsage(account) && !full) {
    return undefined;
  }
  const pct = window?.pct;
  const resetAt = epochOf(window?.resetsAt);
  if (window === undefined || pct === undefined || pct < alertPct || (resetAt !== undefined && resetAt <= now)) {
    return undefined;
  }
  const id = `usage|${accountKey(account)}|${idPart(window.key)}`;
  return {
    account,
    window,
    pct,
    notice: resetAt === undefined ? { id, until: now + UNTIMED_NOTICE_MS } : { id, at: resetAt, until: resetAt },
  };
}

export interface LoginReminder {
  readonly account: Account;
  readonly expiresAt: number;
  /** Once per account and login expiry time: a renewed login has a new expiry time. */
  readonly notice: NoticeRecord;
}

/**
 * Every account in use whose stored login expires within three days, in slot order. One that already
 * needs signing in again is not reminded about here but daily, until that is done ({@link signInReminderDue}).
 */
export function loginReminders(snapshot: AccountsSnapshot, now: number): LoginReminder[] {
  return snapshot.accounts.flatMap((account) => {
    const due = loginDue(account, now);
    if (due === undefined || due.expiresAt - now > LOGIN_REMINDER_WITHIN_MS || needsSignIn(account, now) || !inUse(account, snapshot)) {
      return [];
    }
    const notice: NoticeRecord = { id: `login|${accountKey(account)}|soon`, at: due.expiresAt, until: due.expiresAt };
    return [{ account, expiresAt: due.expiresAt, notice }];
  });
}

/** The daily sign-in reminder comes back after this long: under a day, so it does not drift later each day. */
export const SIGN_IN_REMINDER_EVERY_MS = 20 * HOUR_MS;

/** The last sign-in reminder shown: when, and for which accounts ({@link accountKey}, so no emails). */
export interface SignInReminderRecord {
  readonly at: number;
  readonly keys: readonly string[];
}

const isKey = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_PART_LENGTH;

/** Account keys read back from storage; anything malformed is dropped. */
export function readAccountKeys(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter(isKey))].slice(-MAX_NOTICE_RECORDS) : [];
}

export function readSignInReminder(value: unknown): SignInReminderRecord | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { at, keys } = value;
  return typeof at === 'number' && Number.isFinite(at) ? { at, keys: readAccountKeys(keys) } : undefined;
}

/** Whether the last reminder is old enough for another one (or from a clock that was ahead). */
function reminderLapsed(last: SignInReminderRecord | undefined, now: number): boolean {
  return last === undefined || Math.abs(now - last.at) >= SIGN_IN_REMINDER_EVERY_MS;
}

/** Whether to remind of these accounts now: once a day, and at once for an account not reminded of yet. */
export function signInReminderDue(accounts: readonly Account[], last: SignInReminderRecord | undefined, now: number): boolean {
  return accounts.length > 0 && (reminderLapsed(last, now) || accounts.some((account) => last?.keys.includes(accountKey(account)) !== true));
}

/**
 * The record once a reminder is shown. Within the day it keeps the accounts named before, so one
 * whose state comes and goes is not announced again each time.
 */
export function rememberSignInReminder(accounts: readonly Account[], last: SignInReminderRecord | undefined, now: number): SignInReminderRecord {
  const before = last === undefined || reminderLapsed(last, now) ? [] : last.keys;
  return { at: now, keys: [...new Set([...before, ...accounts.map(accountKey)])] };
}

/**
 * The accounts still left out of the reminders: one that works again is reminded about the next time
 * its login expires. Working means that cswap read it with a login that is good; an account held out
 * of rotation, one that could not be read this time and one missing from the list keep their choice.
 */
export function keptMutes(muted: readonly string[], snapshot: AccountsSnapshot, now: number): string[] {
  const working = new Set(snapshot.accounts.filter((account) => !hasUnavailableUsage(account) && !needsSignIn(account, now)).map(accountKey));
  return muted.filter((key) => !working.has(key));
}
