import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseListOutput } from '../../src/core/model/parsers';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account, AccountsSnapshot } from '../../src/core/model/types';
import { accountLevel, rowColumns, usageColumnsText, type Translate } from '../../src/core/presentation/accountTree';
import { DEFAULT_THRESHOLDS, fullestWindow, maxUsagePct, sortAccounts } from '../../src/core/presentation/format';
import { accountReadiness, accountsToSignIn, canTakeOver, signInItem, usableAccounts, usableAccountsRows, usableAccountsText, type UsableTextOptions } from '../../src/core/presentation/readiness';
import { buildStatusBarModel, DEFAULT_STATUS_BAR_PARTS, type StatusBarOptions } from '../../src/core/presentation/statusBar';

const t: Translate = (message, ...args) => message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const NOW = Date.parse('2026-12-22T01:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (offset: number) => new Date(NOW + offset).toISOString();

const options: UsableTextOptions = {
  now: NOW,
  thresholds: DEFAULT_THRESHOLDS,
  t,
  formatDateTime: (epoch) => new Date(epoch).toISOString().slice(0, 16),
  formatClock: (epoch) => new Date(epoch).toISOString().slice(11, 16),
};

function account(slot: number, weekly: number | undefined, overrides: Partial<Account> = {}): Account {
  return {
    slot,
    email: `user${slot}@example.com`,
    usageStatus: 'ok',
    loginExpiresAt: at(20 * DAY),
    ...(weekly === undefined ? {} : { usage: { windows: [{ key: 'sevenDay', pct: weekly, resetsAt: at(3 * DAY) }], scoped: [] } }),
    ...overrides,
  };
}

const snapshot = (accounts: Account[], active = 4): AccountsSnapshot => buildSnapshot({ accounts, warnings: [], activeAccountNumber: active }, undefined, NOW);

/** The day this was asked for: two dead logins, two accounts at their limit, one in use. */
const REAL_DAY = [
  account(1, 40, { usageStatus: 'relogin_required', loginExpiresAt: at(-15 * DAY) }),
  account(2, 10, { usageStatus: 'relogin_required', loginExpiresAt: at(-8 * DAY) }),
  account(3, 100, { usableAt: at(7 * HOUR) }),
  account(4, 45),
  account(5, 100, { usableAt: at(10 * HOUR) }),
];

describe('accounts usable now', () => {
  it('counts what can serve requests and names the next account when no other can take over', () => {
    assert.deepEqual(usableAccounts(snapshot(REAL_DAY), NOW), { total: 5, usable: 1, unknown: 0, spare: false, next: { slot: 3, at: NOW + 7 * HOUR } });
    assert.equal(usableAccountsText(snapshot(REAL_DAY), options), '1/5 usable, #3 at 08:00');
  });

  it('leaves the next account out while another one can, or may, take over', () => {
    const spare = [...REAL_DAY.slice(1), account(6, 20)];
    assert.equal(usableAccountsText(snapshot(spare), options), '2/5 usable');
    const unread = [...REAL_DAY.slice(1), account(6, undefined, { usageStatus: 'unavailable' })];
    assert.equal(usableAccountsText(snapshot(unread), options), '1/5 usable', 'an account that could not be read may work');
  });

  it('says nothing with one account, and does not count accounts held out of rotation', () => {
    assert.equal(usableAccountsText(snapshot([account(4, 10)]), options), undefined);
    assert.deepEqual(usableAccountsRows(snapshot([account(4, 10)]), options), []);
    const { total, usable } = usableAccounts(snapshot([account(4, 10, { disabled: true }), account(5, 10), account(6, 10, { disabled: true })]), NOW);
    assert.deepEqual([usable, total], [2, 2], 'the active account counts even when held out');
  });

  it('explains it in the tooltip, unknown ones apart', () => {
    const rows = usableAccountsRows(snapshot([...REAL_DAY, account(6, undefined)]), options);
    assert.deepEqual(rows, [
      { label: 'Usable now', value: '1 of 6 (1 unknown)' },
      { label: 'Usable next', value: '#3 in 7h 0m (2026-12-22T08:00)' },
      { label: 'Needs signing in again', value: '#1, #2' },
    ]);
  });

  it('judges an account by what cswap reports', () => {
    const state = (value: Account) => accountReadiness(value, NOW).state;
    assert.equal(state(account(1, 100)), 'blocked');
    assert.equal(state(account(1, 100, { usage: { windows: [{ key: 'sevenDay', pct: 100, resetsAt: at(-HOUR) }], scoped: [] } })), 'usable', 'its limit has reset since');
    assert.equal(state(account(1, undefined, { usageStatus: 'api_key' })), 'usable', 'no plan limit to run into');
    assert.equal(state(account(1, 10, { usageStatus: 'token_expired' })), 'unknown', 'an old reading does not make it usable');
    assert.equal(state(account(1, undefined, { usageStatus: 'unavailable', usableAt: at(HOUR) })), 'blocked');
    assert.equal(state(account(1, 10, { plan: { label: 'Ultra', expired: true } })), 'blocked');
    const refused = (resetsAt?: string) => state(account(1, 10, { usage: { windows: [{ key: 'sevenDay', pct: 10 }], scoped: [], rejected: resetsAt === undefined ? {} : { resetsAt } } }));
    assert.deepEqual([refused(at(HOUR)), refused(), refused(at(-HOUR))], ['blocked', 'blocked', 'usable']);
  });

  it('counts the windows cswap counts: a figure it does not have proves nothing, and extra-usage money is no limit', () => {
    const read = (usage: Record<string, unknown>): Account => {
      const list = parseListOutput(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 4, accounts: [{ number: 1, email: 'a@example.com', usageStatus: 'ok', usage }] }));
      assert.ok(list.ok);
      return list.value.accounts[0] as Account;
    };
    const state = (usage: Record<string, unknown>) => accountReadiness(read(usage), NOW).state;
    assert.equal(state({ sevenDay: { pct: null, resetsAt: at(DAY) } }), 'unknown');
    assert.equal(state({ fiveHour: { pct: 5, resetsAt: at(HOUR) }, source: 'headers' }), 'unknown', 'a setup-token reading without the weekly window');
    assert.equal(state({ fiveHour: { pct: 5, resetsAt: at(HOUR) }, sevenDay: { pct: 30, resetsAt: at(DAY) }, source: 'headers' }), 'usable');
    assert.equal(state({ sevenDay: { pct: 40, resetsAt: at(DAY) }, spend: { used: 20, limit: 20, pct: 100, currency: null } }), 'usable');
    const both = read({ sevenDay: { pct: 100, resetsAt: at(3 * DAY) }, rejected: { resetsAt: at(HOUR) } });
    assert.deepEqual(accountReadiness(both, NOW), { state: 'blocked', until: NOW + 3 * DAY }, 'usable again only once the last limit has reset');
  });
});

