import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account } from '../../src/core/model/types';
import { needsSignIn } from '../../src/core/model/accountPolicy';
import type { PresentationOptions, Translate } from '../../src/core/presentation/accountTree';
import { DEFAULT_THRESHOLDS } from '../../src/core/presentation/format';
import { buildQuickSwitchItems, quickSwitchGroup, strategyTarget } from '../../src/core/presentation/quickSwitch';

const t: Translate = (message, ...args) => message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const NOW = Date.parse('2026-12-16T12:00:00Z');
const options: PresentationOptions = { now: NOW, thresholds: DEFAULT_THRESHOLDS, t, formatDateTime: (epoch) => new Date(epoch).toISOString() };

function account(slot: number, weekly: number, extra: Partial<Account> = {}): Account {
  return {
    slot,
    email: `user${slot}@example.com`,
    loginExpiresAt: '2027-01-10T00:00:00Z',
    usage: { windows: [{ key: 'sevenDay', pct: weekly, resetsAt: '2026-12-20T00:00:00Z' }], scoped: [] },
    ...extra,
  };
}

const expired = (slot: number, weekly = 10) => account(slot, weekly, { loginExpiresAt: '2026-12-07T05:52:00Z' });

describe('accounts that need signing in again', () => {
  it('are those whose login expired, or that cswap marks as needing a sign-in or holding no login', () => {
    assert.equal(needsSignIn(expired(1), NOW), true);
    assert.equal(needsSignIn(account(1, 10, { usageStatus: 'relogin_required' }), NOW), true);
    assert.equal(needsSignIn(account(1, 10, { usageStatus: 'no_credentials' }), NOW), true);
    assert.equal(needsSignIn(account(1, 10), NOW), false);
    assert.equal(needsSignIn(account(1, 10, { usageStatus: 'token_expired' }), NOW), false, 'an access token cswap renews by itself');
    const { loginExpiresAt: _dropped, ...noExpiry } = account(1, 10);
    assert.equal(needsSignIn(noExpiry, NOW), false, 'API keys and setup-tokens record no login expiry');
  });

  it('are listed in the switch picker as rows that sign in again, not switch', () => {
    assert.equal(quickSwitchGroup(expired(2), false, NOW), 'signIn');
    assert.equal(quickSwitchGroup(expired(2), true, NOW), 'current', 'the active account is listed as current');
    const snapshot = buildSnapshot({ accounts: [account(1, 40), expired(2), account(3, 20)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    const items = buildQuickSwitchItems(snapshot, options);
    const heading = items.findIndex((item) => item.separator === true && item.label === 'Needs signing in again');
    assert.ok(heading > 0);
    const row = items[heading + 1];
    assert.deepEqual(row?.action, { kind: 'signIn', slot: 2 });
    assert.equal(row?.iconId, 'sign-in');
    assert.match(row?.label ?? '', /^2 · login expired · /);
    assert.equal(
      items.some((item) => item.action?.kind === 'account' && item.action.slot === 2),
      false,
      'no switch row for it',
    );
  });

  it('does not promise a sign-in to an account added from a token, which has none', () => {
    const token = account(2, 10, { email: 'setup-token-2@token.local', usageStatus: 'relogin_required' });
    const snapshot = buildSnapshot({ accounts: [account(1, 40), token], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    const row = buildQuickSwitchItems(snapshot, options).find((item) => item.action?.kind === 'signIn');
    assert.match(row?.detail ?? '', /has no sign-in: remove it, then add the new token/);
    const normal = buildQuickSwitchItems(buildSnapshot({ accounts: [account(1, 40), expired(2)], warnings: [], activeAccountNumber: 1 }, undefined, NOW), options);
    assert.match(normal.find((item) => item.action?.kind === 'signIn')?.detail ?? '', /^Pick to sign in to it again/);
  });
});

describe('strategy targets while some accounts need signing in again', () => {
  const snapshot = (active: number) =>
    buildSnapshot({ accounts: [account(1, 40), expired(2, 0), account(3, 90), account(4, 20), account(5, 100)], warnings: [], activeAccountNumber: active }, undefined, NOW);

  it('most headroom: the usable account with the least used, never the expired one', () => {
    assert.deepEqual(strategyTarget(snapshot(1), 'best', NOW), { kind: 'switch', slot: 4 });
  });

  it('most headroom stays, as cswap does, when the active account has as much left or its usage is unknown', () => {
    assert.deepEqual(strategyTarget(snapshot(4), 'best', NOW), { kind: 'stay', reason: 'already-best' }, 'slot 4 is the least used');
    const tie = buildSnapshot({ accounts: [account(1, 20), expired(2), account(3, 20)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(tie, 'best', NOW), { kind: 'stay', reason: 'already-best' });
    const unknown = buildSnapshot({ accounts: [account(1, 0, { usage: { windows: [], scoped: [] } }), expired(2), account(3, 20)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(unknown, 'best', NOW), { kind: 'stay', reason: 'usage-unavailable' });
  });

  it('next available: the next usable slot after the active one, round the slots', () => {
    assert.deepEqual(strategyTarget(snapshot(1), 'next-available', NOW), { kind: 'switch', slot: 3 }, 'slot 2 needs signing in, 5 is at its limit');
    assert.deepEqual(strategyTarget(snapshot(4), 'next-available', NOW), { kind: 'switch', slot: 1 }, 'round to the first');
  });

  it('counts a window whose reset has passed as reset, as the picker does', () => {
    const spentBeforeReset = account(3, 100, { usage: { windows: [{ key: 'sevenDay', pct: 100, resetsAt: '2026-12-15T00:00:00Z' }], scoped: [] } });
    const read = buildSnapshot({ accounts: [account(1, 40), expired(2), spentBeforeReset], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(read, 'next-available', NOW), { kind: 'switch', slot: 3 });
  });

  it('goes by quota left, not by the colour thresholds', () => {
    const nearlyFull = buildSnapshot({ accounts: [account(1, 100), expired(2), account(3, 97)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(nearlyFull, 'best', NOW), { kind: 'switch', slot: 3 });
    assert.equal(quickSwitchGroup(account(3, 97), false, NOW), 'available');
    assert.equal(quickSwitchGroup(account(3, 100), false, NOW), 'atLimit');
  });

  it('counts a per-model limit only when the cswap setting names it, as cswap does', () => {
    const scoped = (slot: number, weekly: number, fable: number) =>
      account(slot, weekly, { usage: { windows: [{ key: 'sevenDay', pct: weekly, resetsAt: '2026-12-20T00:00:00Z' }], scoped: [{ name: 'Fable', pct: fable }] } });
    const read = buildSnapshot({ accounts: [account(1, 90), expired(2), scoped(3, 10, 80), scoped(4, 50, 20)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(read, 'best', NOW), { kind: 'switch', slot: 3 });
    assert.deepEqual(strategyTarget(read, 'best', NOW, 'Opus'), { kind: 'switch', slot: 3 });
    assert.deepEqual(strategyTarget(read, 'best', NOW, 'Opus, fable'), { kind: 'switch', slot: 4 });
    assert.deepEqual(strategyTarget(read, 'best', NOW, 'all'), { kind: 'switch', slot: 4 });
  });

  it('leaves an active account the server refuses, until the refusal ends', () => {
    const refused = (resetsAt: string | undefined, windows = [{ key: 'sevenDay', pct: 40 }]) =>
      buildSnapshot(
        {
          accounts: [account(1, 40, { usage: { windows, scoped: [], source: 'headers', rejected: resetsAt === undefined ? {} : { resetsAt } } }), expired(2), account(3, 60)],
          warnings: [],
          activeAccountNumber: 1,
        },
        undefined,
        NOW,
      );
    assert.deepEqual(strategyTarget(refused('2026-12-16T15:00:00Z'), 'best', NOW), { kind: 'switch', slot: 3 });
    assert.deepEqual(strategyTarget(refused(undefined, []), 'best', NOW), { kind: 'switch', slot: 3 }, 'no windows and no end given');
    assert.deepEqual(strategyTarget(refused('2026-12-16T11:00:00Z'), 'best', NOW), { kind: 'stay', reason: 'already-best' }, 'it ended an hour ago');
  });

  it('takes a setup-token reading without a window that counts for unknown, as cswap does', () => {
    const probed = (windows: Array<{ key: string; pct: number }>, scoped: Array<{ name: string; pct: number }> = []) =>
      buildSnapshot(
        { accounts: [account(1, 0, { usage: { windows, scoped, source: 'headers' } }), expired(2), account(3, 20)], warnings: [], activeAccountNumber: 1 },
        undefined,
        NOW,
      );
    const weekly = { key: 'sevenDay', pct: 90 };
    assert.deepEqual(strategyTarget(probed([weekly]), 'best', NOW), { kind: 'switch', slot: 3 });
    assert.deepEqual(strategyTarget(probed([{ key: 'fiveHour', pct: 90 }]), 'best', NOW), { kind: 'stay', reason: 'usage-unavailable' }, 'no weekly window');
    assert.deepEqual(strategyTarget(probed([weekly]), 'best', NOW, 'Fable'), { kind: 'stay', reason: 'usage-unavailable' }, 'no Fable window');
    assert.deepEqual(strategyTarget(probed([weekly], [{ name: 'Fable', pct: 5 }]), 'best', NOW, 'Fable'), { kind: 'switch', slot: 3 });
  });

  it('never lands on an account billed per token or on an expired plan, and on one whose usage is unknown only when no other can take over', () => {
    const others = [
      account(3, 0, { usageStatus: 'api_key' }),
      account(4, 0, { plan: { label: 'Pro', expired: true } }),
      account(5, 0, { usageStatus: 'unavailable' }),
    ];
    const read = buildSnapshot({ accounts: [account(1, 90), expired(2), ...others], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(read, 'next-available', NOW), { kind: 'switch', slot: 5 });
    assert.deepEqual(strategyTarget(read, 'best', NOW), { kind: 'none' }, 'unknown is not known to be better');
    const known = buildSnapshot({ accounts: [account(1, 90), expired(2), ...others, account(6, 50)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(known, 'next-available', NOW), { kind: 'switch', slot: 6 });
    const spent = buildSnapshot({ accounts: [account(1, 90), expired(2), ...others.slice(0, 2), account(5, 0, { usageStatus: 'unavailable', disabled: true })], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(spent, 'next-available', NOW), { kind: 'none' });
    assert.deepEqual(others.map((other) => quickSwitchGroup(other, false, NOW)), ['other', 'other', 'other']);
  });

  it('none when no other account can serve', () => {
    const allSpent = buildSnapshot({ accounts: [account(1, 40), expired(2), account(3, 100)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(allSpent, 'best', NOW), { kind: 'none' });
  });
});
