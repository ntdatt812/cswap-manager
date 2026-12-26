import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { signInArgs } from '../../src/core/cli/cswapCli';
import { parseCliVersion, supportsSignIn } from '../../src/core/cli/version';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account } from '../../src/core/model/types';
import { canSignInAgain } from '../../src/core/model/accountPolicy';
import { accountLevel, buildAccountNodes, type TreeBuildOptions } from '../../src/core/presentation/accountTree';
import { DEFAULT_THRESHOLDS } from '../../src/core/presentation/format';
import { accountWithoutPassedResets, resetPassed, withoutPassedResets } from '../../src/core/presentation/passedResets';

const t = (message: string, ...args: Array<string | number | boolean>) => message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));

describe('cswap login (1.3)', () => {
  it('is offered from cswap 1.3 on', () => {
    const version = (text: string) => parseCliVersion(`cswap ${text}`);
    assert.equal(supportsSignIn(version('1.2.0')), false);
    assert.equal(supportsSignIn(version('1.3.0')), true);
    assert.equal(supportsSignIn(version('1.10.2')), true);
    assert.equal(supportsSignIn(version('2.0.0')), true);
    assert.equal(supportsSignIn(undefined), false, 'an unreadable version does not offer it');
  });

  it('names a new account or a validated slot, nothing else', () => {
    assert.deepEqual(signInArgs(), ['login']);
    assert.deepEqual(signInArgs(3), ['login', '3']);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.equal(signInArgs(bad), undefined, String(bad));
    }
  });

  it('signs in again only accounts cswap can sign in: not an API key, not one added from a token', () => {
    const account: Account = { slot: 2, email: 'bob@example.com', usageStatus: 'relogin_required' };
    assert.equal(canSignInAgain(account), true);
    assert.equal(canSignInAgain({ ...account, usageStatus: 'api_key' }), false);
    assert.equal(canSignInAgain({ ...account, email: 'setup-token-2@Token.Local' }), false);
    assert.equal(canSignInAgain({ slot: 4 }), false, 'no address to sign in as');
  });
});

describe('a window past its reset time', () => {
  const NOW = Date.parse('2026-11-30T12:00:00Z');
  const passed = '2026-11-30T09:00:00Z';
  const ahead = '2026-12-03T09:00:00Z';
  const account = (slot: number, resetsAt: string, pct = 97): Account => ({
    slot,
    email: `user${slot}@example.com`,
    usage: {
      windows: [{ key: 'sevenDay', pct, resetsAt, expectedPct: 50 }],
      scoped: [{ name: 'Fable', pct: 90, resetsAt }],
    },
  });

  it('loses the figures of the window that ended and keeps its reset time', () => {
    assert.equal(resetPassed(passed, NOW), true);
    assert.equal(resetPassed(ahead, NOW), false);
    assert.equal(resetPassed(undefined, NOW), false);
    const cleared = accountWithoutPassedResets(account(1, passed), NOW);
    assert.deepEqual(cleared.usage?.windows, [{ key: 'sevenDay', resetsAt: passed }]);
    assert.deepEqual(cleared.usage?.scoped, [{ name: 'Fable', resetsAt: passed }]);
    assert.equal(accountLevel(cleared, { thresholds: DEFAULT_THRESHOLDS, now: NOW }), 'unknown', 'no longer red');
  });

  it('leaves a current reading, and the snapshot itself, as they are', () => {
    const current = account(1, ahead);
    assert.equal(accountWithoutPassedResets(current, NOW), current);
    const snapshot = buildSnapshot({ accounts: [current], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    assert.equal(withoutPassedResets(snapshot, NOW), snapshot);
  });

  it('shows ?% in the sidebar and says the reset has passed, like cswap 1.3', () => {
    const snapshot = buildSnapshot({ accounts: [account(1, ahead, 40), account(2, passed)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
    const options: TreeBuildOptions = { now: NOW, thresholds: DEFAULT_THRESHOLDS, t, formatDateTime: (epoch) => new Date(epoch).toISOString(), sortOrder: 'slot' };
    const [, ended] = buildAccountNodes(snapshot, options);
    assert.match(ended?.label ?? '', /7d  ?\?%/);
    const window = ended?.children.find((child) => child.kind === 'window');
    assert.equal(window?.description, 'reset time passed — refresh to update');
    assert.equal(window?.icon?.color, undefined, 'no warning colour for a figure that is gone');
  });
});
