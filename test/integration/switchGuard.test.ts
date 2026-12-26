/**
 * Switching never hands Claude Code a login that cannot work: checked on the switch flow with a
 * stand-in switch service, so nothing is switched for real.
 */
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { SwitchTarget } from '../../src/core/cli/cswapCli';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account, AccountsSnapshot } from '../../src/core/model/types';
import { DEFAULT_THRESHOLDS } from '../../src/core/presentation/format';
import type { RefreshResult } from '../../src/core/service/refreshService';
import { runSwitch, type SwitchFlowDependencies } from '../../src/vscode/switchFlow';

const DAY = 86_400_000;

function account(slot: number, weekly: number, loginExpiresInDays = 20): Account {
  const now = Date.now();
  return {
    slot,
    email: `user${slot}@example.com`,
    loginExpiresAt: new Date(now + loginExpiresInDays * DAY).toISOString(),
    usage: { windows: [{ key: 'sevenDay', pct: weekly, resetsAt: new Date(now + 3 * DAY).toISOString() }], scoped: [] },
  };
}

const listed = (accounts: Account[], ageMs = 0): AccountsSnapshot =>
  buildSnapshot({ accounts, warnings: [], activeAccountNumber: 1 }, undefined, Date.now() - ageMs);

interface FixtureOptions {
  readonly snapshot?: AccountsSnapshot;
  /** What reading the accounts again gives; a fixture without it must not read. */
  readonly read?: RefreshResult;
  /** Ask before switching; every question is answered with its first button. */
  readonly ask?: boolean;
}

function fixture({ snapshot = listed([account(1, 40), account(2, 0, -2), account(4, 20)]), read, ask = false }: FixtureOptions = {}) {
  const switched: SwitchTarget[] = [];
  const messages: string[] = [];
  const window = vscode.window as unknown as Record<'showWarningMessage' | 'showInformationMessage', (...args: unknown[]) => Thenable<unknown>>;
  const originals = { warning: window.showWarningMessage, info: window.showInformationMessage };
  window.showWarningMessage = (message: unknown, ...rest: unknown[]) => {
    messages.push(String(message));
    // A modal question is given its options before its buttons.
    return Promise.resolve(typeof rest[0] === 'object' ? rest[1] : undefined);
  };
  window.showInformationMessage = window.showWarningMessage;
  const deps = {
    refreshService: {
      getState: () => ({ refreshing: false, snapshot }),
      refresh: () => (read === undefined ? Promise.reject(new Error('read again')) : Promise.resolve(read)),
    },
    switchService: {
      isSwitching: () => false,
      switch: (target: SwitchTarget) => {
        switched.push(target);
        // Any outcome will do: what matters is the target cswap would have been given.
        return Promise.resolve({ kind: 'busy' });
      },
    },
    configuration: { confirmSwitch: () => ask, thresholds: () => DEFAULT_THRESHOLDS, barStyle: () => 'blocks' },
    autoSwitch: { knownRules: () => Promise.resolve(undefined) },
    homeDir: '',
  } as unknown as SwitchFlowDependencies;
  return {
    deps,
    switched,
    messages,
    restore: () => {
      window.showWarningMessage = originals.warning;
      window.showInformationMessage = originals.info;
    },
  };
}

