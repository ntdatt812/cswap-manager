/**
 * What the extension remembers after a cswap command that did not work: a login that was not stored
 * is tried again, and a setting that could not be saved is read back. cswap itself is a stand-in.
 */
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { AutoSwitchRules } from '../../src/core/model/autoSwitch';
import { buildSnapshot } from '../../src/core/model/reconcile';
import type { AddOutcome } from '../../src/core/service/managementService';
import { OperationGate } from '../../src/core/service/operationGate';
import { AccountAdder, type AddAccountDependencies } from '../../src/vscode/addAccountFlow';
import { CswapSettings, type CswapSettingsDependencies } from '../../src/vscode/cswapSettings';
import { ShownNotices } from '../../src/vscode/shownNotices';

const DAY = 86_400_000;

suite('after a cswap command that failed (stand-in cswap)', () => {
  const SHOWS = ['showWarningMessage', 'showErrorMessage', 'showInformationMessage'] as const;
  const window = vscode.window as unknown as Record<(typeof SHOWS)[number], (...args: unknown[]) => Thenable<unknown>>;
  const originals = SHOWS.map((show) => window[show]);
  const messages: string[] = [];

  setup(() => {
    messages.length = 0;
    for (const show of SHOWS) {
      window[show] = (message: unknown) => {
        messages.push(String(message));
        return Promise.resolve(undefined);
      };
    }
  });

  teardown(() => {
    SHOWS.forEach((show, index) => (window[show] = originals[index]!));
  });

  test('a renewed login cswap could not store is tried again at the next /login, a stored one is not', async () => {
    const stored = new Map<string, unknown>();
    const memento = { get: (key: string) => stored.get(key), update: (key: string, value: unknown) => Promise.resolve(stored.set(key, value)), keys: () => [...stored.keys()] };
    const outcomes: AddOutcome[] = [
      { kind: 'failed', error: { kind: 'timeout' } },
      { kind: 'added', result: { slot: 1 }, verification: 'confirmed' } as unknown as AddOutcome,
    ];
    let runs = 0;
    let loginExpiresAt = Date.now() + 30 * DAY;
    const adder = new AccountAdder({
      refreshService: {
        getState: () => ({
          refreshing: false,
          snapshot: buildSnapshot(
            { accounts: [{ slot: 1, email: 'ann@example.com', loginExpiresAt: new Date(loginExpiresAt).toISOString() }], warnings: [], activeAccountNumber: 1 },
            undefined,
            Date.now(),
          ),
        }),
        onDidChange: () => ({ dispose: () => undefined }),
      },
      managementService: { addCurrent: () => Promise.resolve(outcomes[runs++]) },
      gate: new OperationGate(),
      homeDir: '',
      signIn: {},
      shown: new ShownNotices(memento as unknown as vscode.Memento),
    } as unknown as AddAccountDependencies);
    const renewed = () => (adder as unknown as { storeRenewedLogin(slot: number): Promise<void> }).storeRenewedLogin(1);
    try {
      await renewed();
      assert.match(messages.join('\n'), /cswap could not store the new login/);
      loginExpiresAt += 5 * 60_000;
      await renewed();
      assert.equal(runs, 2, 'logged in again five minutes later');
      assert.match(messages.at(-1) ?? '', /cswap now stores the new login/);
      await renewed();
      assert.equal(runs, 2, 'stored: nothing left to do');
    } finally {
      adder.dispose();
    }
  });

  test('a setting that could not be saved is read back, as cswap may have saved it all the same', async () => {
    let readBack = 0;
    const settings = new CswapSettings({
      cli: { setAutoSwitchRule: () => Promise.resolve({ ok: false, error: { kind: 'timeout' } }) },
      gate: new OperationGate(),
      refreshService: { getState: () => ({ refreshing: false }) },
      service: {
        getState: () => ({}),
        reloadRules: () => {
          readBack++;
          return Promise.resolve({ customized: [] } as unknown as AutoSwitchRules);
        },
      },
      homeDir: '',
    } as unknown as CswapSettingsDependencies);
    assert.equal(await settings.write('ui.theme', 'dark'), false);
    assert.equal(readBack, 1);
    assert.equal(messages.length, 1);
  });
});
