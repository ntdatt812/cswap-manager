/**
 * Switching never hands Claude Code a login that cannot work: checked on the switch flow with a
 * stand-in switch service, so nothing is switched for real.
 */
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { SwitchTarget } from '../../src/core/cli/cswapCli';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account } from '../../src/core/model/types';
import { DEFAULT_THRESHOLDS } from '../../src/core/presentation/format';
import { runSwitch, type SwitchFlowDependencies } from '../../src/vscode/switchFlow';

const NOW = Date.now();
const DAY = 86_400_000;

function account(slot: number, weekly: number, loginExpiresInDays = 20): Account {
  return {
    slot,
    email: `user${slot}@example.com`,
    loginExpiresAt: new Date(NOW + loginExpiresInDays * DAY).toISOString(),
    usage: { windows: [{ key: 'sevenDay', pct: weekly, resetsAt: new Date(NOW + 3 * DAY).toISOString() }], scoped: [] },
  };
}

function fixture() {
  const snapshot = buildSnapshot({ accounts: [account(1, 40), account(2, 0, -2), account(4, 20)], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
  const switched: SwitchTarget[] = [];
  const messages: string[] = [];
  const window = vscode.window as unknown as Record<'showWarningMessage' | 'showInformationMessage', (...args: unknown[]) => Thenable<unknown>>;
  const originals = { warning: window.showWarningMessage, info: window.showInformationMessage };
  window.showWarningMessage = (message: unknown) => {
    messages.push(String(message));
    return Promise.resolve(undefined);
  };
  window.showInformationMessage = window.showWarningMessage;
  const deps = {
    refreshService: { getState: () => ({ refreshing: false, snapshot }) },
    switchService: {
      isSwitching: () => false,
      switch: (target: SwitchTarget) => {
        switched.push(target);
        // Any outcome will do: what matters is the target cswap would have been given.
        return Promise.resolve({ kind: 'busy' });
      },
    },
    configuration: { confirmSwitch: () => false, thresholds: () => DEFAULT_THRESHOLDS, barStyle: () => 'blocks' },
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
});
