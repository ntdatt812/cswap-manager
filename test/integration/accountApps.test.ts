/**
 * Claude Desktop and Remote Control as an account (cswap 1.5), with a stand-in cswap: what is asked,
 * started and said is checked, but no window or session starts.
 */
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { DesktopOpenResult } from '../../src/core/cli/cswapCli';
import { parseCliVersion } from '../../src/core/cli/version';
import { openDesktopAs, startRemoteControlAs, type AccountAppsDependencies } from '../../src/vscode/accountApps';

/** The app's own messages; the extension's other notices (from the machine's real accounts) can arrive meanwhile. */
function appMessages(messages: readonly string[]): string[] {
  return messages.filter((message) => /Claude Desktop|Remote Control/.test(message));
}

function fixture(version: string, desktop: DesktopOpenResult = { kind: 'opened', firstUse: true, otherAccount: false }) {
  const window = vscode.window as unknown as Record<'showInformationMessage' | 'showWarningMessage', (...args: unknown[]) => Thenable<unknown>>;
  const originals = { info: window.showInformationMessage, warning: window.showWarningMessage };
  const messages: string[] = [];
  const record = (message: unknown) => {
    messages.push(String(message));
    return Promise.resolve(undefined);
  };
  window.showInformationMessage = record;
  window.showWarningMessage = record;
  const calls: string[] = [];
  const deps = {
    cli: {
      openDesktop: (slot: number) => {
        calls.push(`desktop ${slot}`);
        return Promise.resolve({ ok: true, value: desktop, meta: { command: 'desktop' } });
      },
    },
    refreshService: { getState: () => ({ refreshing: false, snapshot: { accounts: [{ slot: 2, email: 'bob@example.com', alias: 'Bob' }] } }) },
    cswapVersion: () => Promise.resolve(parseCliVersion(`cswap ${version}`)),
    projectAccounts: {
      startRemoteControl: (slot: number) => {
        calls.push(`rc ${slot}`);
        return Promise.resolve();
      },
    },
    homeDir: '',
  } as unknown as AccountAppsDependencies;
  return {
    deps,
    messages,
    calls,
    restore: () => {
      window.showInformationMessage = originals.info;
      window.showWarningMessage = originals.warning;
    },
  };
}

suite('Claude Desktop and Remote Control as an account (stand-in cswap, extension host)', () => {
  test('with cswap before 1.5 both offer the update and run nothing', async () => {
    const { deps, messages, calls, restore } = fixture('1.4.0');
    try {
      await openDesktopAs(deps, 2);
      await startRemoteControlAs(deps, 2);
      assert.deepEqual(calls, []);
      assert.deepEqual(appMessages(messages), [
        'Claude Desktop windows per account need cswap 1.5 or newer (installed: 1.4.0).',
        'Remote Control from Cswap Manager needs cswap 1.5 or newer (installed: 1.4.0).',
      ]);
    } finally {
      restore();
    }
  });

  test('a first Claude Desktop window says to sign in there once, as that account', async () => {
    const { deps, messages, calls, restore } = fixture('1.5.0');
    try {
      await openDesktopAs(deps, 2);
      assert.deepEqual(calls, ['desktop 2']);
      const [said] = appMessages(messages);
      assert.match(said ?? '', /^Opened a Claude Desktop window for #2 Bob \(experimental\)\. Sign in there as bob@example\.com, once/);
    } finally {
      restore();
    }
  });

  test('a window last signed in to another account is pointed out', async () => {
    const { deps, messages, restore } = fixture('1.5.0', { kind: 'opened', firstUse: false, otherAccount: true });
    try {
      await openDesktopAs(deps, 2);
      assert.match(appMessages(messages)[0] ?? '', /last signed in to another account\. Sign out there and sign in as bob@example\.com\./);
    } finally {
      restore();
    }
  });

  test('Remote Control starts in a terminal for that account, through the project-account starter', async () => {
    const { deps, calls, restore } = fixture('1.5.0');
    try {
      await startRemoteControlAs(deps, 2);
      assert.deepEqual(calls, ['rc 2']);
    } finally {
      restore();
    }
  });
});
