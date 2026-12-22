/**
 * What the status bar shows for each choice in Quick Settings › Status bar, on made-up accounts: one
 * in use, one with quota left and one that needs signing in again.
 */
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account } from '../../src/core/model/types';
import type { StatusBarExtra, StatusBarPart } from '../../src/core/presentation/statusBar';
import { ExtensionConfiguration } from '../../src/vscode/configuration';
import { StatusBarController, type StatusBarDependencies } from '../../src/vscode/statusBarController';

const NOW = Date.now();
const DAY = 86_400_000;

const account = (slot: number, pct: number, loginInDays = 20): Account => ({
  slot,
  email: `user${slot}@example.com`,
  loginExpiresAt: new Date(NOW + loginInDays * DAY).toISOString(),
  usage: { windows: [{ key: 'sevenDay', pct, resetsAt: new Date(NOW + 3 * DAY).toISOString() }], scoped: [] },
});

suite('status bar content (made-up accounts)', () => {
  const KEYS = ['statusBar.mode', 'statusBar.parts', 'statusBar.usableAccounts', 'statusBar.countdown', 'statusBar.needSignIn', 'notifyLoginExpiry'];
  const config = () => vscode.workspace.getConfiguration('cswapManager');
  const set = (key: string, value: unknown) => config().update(key, value, vscode.ConfigurationTarget.Global);
  const never = () => ({ dispose: () => undefined });
  const expired = account(3, 0, -2);
  const snapshot = buildSnapshot({ accounts: [account(1, 40), account(2, 10), expired], warnings: [], activeAccountNumber: 1 }, undefined, NOW);
  let before: unknown[] = [];
  let consumer: boolean | undefined;
  let statusBar: StatusBarController;

  setup(async () => {
    before = KEYS.map((key) => config().inspect(key)?.globalValue);
    await set('statusBar.mode', 'custom');
    await set('statusBar.parts', ['slot', 'usage']);
    for (const key of KEYS.slice(2)) {
      await set(key, undefined);
    }
    statusBar = new StatusBarController({
      refreshService: { getState: () => ({ refreshing: false, snapshot, lastSuccessAt: Date.now() }), onDidChange: never },
      switchService: { isSwitching: () => false, onDidChangeSwitching: never },
      configuration: new ExtensionConfiguration(),
      autoRefresh: { onDidChangeSchedule: never, onCountdownTick: never, nextRefreshAt: () => Date.now() + 42_500, setConsumer: (_consumer: string, needed: boolean) => (consumer = needed) },
      signInReminders: { accounts: () => [expired], onDidChange: never },
    } as unknown as StatusBarDependencies);
  });

  teardown(async () => {
    statusBar.dispose();
    for (const [index, key] of KEYS.entries()) {
      await set(key, before[index]);
    }
  });

  const shown = () => {
    const { text, signIn } = statusBar.currentState();
    return [text?.replace(/0:4\d$/, '0:42'), signIn];
  };
  const SIGN_IN = '$(sign-in) #3 needs sign-in';

  test('each item is on by default and can be turned off by itself', async () => {
    assert.deepEqual(shown(), ['#1 · 7d 40% · 2/3 usable · 0:42', SIGN_IN]);
    await set('statusBar.needSignIn', false);
    assert.deepEqual(shown(), ['#1 · 7d 40% · 2/3 usable · 0:42', undefined]);
    await set('statusBar.usableAccounts', false);
    assert.deepEqual(shown(), ['#1 · 7d 40% · 0:42', undefined]);
    await set('statusBar.countdown', false);
    assert.deepEqual(shown(), ['#1 · 7d 40%', undefined]);
  });

  test('the sign-in item does not depend on the reminders, nor on the account item', async () => {
    await set('notifyLoginExpiry', false);
    assert.equal(shown()[1], SIGN_IN);
    const only = (parts: StatusBarPart[], extras: StatusBarExtra[]) => {
      statusBar.preview({ parts, extras });
      return shown();
    };
    assert.deepEqual(only([], ['signIn']), [undefined, SIGN_IN]);
    assert.equal(consumer, true, 'it still needs the accounts kept up to date');
    assert.deepEqual(only([], ['usable']), ['2/3 usable', undefined]);
    assert.deepEqual(only([], []), [undefined, undefined]);
    assert.equal(consumer, false);
  });

  test('hiding the account hides everything; a look tried out then shows as it will be', async () => {
    await set('statusBar.mode', 'hidden');
    assert.deepEqual(shown(), [undefined, undefined]);
    statusBar.preview({ parts: ['slot'] });
    assert.deepEqual(shown(), ['#1 · 2/3 usable · 0:42', SIGN_IN]);
  });
});
