/**
 * The reminders of accounts that need signing in again, and signing in to them one after the other,
 * with a stand-in for `cswap login`: nothing is signed in for real.
 */
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { Account, AccountsSnapshot } from '../../src/core/model/types';
import type { SignInEnd, SignInStep } from '../../src/vscode/signIn';
import { SignInReminders, type SignInRemindersDependencies } from '../../src/vscode/signInReminders';

const NOW = Date.now();
const DAY = 86_400_000;

const account = (slot: number, user: string, loginInDays: number): Account => ({ slot, email: `${user}@example.com`, loginExpiresAt: new Date(NOW + loginInDays * DAY).toISOString() });
const list = (...accounts: Account[]): AccountsSnapshot => buildSnapshot({ accounts, warnings: [], activeAccountNumber: 4 }, undefined, NOW);

/** Answers each warning with the button named by `answers`, in turn. */
function fixture(initial: AccountsSnapshot, signIn: (slot: number, step: SignInStep, set: (next: AccountsSnapshot) => void) => SignInEnd, answers: string[] = []) {
  let snapshot = initial;
  let on = true;
  let running = false;
  const stored = new Map<string, unknown>();
  const signedIn: string[] = [];
  const warnings: string[] = [];
  const window = vscode.window as unknown as Record<'showWarningMessage' | 'showInformationMessage', (...args: unknown[]) => Thenable<unknown>>;
  const originals = { warning: window.showWarningMessage, info: window.showInformationMessage };
  window.showWarningMessage = (message: unknown, ...buttons: unknown[]) => {
    warnings.push(`${String(message)} [${buttons.join(' | ')}]`);
    return Promise.resolve(buttons.find((button) => button === answers[0]) === undefined ? undefined : answers.shift());
  };
  window.showInformationMessage = (message: unknown) => {
    warnings.push(String(message));
    return Promise.resolve(undefined);
  };
  const reminders = new SignInReminders({
    memento: { get: (key: string) => stored.get(key), update: (key: string, value: unknown) => Promise.resolve(stored.set(key, value)), keys: () => [...stored.keys()] },
    refreshService: { getState: () => ({ refreshing: false, snapshot }) },
    configuration: { notifyLoginExpiry: () => on },
    signIn: {
      available: () => Promise.resolve(true),
      showRunning: () => running,
      signInAndWait: (slot: number, step: SignInStep) => {
        signedIn.push(`${slot} ${step.name} ${step.index}/${step.total}`);
        return Promise.resolve(signIn(slot, step, (next) => (snapshot = next)));
      },
    },
  } as unknown as SignInRemindersDependencies);
  return {
    reminders,
    signedIn,
    warnings,
    stored,
    set: (next: AccountsSnapshot) => (snapshot = next),
    turn: (value: boolean) => (on = value),
    run: (value: boolean) => (running = value),
    restore: () => {
      window.showWarningMessage = originals.warning;
      window.showInformationMessage = originals.info;
      reminders.dispose();
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

suite('accounts that need signing in again (stand-in cswap login)', () => {
  const both = list(account(1, 'ann', -15), account(2, 'ben', -8), account(4, 'dan', 20));

  test('signs them in one after the other, following an account that moved', async () => {
    const f = fixture(both, (slot, _step, set) => {
      // Signing in to the first one finds the second in another slot.
      set(slot === 1 ? list(account(1, 'ann', 30), account(3, 'ben', -8), account(4, 'dan', 20)) : list(account(1, 'ann', 30), account(3, 'ben', 30), account(4, 'dan', 20)));
      return 'signedIn';
    });
    try {
      await f.reminders.signInAll();
      assert.deepEqual(f.signedIn, ['1 #1 ann@example.com 1/2', '3 #3 ben@example.com 2/2']);
      assert.deepEqual(f.warnings, []);
      assert.deepEqual(f.reminders.accounts(), []);
      await f.reminders.signInAll();
      assert.deepEqual(f.warnings, ['No account needs signing in again.']);
    } finally {
      f.restore();
    }
  });

  test('asks after one that did not work: try again, next account, or stop', async () => {
    const f = fixture(both, () => 'notSignedIn', ['Try again', 'Next account']);
    try {
      await f.reminders.signInAll();
      assert.deepEqual(
        f.signedIn.map((entry) => entry.split(' ')[0]),
        ['1', '1', '2'],
      );
      assert.equal(f.warnings.length, 3);
      assert.match(f.warnings[0] ?? '', /\[Try again \| Next account\]$/);
      assert.match(f.warnings[2] ?? '', /\[Try again\]$/, 'no next account after the last one');
    } finally {
      f.restore();
    }
  });

  test('closing the question how to sign in ends the round, and a sign-in under way is only shown', async () => {
    const f = fixture(both, () => 'notStarted');
    try {
      await f.reminders.signInAll();
      assert.equal(f.signedIn.length, 1);
      assert.deepEqual(f.warnings, []);
      f.run(true);
      await f.reminders.signInAll();
      assert.equal(f.signedIn.length, 1);
    } finally {
      f.restore();
    }
  });

  test('reminds in one message, once a day, and not at all when turned off', async () => {
    const f = fixture(both, () => 'signedIn');
    try {
      f.turn(false);
      f.reminders.onRefresh(both, NOW);
      await settle();
      assert.deepEqual(f.warnings, []);
      f.turn(true);
      f.reminders.onRefresh(both, NOW);
      f.reminders.onRefresh(both, NOW + 60_000);
      await settle();
      assert.equal(f.warnings.length, 1);
      assert.match(f.warnings[0] ?? '', /^2 accounts .*#1 ann@example\.com, #2 ben@example\.com.* \[Sign In Again \| Choose Reminders…\]$/);
      f.reminders.onRefresh(both, NOW + DAY);
      await settle();
      assert.equal(f.warnings.length, 2);
      assert.ok(!JSON.stringify([...f.stored]).includes('example.com'), 'no email is stored');
    } finally {
      f.restore();
    }
  });

  test('an account left out stays quiet until it has been signed in again', async () => {
    const one = list(account(1, 'ann', -15), account(4, 'dan', 20));
    const f = fixture(one, () => 'signedIn', ['Stop Reminding']);
    let changes = 0;
    f.reminders.onDidChange(() => changes++);
    try {
      f.reminders.onRefresh(one, NOW);
      await settle();
      assert.equal(changes, 1, 'the status bar item goes at once');
      assert.deepEqual(f.reminders.accounts(), []);
      assert.deepEqual(
        f.reminders.choices().muted.map((entry) => entry.slot),
        [1],
      );
      f.reminders.onRefresh(one, NOW + 2 * DAY);
      await settle();
      assert.equal(f.warnings.length, 1);
      // Asked for by hand, the account left out is still signed in.
      await f.reminders.signInAll();
      assert.equal(f.signedIn.length, 1);

      const renewed = list(account(1, 'ann', 30), account(4, 'dan', 20));
      f.set(renewed);
      f.reminders.onRefresh(renewed, NOW + 3 * DAY);
      f.set(one);
      await settle();
      assert.deepEqual(
        f.reminders.accounts().map((entry) => entry.slot),
        [1],
        'its next expiry is reminded about again',
      );
    } finally {
      f.restore();
    }
  });
});
