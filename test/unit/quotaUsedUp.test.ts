import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canSignInAgain, needsSignIn } from '../../src/core/model/accountPolicy';
import { parseListOutput } from '../../src/core/model/parsers';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account, AccountsSnapshot } from '../../src/core/model/types';
import { accountLevel, buildAccountNodes, usableAgainAt, type PresentationOptions, type Translate } from '../../src/core/presentation/accountTree';
import { buildDashboardModel } from '../../src/core/presentation/dashboard';
import { buildInsights } from '../../src/core/presentation/dashboardInsights';
import { DEFAULT_THRESHOLDS, quotaUsedUp } from '../../src/core/presentation/format';
import { rememberNotice, noticeShown, usageAlert } from '../../src/core/presentation/notifications';
import { buildQuickSwitchItems, picksStrategyTarget, strategyTarget } from '../../src/core/presentation/quickSwitch';
import { accountReadiness, usableAccounts, usableAccountsRows } from '../../src/core/presentation/readiness';
import { buildStatusBarModel, STATUS_BAR_PARTS } from '../../src/core/presentation/statusBar';
import { usageErrorText, usageProblem } from '../../src/core/presentation/usageStatus';

const t: Translate = (message, ...args) => message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const NOW = Date.parse('2026-12-26T08:00:00Z');
const HOUR = 3_600_000;
const at = (offset: number) => new Date(NOW + offset).toISOString();
const options: PresentationOptions = { now: NOW, thresholds: DEFAULT_THRESHOLDS, t, formatDateTime: (epoch) => new Date(epoch).toISOString().slice(0, 16) };

const weekly = (pct: number, resetsAt = at(48 * HOUR)) => ({ sevenDay: { pct, resetsAt } });

/** As cswap lists accounts: #1 in use and half full, and the ones given from #6 on, added by token. */
function read(...rows: Record<string, unknown>[]): AccountsSnapshot {
  const accounts = [
    { number: 1, email: 'one@example.com', active: true, usageStatus: 'ok', usage: weekly(50) },
    ...rows.map((row, index) => ({ number: 6 + index, email: `token${index}@example.com`, active: false, usage: null, ...row })),
  ];
  const list = parseListOutput(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts }));
  assert.ok(list.ok);
  return buildSnapshot(list.value, undefined, NOW);
}

function readOne(row: Record<string, unknown>): Account {
  const account = read(row).accounts[1];
  assert.ok(account !== undefined);
  return account;
}

/** The request was refused more than an hour ago: cswap no longer gives that reading as current. */
const REFUSED_BEFORE = {
  usageStatus: 'unavailable',
  usageError: 'http-429',
  lastGoodUsage: { ...weekly(15), source: 'headers', rejected: { resetsAt: at(3 * HOUR) } },
  lastGoodAgeSeconds: 4000,
};
/** Refused just now, in an answer without any percentage. */
const REFUSED_BARE = { usageStatus: 'ok', usage: { source: 'headers', rejected: { resetsAt: at(3 * HOUR) } } };
/** The token itself is refused. */
const DEAD_TOKEN = { usageStatus: 'unavailable', usageError: 'http-401', lastGoodUsage: { ...weekly(15), source: 'headers' }, lastGoodAgeSeconds: 90_000 };

const problem = (account: Account) => usageProblem(account, NOW, t)?.text;