suite('switching never hands Claude Code a dead login (stand-in switch service)', () => {
  test('an account whose login expired is not switched to; signing it in again is offered', async () => {
    const { deps, switched, messages, restore } = fixture();
    try {
      await runSwitch(deps, { kind: 'slot', slot: 2 });
      assert.deepEqual(switched, []);
      assert.match(messages.join('\n'), /needs signing in again: its login has expired or is no longer valid\. Claude Code was not switched to it/);
    } finally {
      restore();
    }
  });

  test('a strategy lands on a usable account while another needs signing in', async () => {
    const { deps, switched, restore } = fixture();
    try {
      await runSwitch(deps, { kind: 'strategy', strategy: 'best' });
      await runSwitch(deps, { kind: 'strategy', strategy: 'next-available' });
      assert.deepEqual(switched, [
        { kind: 'slot', slot: 4 },
        { kind: 'slot', slot: 4 },
      ]);
    } finally {
      restore();
    }
  });

  test('a strategy does not land on an account whose quota is used up by its last reading', async () => {
    const { usage, ...rest } = account(2, 15);
    const refused: Account = { ...rest, usageStatus: 'unavailable', lastGoodUsage: { windows: usage?.windows ?? [], scoped: [], source: 'headers', rejected: { resetsAt: new Date(Date.now() + DAY).toISOString() } } };
    const { deps, switched, restore } = fixture({ snapshot: listed([account(1, 40), refused, account(4, 20)]) });
    try {
      await runSwitch(deps, { kind: 'strategy', strategy: 'next-available' });
      assert.deepEqual(switched, [{ kind: 'slot', slot: 4 }]);
    } finally {
      restore();
    }
  });

  test('an account whose token is refused says to add a new token, not to sign in', async () => {
    const dead: Account = { ...account(2, 15), usageStatus: 'relogin_required', email: 'setup-token-2@token.local' };
    const { deps, switched, messages, restore } = fixture({ snapshot: listed([account(1, 40), dead]) });
    try {
      await runSwitch(deps, { kind: 'slot', slot: 2 });
      assert.deepEqual(switched, []);
      assert.match(messages.join('\n'), /^The token of .* has expired, was revoked or is missing\. Claude Code was not switched to it/);
    } finally {
      restore();
    }
  });

  const OLD = 60_000;
  const expired = () => listed([account(1, 40), account(2, 0, -2)], OLD);

  test('an old list that would refuse the switch is read again first', async () => {
    const { deps, switched, restore } = fixture({ snapshot: expired(), read: { ok: true, snapshot: listed([account(1, 40), account(2, 0)]) } });
    try {
      await runSwitch(deps, { kind: 'slot', slot: 2 });
      assert.deepEqual(switched, [{ kind: 'slot', slot: 2 }], 'it was signed in again meanwhile');
    } finally {
      restore();
    }
  });

  test('another account found in that slot is not switched to', async () => {
    const other = { ...account(2, 0), email: 'other@example.com' };
    const { deps, switched, messages, restore } = fixture({ snapshot: expired(), read: { ok: true, snapshot: listed([account(1, 40), other]) } });
    try {
      assert.equal(await runSwitch(deps, { kind: 'slot', slot: 2 }), undefined);
      assert.deepEqual(switched, []);
      assert.match(messages.join('\n'), /The account in that slot has changed\. Nothing was switched/);
    } finally {
      restore();
    }
  });

  test('nothing is switched when the accounts cannot be read again', async () => {
    const { deps, switched, messages, restore } = fixture({ snapshot: expired(), read: { ok: false, error: { kind: 'timeout' } } });
    try {
      await runSwitch(deps, { kind: 'slot', slot: 2 });
      assert.deepEqual(switched, []);
      assert.match(messages.join('\n'), /could not be read again, so nothing was switched/);
    } finally {
      restore();
    }
  });

  test('a second click while the first is being decided on asks nothing and switches nothing', async () => {
    const { deps, switched, messages, restore } = fixture({ ask: true });
    try {
      const [, second] = await Promise.all([runSwitch(deps, { kind: 'slot', slot: 4 }), runSwitch(deps, { kind: 'slot', slot: 4 })]);
      assert.deepEqual(second, { kind: 'busy' });
      assert.equal(switched.length, 1);
      assert.equal(messages.filter((message) => message.startsWith('Switch Claude Code to')).length, 1);
      await runSwitch(deps, { kind: 'slot', slot: 4 });
      assert.equal(switched.length, 2, 'the next one goes ahead');
    } finally {
      restore();
    }
  });
});
