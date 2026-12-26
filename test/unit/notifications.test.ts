import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { displayNameKey } from '../../src/core/model/displayNames';
import { parseListOutput } from '../../src/core/model/parsers';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account, AccountsSnapshot } from '../../src/core/model/types';
import {
  DEFAULT_USAGE_ALERT_PCT,
  MAX_NOTICE_ID_LENGTH,
  MAX_NOTICE_RECORDS,
  SIGN_IN_REMINDER_EVERY_MS,
  UNMANAGED_LOGIN_NOTICE_ID,
  accountKey,
  keptMutes,
  loginReminders,
  noticeShown,
  normalizeUsageAlertPct,
  readNoticeRecords,
  readSignInReminder,
  rememberNotice,
  rememberSignInReminder,
  renewedLoginNotice,
  signInReminderDue,
  unmanagedLoginNotice,
  usageAlert,
  weeklyResetNotice,
  type NoticeRecord,
} from '../../src/core/presentation/notifications';
import { ShownNotices } from '../../src/vscode/shownNotices';

const NOW = Date.parse('2026-11-25T12:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

type Window = { pct?: number; resetsAt?: string };
type Row = { number: number; email?: string; disabled?: boolean; usageStatus?: string; usage?: Record<string, Window> | null; loginExpiresAt?: string };

function snapshot(rows: Row[], active = 1): AccountsSnapshot {
  const list = parseListOutput(
    JSON.stringify({ schemaVersion: 1, activeAccountNumber: active, accounts: rows.map((row) => ({ usageStatus: 'ok', usage: null, ...row, active: row.number === active })) }),
  );
  assert.ok(list.ok);
  return buildSnapshot(list.value, undefined, 1);
}

describe('usage alert', () => {
  const usage = (fiveHour: number, sevenDay: number, reset = at(2 * HOUR)) => ({ fiveHour: { pct: fiveHour, resetsAt: reset }, sevenDay: { pct: sevenDay, resetsAt: at(4 * DAY) } });

  it("reports the active account's limiting window once it reaches the level", () => {
    const current = snapshot([
      { number: 1, email: 'a@example.com', usage: usage(92, 40) },
      { number: 2, email: 'b@example.com', usage: usage(99, 99) },
    ]);
    const alert = usageAlert(current, 90, NOW);
    assert.ok(alert);
    assert.equal(alert.account.slot, 1, 'the active account, not the fullest one');
    assert.equal(alert.window?.key, 'fiveHour');
    assert.equal(alert.pct, 92);
    assert.deepEqual(alert.notice, { id: `usage|${displayNameKey(alert.account)}|fiveHour`, at: NOW + 2 * HOUR, until: NOW + 2 * HOUR });
    assert.ok(!alert.notice.id.includes('example.com'), 'no email in what is stored');
    assert.equal(usageAlert(current, 92, NOW)?.pct, 92, 'at the level counts');
  });

  it('stays quiet below the level, when off, without usage, and for a reading whose reset has passed', () => {
    const below = snapshot([{ number: 1, email: 'a@example.com', usage: usage(89.9, 40) }]);
    assert.equal(usageAlert(below, 90, NOW), undefined);
    const full = snapshot([{ number: 1, email: 'a@example.com', usage: usage(97, 40) }]);
    assert.equal(usageAlert(full, 0, NOW), undefined, '0 turns it off');
    const unavailable = snapshot([{ number: 1, email: 'a@example.com', usageStatus: 'unavailable', usage: usage(97, 40) }]);
    assert.equal(usageAlert(unavailable, 90, NOW), undefined);
    assert.equal(usageAlert(snapshot([{ number: 1, email: 'a@example.com' }]), 90, NOW), undefined, 'no usage reported');
    const old = snapshot([{ number: 1, email: 'a@example.com', usage: { fiveHour: { pct: 97, resetsAt: at(-MINUTE) } } }]);
    assert.equal(usageAlert(old, 90, NOW), undefined);
    assert.equal(usageAlert(snapshot([{ number: 2, email: 'b@example.com', usage: usage(99, 99) }]), 90, NOW), undefined, 'no active account');
  });

  it('is shown once per account, window and reset period, even when the reset time wobbles', () => {
    const first = usageAlert(snapshot([{ number: 1, email: 'a@example.com', usage: usage(91, 40) }]), 90, NOW);
    assert.ok(first);
    const records = rememberNotice([], first.notice, NOW);
    const later = usageAlert(snapshot([{ number: 1, email: 'a@example.com', usage: usage(96, 40, at(2 * HOUR + MINUTE)) }]), 90, NOW + 10 * MINUTE);
    assert.ok(later);
    assert.equal(noticeShown(records, later.notice, NOW), true, 'same period, reset time moved by a minute');
    const nextPeriod = usageAlert(snapshot([{ number: 1, email: 'a@example.com', usage: usage(91, 40, at(7 * HOUR)) }]), 90, NOW + 3 * HOUR);
    assert.ok(nextPeriod);
    assert.equal(noticeShown(records, nextPeriod.notice, NOW), false, 'a new period alerts again');
    const weekly = usageAlert(snapshot([{ number: 1, email: 'a@example.com', usage: usage(50, 93) }]), 90, NOW);
    assert.ok(weekly);
    assert.equal(noticeShown(records, weekly.notice, NOW), false, 'another window');
    const moved = usageAlert(snapshot([{ number: 1, email: 'c@example.com', usage: usage(91, 40) }]), 90, NOW);
    assert.ok(moved);
    assert.equal(noticeShown(records, moved.notice, NOW), false, 'another account in the slot');
  });

  it('names an account without an email by its slot', () => {
    const alert = usageAlert(snapshot([{ number: 3, usage: usage(95, 10) }], 3), 90, NOW);
    assert.equal(alert?.notice.id, 'usage|slot3|fiveHour');
  });

  it('keeps the id short enough to be read back when cswap reports a very long window key', () => {
    const longKey = (char: string) => char.repeat(300);
    const alertFor = (key: string) => usageAlert(snapshot([{ number: 1, email: 'a@example.com', usage: { [key]: { pct: 95, resetsAt: at(2 * HOUR) } } }]), 90, NOW);
    const alert = alertFor(longKey('w'));
    assert.ok(alert);
    assert.equal(alert.window?.key, longKey('w'), 'the window itself is untouched');
    assert.ok(alert.notice.id.length <= MAX_NOTICE_ID_LENGTH, `${alert.notice.id.length} characters`);
    assert.match(alert.notice.id, /^usage\|[0-9a-f]{16}\|#[0-9a-f]{16}$/);
    const readBack = readNoticeRecords(JSON.parse(JSON.stringify(rememberNotice([], alert.notice, NOW))));
    assert.deepEqual(readBack, [alert.notice], 'not dropped on read-back');
    assert.equal(noticeShown(readBack, alertFor(longKey('w'))?.notice ?? alert.notice, NOW), true, 'so it is not repeated');
    assert.notEqual(alertFor(longKey('v'))?.notice.id, alert.notice.id, 'another long key is another notice');
    assert.equal(alertFor('x'.repeat(64))?.notice.id.endsWith(`|${'x'.repeat(64)}`), true, 'a key up to 64 characters is kept as it is');
  });

  it('reads the level from settings, clamped to 0–100', () => {
    assert.equal(normalizeUsageAlertPct(undefined), DEFAULT_USAGE_ALERT_PCT);
    assert.equal(normalizeUsageAlertPct('90'), DEFAULT_USAGE_ALERT_PCT);
    assert.equal(normalizeUsageAlertPct(Number.NaN), DEFAULT_USAGE_ALERT_PCT);
    assert.equal(normalizeUsageAlertPct(85), 85);
    assert.equal(normalizeUsageAlertPct(0), 0);
    assert.equal(normalizeUsageAlertPct(150), 100);
    assert.equal(normalizeUsageAlertPct(-5), 0);
  });
});

describe('login expiry reminder', () => {
  const expiringSoon: Row = { number: 1, email: 'a@example.com', loginExpiresAt: at(2 * DAY) };
  const rows: Row[] = [
    expiringSoon,
    { number: 2, email: 'b@example.com', loginExpiresAt: at(-DAY) },
    { number: 3, email: 'c@example.com', loginExpiresAt: at(5 * DAY) },
    { number: 4, email: 'd@example.com' },
    { number: 5, email: 'e@example.com', loginExpiresAt: at(3 * DAY) },
  ];

  it('reminds of logins expiring within three days, in slot order; expired ones have the daily reminder', () => {
    const reminders = loginReminders(snapshot(rows), NOW);
    assert.deepEqual(
      reminders.map((reminder) => reminder.account.slot),
      [1, 5],
    );
    const [soon] = reminders;
    assert.ok(soon);
    assert.equal(soon.expiresAt, NOW + 2 * DAY);
    assert.deepEqual(soon.notice, { id: `login|${displayNameKey(soon.account)}|soon`, at: NOW + 2 * DAY, until: NOW + 2 * DAY });
  });

  it('is shown once per login; a renewed login is a new one', () => {
    const [soon] = loginReminders(snapshot([expiringSoon]), NOW);
    assert.ok(soon);
    const records = rememberNotice([], soon.notice, NOW);
    const [again] = loginReminders(snapshot([expiringSoon]), NOW + HOUR);
    assert.ok(again);
    assert.equal(noticeShown(records, again.notice, NOW), true, 'same login, next refresh');
    assert.deepEqual(loginReminders(snapshot([expiringSoon]), NOW + 3 * DAY), [], 'expired: no longer about to expire');
    assert.deepEqual(loginReminders(snapshot([{ ...expiringSoon, usageStatus: 'relogin_required' }]), NOW), [], 'has the daily reminder already');
    assert.deepEqual(loginReminders(snapshot([{ ...expiringSoon, disabled: true }], 2), NOW), [], 'held out of rotation');

    const [renewedSoon] = loginReminders(snapshot([{ number: 1, email: 'a@example.com', loginExpiresAt: at(30 * DAY) }]), NOW + 28 * DAY);
    assert.ok(renewedSoon);
    assert.equal(noticeShown(records, renewedSoon.notice, NOW), false, 'the new login expiry is a new reminder');
  });
});

describe('daily sign-in reminder', () => {
  const accounts = snapshot([
    { number: 1, email: 'a@example.com', loginExpiresAt: at(-DAY) },
    { number: 2, email: 'b@example.com', usageStatus: 'relogin_required' },
    { number: 3, email: 'c@example.com', loginExpiresAt: at(20 * DAY) },
  ]).accounts;
  const [a, b, c] = accounts as [Account, Account, Account];

  it('comes at once for a new account, then daily while the account needs it', () => {
    assert.equal(signInReminderDue([], undefined, NOW), false, 'nothing to remind of');
    assert.equal(signInReminderDue([a], undefined, NOW), true);
    const shown = rememberSignInReminder([a], undefined, NOW);
    assert.ok(!JSON.stringify(shown).includes('example.com'), 'no email in what is stored');
    assert.equal(signInReminderDue([a], shown, NOW + 5 * HOUR), false);
    assert.equal(signInReminderDue([a, b], shown, NOW + 5 * HOUR), true, 'a further account does not wait a day');
    assert.equal(signInReminderDue([a], shown, NOW + SIGN_IN_REMINDER_EVERY_MS), true, 'the next day');
    assert.equal(signInReminderDue([a], shown, NOW - 2 * DAY), true, 'a record from a clock that was ahead does not silence it');
  });

  it('does not come back each time an account comes and goes within the day', () => {
    const first = rememberSignInReminder([a, b], undefined, NOW);
    const second = rememberSignInReminder([a, c], first, NOW + HOUR);
    assert.equal(signInReminderDue([a, b, c], second, NOW + 2 * HOUR), false);
    assert.deepEqual(rememberSignInReminder([a], second, NOW + 2 * DAY).keys, [accountKey(a)], 'a new day starts afresh');
  });

  it('keeps an account left out until it is signed in again', () => {
    const muted = [accountKey(a), accountKey(b), 'gone'];
    const all = { accounts, active: {}, capturedAt: NOW } as unknown as AccountsSnapshot;
    assert.deepEqual(keptMutes(muted, all, NOW), muted, 'an account missing from the list keeps its choice');
    const withA = (change: Partial<Account>) => keptMutes(muted, { ...all, accounts: [{ ...a, ...change }, b, c] }, NOW);
    const signedIn = { usageStatus: 'ok', loginExpiresAt: at(30 * DAY) };
    assert.deepEqual(withA(signedIn), [accountKey(b), 'gone'], 'a works again');
    assert.deepEqual(withA({ disabled: true }), muted, 'held out of rotation, but not signed in again');
    assert.deepEqual(withA({ ...signedIn, usageStatus: 'keychain_unavailable' }), muted, 'could not be read this time');
  });

  it('reads back only well-formed records', () => {
    assert.equal(readSignInReminder(undefined), undefined);
    assert.equal(readSignInReminder({ at: 'now', keys: [] }), undefined);
    assert.deepEqual(readSignInReminder({ at: NOW, keys: ['k', 3, '', 'k', 'x'.repeat(500)] }), { at: NOW, keys: ['k'] });
    assert.deepEqual(readSignInReminder({ at: NOW }), { at: NOW, keys: [] });
  });
});

describe('remembered notices', () => {
  it('forgets lapsed notices and keeps the newest ones', () => {
    const lapsed: NoticeRecord = { id: 'usage|k|fiveHour', at: NOW - MINUTE, until: NOW - MINUTE };
    const kept: NoticeRecord = { id: 'login|k|expired', at: NOW - DAY };
    const pending: NoticeRecord = { id: 'usage|k|sevenDay', at: NOW + DAY, until: NOW + DAY };
    const added: NoticeRecord = { id: 'login|j|soon', at: NOW + DAY, until: NOW + DAY };
    assert.deepEqual(rememberNotice([lapsed, kept, pending], added, NOW), [kept, pending, added]);

    const many = Array.from({ length: MAX_NOTICE_RECORDS + 5 }, (_, index): NoticeRecord => ({ id: `login|${index}|expired`, at: NOW }));
    const bounded = rememberNotice(many, added, NOW);
    assert.equal(bounded.length, MAX_NOTICE_RECORDS);
    assert.deepEqual(bounded.at(-1), added);
    assert.equal(bounded[0]?.id, 'login|6|expired', 'the oldest go first');
  });

  it('shows a lapsed notice again', () => {
    const offer = unmanagedLoginNotice(NOW);
    const records = rememberNotice([], offer, NOW);
    assert.equal(noticeShown(records, unmanagedLoginNotice(NOW + HOUR), NOW + HOUR), true, 'same day');
    assert.equal(noticeShown(records, unmanagedLoginNotice(NOW + DAY), NOW + DAY), false, 'a day later');
  });

  it('are shared between windows through the stored state', () => {
    const values = new Map<string, unknown>();
    const state = {
      keys: () => [...values.keys()],
      get: (key: string) => values.get(key),
      update: (key: string, value: unknown) => Promise.resolve(void values.set(key, value)),
    } as unknown as ConstructorParameters<typeof ShownNotices>[0];
    const [first, second] = [new ShownNotices(state), new ShownNotices(state)];
    const [account] = snapshot([{ number: 1, email: 'a@example.com' }]).accounts;
    assert.ok(account);

    const reset = weeklyResetNotice(account, NOW + 7 * DAY);
    assert.equal(first.once(reset, NOW), true);
    assert.equal(second.once(weeklyResetNotice(account, NOW + 7 * DAY + MINUTE), NOW), false, 'said by the other window');
    assert.equal(second.once(weeklyResetNotice(account, NOW + 14 * DAY), NOW), true, 'the next week');

    const renewed = renewedLoginNotice(account, NOW + 30 * DAY);
    assert.equal(first.once(renewed, NOW), true);
    assert.equal(second.once(renewed, NOW), false);

    assert.equal(second.once(unmanagedLoginNotice(NOW), NOW), true);
    assert.equal(first.once(unmanagedLoginNotice(NOW), NOW), false);
    first.forget(UNMANAGED_LOGIN_NOTICE_ID);
    assert.equal(second.once(unmanagedLoginNotice(NOW), NOW), true, 'another unmanaged login');
    assert.equal(first.once(reset, NOW), false, 'the others are kept');
    assert.ok(!JSON.stringify([...values.values()]).includes('example.com'), 'no email in what is stored');
  });

  it('reads back only well-formed records', () => {
    assert.deepEqual(readNoticeRecords(undefined), []);
    assert.deepEqual(readNoticeRecords({ id: 'x' }), []);
    const good: NoticeRecord = { id: 'usage|k|fiveHour', at: NOW, until: NOW };
    assert.deepEqual(readNoticeRecords([good, null, 'text', { id: 3 }, { id: 'a', at: 'soon' }, { id: 'b', until: Number.NaN }, { id: 'login|k|expired' }]), [good, { id: 'login|k|expired' }]);
  });
});