describe('an account whose quota is used up', () => {
  for (const [name, row] of Object.entries({ 'refused before': REFUSED_BEFORE, 'refused without a percentage': REFUSED_BARE })) {
    it(`says so with the time it ends, instead of "unknown" (${name})`, () => {
      const snapshot = read(row);
      const account = snapshot.accounts[1] as Account;
      assert.equal(problem(account), 'quota used up');
      assert.deepEqual(accountReadiness(account, NOW), { state: 'blocked', until: NOW + 3 * HOUR });
      assert.equal(usableAgainAt(account, NOW), NOW + 3 * HOUR);
      assert.equal(accountLevel(account, options), 'critical');
      const { usable, unknown, next } = usableAccounts(snapshot, NOW);
      assert.deepEqual([usable, unknown, next?.slot], [1, 0, 6]);

      const node = buildAccountNodes(snapshot, { ...options, sortOrder: 'slot' })[1];
      assert.match(node?.description ?? '', /quota used up/);
      assert.ok(node?.children?.some((child) => /quota used up/.test(`${child.label} ${child.description ?? ''}`)));
      assert.doesNotMatch(JSON.stringify(node), /usage unavailable|usage unknown/);

      const items = buildQuickSwitchItems(snapshot, options);
      const index = items.findIndex((item) => item.action?.kind === 'account' && item.action.slot === 6);
      assert.equal(items[index - 1]?.label, 'At limit');
      assert.match(items[index]?.label ?? '', /quota used up/);
      assert.match(items[index]?.detail ?? '', /usable again in 3h 0m/);
      assert.equal(items[index]?.tone, 'critical');

      const dashboard = buildDashboardModel(
        { refreshing: false, snapshot, lastSuccessAt: NOW },
        { ...options, freshness: { freshness: 'fresh' }, switching: false, describeError: (error) => error.kind },
      );
      assert.deepEqual(dashboard.rows[1]?.flag, { text: 'quota used up', tone: 'error' });
      assert.match(dashboard.rows[1]?.detail.sections[0]?.note ?? '', /^Its quota is used up until 2026-12-26T11:00\./);
    });
  }

  it('shows it on the status bar when it is the active account, with the time until it ends', () => {
    const listed = read(REFUSED_BEFORE);
    const snapshot: AccountsSnapshot = { ...listed, active: { ...listed.active, slot: 6 } };
    const model = buildStatusBarModel(
      { refreshing: false, snapshot, lastSuccessAt: NOW },
      { ...options, parts: STATUS_BAR_PARTS, freshness: { freshness: 'fresh' }, switching: false, describeError: (error) => error.kind },
    );
    assert.match(model?.text ?? '', /^\$\(error\) #6 · .*quota used up · ↻ 3h 0m$/);
    assert.equal(model?.level, 'critical');
    const [insight] = buildInsights(snapshot, options);
    assert.equal(insight?.title, 'The quota of the active account is used up');
    assert.match(insight?.text ?? '', /has 0% left and resets in 3h 0m; .* has 50% left/);
  });

  it('is passed over by the automatic picks, which cswap would not do on the last reading', () => {
    const snapshot = read(REFUSED_BEFORE, { usageStatus: 'ok', usage: weekly(20) });
    assert.equal(picksStrategyTarget(snapshot, NOW), true);
    assert.deepEqual(strategyTarget(snapshot, 'next-available', NOW), { kind: 'switch', slot: 7 });
    assert.deepEqual(strategyTarget(snapshot, 'best', NOW), { kind: 'switch', slot: 7 });
    const active: AccountsSnapshot = { ...snapshot, active: { ...snapshot.active, slot: 6 } };
    assert.deepEqual(strategyTarget(active, 'best', NOW), { kind: 'switch', slot: 7 }, 'away from it when it is the active one');
    // cswap counts a refusal it reads now, and a full window, itself.
    assert.equal(picksStrategyTarget(read(REFUSED_BARE, { usageStatus: 'ok', usage: weekly(100) }), NOW), false);
    assert.equal(picksStrategyTarget(read(DEAD_TOKEN), NOW), true);
    // Away from a used-up account to one whose usage cswap does not read (tokens by default): as cswap would.
    const unread = read(REFUSED_BEFORE, { usageStatus: 'unavailable', usageError: 'setup-token' });
    assert.deepEqual(strategyTarget({ ...unread, active: { ...unread.active, slot: 6 }, accounts: unread.accounts.slice(1) }, 'next-available', NOW), { kind: 'switch', slot: 7 });
  });

  it('alerts once when the active account is refused, whatever its figures say', () => {
    for (const row of [REFUSED_BEFORE, REFUSED_BARE]) {
      const listed = read(row);
      const alert = usageAlert({ ...listed, active: { ...listed.active, slot: 6 } }, 90, NOW);
      assert.ok(alert);
      assert.deepEqual([alert.account.slot, alert.window, alert.until], [6, undefined, NOW + 3 * HOUR]);
      assert.equal(noticeShown(rememberNotice([], alert.notice, NOW), alert.notice, NOW), true);
    }
    const full = read({ usageStatus: 'ok', usage: { ...weekly(100), rejected: { resetsAt: at(HOUR) } } });
    assert.equal(usageAlert({ ...full, active: { ...full.active, slot: 6 } }, 90, NOW)?.window?.key, 'sevenDay', 'a full window is named');
    // The same limit once cswap no longer gives that reading as current: not a second alert.
    const stale = read({ usageStatus: 'unavailable', usageError: 'http-429', lastGoodUsage: weekly(100) });
    const first = usageAlert({ ...full, active: { ...full.active, slot: 6 } }, 90, NOW);
    const later = usageAlert({ ...stale, active: { ...stale.active, slot: 6 } }, 90, NOW);
    assert.ok(first && later);
    assert.equal(noticeShown(rememberNotice([], first.notice, NOW), later.notice, NOW), true);
  });

  it('takes the last reading only while its limit still runs', () => {
    const last = (lastGoodUsage: Record<string, unknown>) => quotaUsedUp(readOne({ usageStatus: 'unavailable', usageError: 'http-429', lastGoodUsage }), NOW);
    assert.deepEqual(last(weekly(100)), { until: NOW + 48 * HOUR }, 'full when last read, and not reset since');
    assert.equal(last(weekly(100, at(-HOUR))), undefined);
    assert.equal(last({ ...weekly(15), rejected: { resetsAt: at(-HOUR) } }), undefined);
    assert.equal(last({ ...weekly(15), rejected: {} }), undefined, 'without an end it may be long over');
    assert.equal(last({ ...weekly(15), spend: { used: 20, limit: 20, pct: 100, resetsAt: at(HOUR) } }), undefined, 'extra-usage money is no limit');
    assert.deepEqual(last({ ...weekly(100), rejected: { resetsAt: at(HOUR) } }), { until: NOW + 48 * HOUR }, 'only once the last limit has reset');
  });

  it('is not assumed from a failed reading, nor said twice next to 100%', () => {
    assert.equal(problem(readOne({ usageStatus: 'unavailable', usageError: 'http-429' })), 'usage unavailable', 'too many usage requests is no proof');
    assert.equal(problem(readOne({ usageStatus: 'ok', usage: weekly(100) })), undefined);
    assert.equal(problem(readOne({ usageStatus: 'relogin_required', lastGoodUsage: weekly(100) })), 're-login required');
  });
});

describe('an account whose token the server refuses', () => {
  it('says the token has expired or was revoked, and is no switch target', () => {
    const account = readOne(DEAD_TOKEN);
    assert.equal(problem(account), 'token expired or revoked');
    assert.equal(needsSignIn(account, NOW), true);
    assert.equal(canSignInAgain(account), false, 'a token has no sign-in');
    const item = buildQuickSwitchItems(read(DEAD_TOKEN), options).find((entry) => entry.action?.kind === 'signIn');
    assert.match(item?.label ?? '', /^6 · token expired or revoked · /);
    assert.match(item?.detail ?? '', /remove it, then add the new token/);
  });

  it('is recognised when cswap says "relogin_required", as it does for the active account', () => {
    const row = { ...DEAD_TOKEN, usageStatus: 'relogin_required', usageError: undefined };
    const account = readOne(row);
    assert.equal(problem(account), 'token expired or revoked');
    assert.equal(canSignInAgain(account), false);
    const listed = read(row);
    const [insight] = buildInsights({ ...listed, active: { ...listed.active, slot: 6 } }, options);
    assert.equal(insight?.title, 'The active account cannot be used');
    assert.equal(insight?.tone, 'error');
    assert.match(insight?.text ?? '', /: token expired or revoked\. .* has 50% left\./);
  });

  it('is listed in the tooltip as needing a new token', () => {
    assert.deepEqual(usableAccountsRows(read(DEAD_TOKEN), options), [
      { label: 'Usable now', value: '1 of 2' },
      { label: 'Needs a new token', value: '#6' },
    ]);
  });

  it('is not concluded from a running session, which can hold an older token', () => {
    const account = readOne({ ...DEAD_TOKEN, usageStatus: 'token_expired', usageError: undefined });
    assert.equal(problem(account), 'the token of a running session has expired');
    assert.equal(needsSignIn(account, NOW), false);
  });

  it('comes before a quota that was used up when last read', () => {
    assert.equal(problem(readOne({ ...REFUSED_BEFORE, usageError: 'http-401' })), 'token expired or revoked');
  });

  it('is recognised by its placeholder address too, and never supposed of another login', () => {
    assert.equal(problem(readOne({ usageStatus: 'unavailable', usageError: 'http-401', email: 'setup-token-6@token.local' })), 'token expired or revoked');
    const other = readOne({ usageStatus: 'unavailable', usageError: 'http-401', lastGoodUsage: weekly(15) });
    assert.equal(problem(other), 'usage unavailable');
    assert.equal(usageProblem(other, NOW, t)?.reason, 'the login was refused');
    assert.equal(needsSignIn(other, NOW), false);
  });

  it('is never offered a sign-in when cswap says that it is a token account', () => {
    assert.equal(canSignInAgain(readOne({ usageStatus: 'unavailable', usageError: 'setup-token' })), false);
  });
});

describe('why usage could not be read', () => {
  it('is said in words, and as it is when the kind is new', () => {
    assert.equal(usageErrorText('http-503', t), 'the server answered with error 503');
    assert.equal(usageErrorText('login-unverified', t), 'the login could not be checked');
    assert.equal(usageErrorText('bad-response', t), 'the answer could not be read');
    assert.equal(usageErrorText('something-new', t), 'something-new');
  });
});