describe('accounts that need signing in again', () => {
  it('lists those cswap can sign in, by slot, without the ones held out of rotation', () => {
    const accounts = [
      account(5, 10, { loginExpiresAt: at(-HOUR) }),
      account(2, undefined, { usageStatus: 'no_credentials' }),
      account(3, undefined, { usageStatus: 'relogin_required', email: 'setup-token-3@token.local' }),
      account(6, 10, { loginExpiresAt: at(-HOUR), disabled: true }),
      account(4, 10),
    ];
    assert.deepEqual(
      accountsToSignIn(snapshot(accounts), NOW).map((entry) => entry.slot),
      [2, 5],
    );
  });

  it('shows an item only while there are any, naming the slot of a single one', () => {
    assert.equal(signInItem([], t), undefined);
    assert.equal(signInItem([account(2, 10)], t)?.text, '$(sign-in) #2 needs sign-in');
    const two = signInItem([account(1, 10), account(2, 10)], t);
    assert.equal(two?.text, '$(sign-in) 2 need sign-in');
    assert.deepEqual(two.tooltip.rows, [
      { label: '#1', value: 'user1@example.com' },
      { label: '#2', value: 'user2@example.com' },
    ]);
  });
});

describe('usable accounts on the status bar', () => {
  const statusBar = (overrides: Partial<StatusBarOptions> = {}) =>
    buildStatusBarModel(
      { refreshing: false, snapshot: snapshot(REAL_DAY), lastSuccessAt: NOW },
      { ...options, parts: DEFAULT_STATUS_BAR_PARTS, freshness: { freshness: 'fresh' }, switching: false, describeError: (error) => error.kind, ...overrides },
    );

  it('stands before the countdown, is read out, and can be turned off', () => {
    const model = statusBar({ extras: ['usable'], nextRefreshAt: NOW + 42_000 });
    assert.equal(model?.text, '$(account) #4 · 7d 45% · 1/5 usable, #3 at 08:00 · 0:42');
    assert.match(model.accessibilityLabel, /7d 45%\. 1\/5 usable, #3 at 08:00$/);
    assert.equal(statusBar()?.text, '$(account) #4 · 7d 45%');
    assert.ok(statusBar()?.tooltip.rows.some((row) => row.label === 'Usable now' && row.value === '1 of 5'), 'the tooltip always has it');
  });

  it('can be all the item shows; the sign-in item alone does not bring the account item with it', () => {
    assert.equal(statusBar({ parts: [], extras: ['usable'] })?.text, '1/5 usable, #3 at 08:00');
    assert.equal(statusBar({ parts: [], extras: ['countdown'], nextRefreshAt: NOW + 42_000 })?.text, '#4 · 0:42', 'a countdown needs something to stand after');
    assert.equal(statusBar({ parts: [], extras: ['signIn'] }), undefined);
    assert.equal(statusBar({ parts: [] }), undefined);
  });

  it('counts an account whose limit has reset since the last reading', () => {
    const reset = [...REAL_DAY.slice(0, 2), account(3, 100, { usage: { windows: [{ key: 'sevenDay', pct: 100, resetsAt: at(-HOUR) }], scoped: [] } }), ...REAL_DAY.slice(3)];
    const after = buildStatusBarModel(
      { refreshing: false, snapshot: snapshot(reset), lastSuccessAt: NOW },
      { ...options, parts: DEFAULT_STATUS_BAR_PARTS, freshness: { freshness: 'fresh' }, switching: false, describeError: (error) => error.kind, extras: ['usable'] },
    );
    assert.match(after?.text ?? '', /2\/5 usable$/);
  });
});

describe('pay-as-you-go spend and resets that have passed', () => {
  const spent = account(1, 20, { usage: { windows: [{ key: 'sevenDay', pct: 20, resetsAt: at(3 * DAY) }, { key: 'spend', pct: 100, resetsAt: at(DAY) }], scoped: [] } });

  it('does not take a used-up spend limit for a full plan', () => {
    assert.equal(accountLevel(spent, DEFAULT_THRESHOLDS), 'normal');
    assert.equal(canTakeOver(spent, NOW), true);
    assert.equal(fullestWindow(spent)?.key, 'sevenDay');
    assert.equal(maxUsagePct(spent), 20);
  });

  it('shows and sorts by the next reset still to come', () => {
    const mixed = account(2, 40, { usage: { windows: [{ key: 'fiveHour', pct: 5, resetsAt: at(-HOUR) }, { key: 'sevenDay', pct: 40, resetsAt: at(2 * DAY) }], scoped: [] } });
    const only = account(3, 40, { usage: { windows: [{ key: 'sevenDay', pct: 40, resetsAt: at(-HOUR) }], scoped: [] } });
    assert.match(usageColumnsText(mixed, options, rowColumns([mixed])).join(' '), /↻ 2d/);
    assert.doesNotMatch(usageColumnsText(only, options, rowColumns([only])).join(' '), /↻/);
    const credit = account(4, 40, { usage: { windows: [{ key: 'sevenDay', pct: 40, resetsAt: at(-HOUR) }, { key: 'spend', pct: 5, resetsAt: at(12 * DAY) }], scoped: [] } });
    assert.doesNotMatch(usageColumnsText(credit, options, rowColumns([credit])).join(' '), /↻/, 'the credit is no limit of the plan');
    assert.deepEqual(sortAccounts([only, mixed, spent], 'soonestReset', NOW).map((entry) => entry.slot), [2, 1, 3]);
  });
});
