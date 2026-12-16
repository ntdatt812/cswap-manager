import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account } from '../../src/core/model/types';
import { needsSignIn } from '../../src/core/presentation/accountActions';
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
    assert.equal(quickSwitchGroup(expired(2), false, options), 'signIn');
    assert.equal(quickSwitchGroup(expired(2), true, options), 'current', 'the active account is listed as current');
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
    assert.match(row?.detail ?? '', /has no sign-in: add a new token instead/);
    const normal = buildQuickSwitchItems(buildSnapshot({ accounts: [account(1, 40), expired(2)], warnings: [], activeAccountNumber: 1 }, undefined, NOW), options);
    assert.match(normal.find((item) => item.action?.kind === 'signIn')?.detail ?? '', /^Pick to sign in to it again/);
  });
});

describe('strategy targets while some accounts need signing in again', () => {
  const snapshot = (active: number) =>
    buildSnapshot({ accounts: [account(1, 40), expired(2, 0), account(3, 90), account(4, 20), account(5, 99)], warnings: [], activeAccountNumber: active }, undefined, NOW);

  it('most headroom: the usable account with the least used, never the expired one', () => {
    assert.deepEqual(strategyTarget(snapshot(1), 'best', options), { kind: 'switch', slot: 4 });
  });

  it('most headroom stays, as cswap does, when the active account has as much left or its usage is unknown', () => {
    assert.deepEqual(strategyTarget(snapshot(4), 'best', options), { kind: 'stay' }, 'slot 4 is the least used');
    const tie = buildSnapshot({ accounts: [account(1, 20), expired(2), account(3, 20)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(tie, 'best', options), { kind: 'stay' });
    const unknown = buildSnapshot({ accounts: [account(1, 0, { usage: { windows: [], scoped: [] } }), expired(2), account(3, 20)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(unknown, 'best', options), { kind: 'stay' });
  });

  it('next available: the next usable slot after the active one, round the slots', () => {
    assert.deepEqual(strategyTarget(snapshot(1), 'next-available', options), { kind: 'switch', slot: 3 }, 'slot 2 needs signing in, 5 is at its limit');
    assert.deepEqual(strategyTarget(snapshot(4), 'next-available', options), { kind: 'switch', slot: 1 }, 'round to the first');
  });

  it('counts a window whose reset has passed as reset, as the picker does', () => {
    const spentBeforeReset = account(3, 100, { usage: { windows: [{ key: 'sevenDay', pct: 100, resetsAt: '2026-12-15T00:00:00Z' }], scoped: [] } });
    const read = buildSnapshot({ accounts: [account(1, 40), expired(2), spentBeforeReset], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(read, 'next-available', options), { kind: 'switch', slot: 3 });
  });

  it('none when no other account can serve', () => {
    const allSpent = buildSnapshot({ accounts: [account(1, 40), expired(2), account(3, 99)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.deepEqual(strategyTarget(allSpent, 'best', options), { kind: 'none' });
  });
});
