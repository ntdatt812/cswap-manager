/**
 * Starting Claude Code as an account whose login has expired: signing in is offered first, since
 * cswap 1.8 starts no session from such a login. A stand-in program runs instead of cswap.
 */
import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { ProjectAccounts, type ProjectAccountDependencies } from '../../src/vscode/projectAccounts';

const DAY = 86_400_000;
/** A harmless program that ends at once. */
const STAND_IN = process.platform === 'win32' ? 'C:\\Windows\\System32\\whoami.exe' : '/usr/bin/true';

suite('starting Claude Code as an account (stand-in cswap, extension host)', () => {
  const window = vscode.window as unknown as { showWarningMessage: (...args: unknown[]) => Thenable<unknown> };
  const original = window.showWarningMessage;
  let asked: unknown[][] = [];
  let opened: string[] = [];
  let listener: vscode.Disposable;

  setup(() => {
    asked = [];
    opened = [];
    listener = vscode.window.onDidOpenTerminal((terminal) => opened.push(terminal.name));
  });

  teardown(() => {
    window.showWarningMessage = original;
    listener.dispose();
    vscode.window.terminals.filter((terminal) => terminal.name.startsWith('Claude · #')).forEach((terminal) => terminal.dispose());
  });

  function accounts(answer: string | undefined): ProjectAccounts {
    window.showWarningMessage = (...args: unknown[]) => {
      asked.push(args);
      return Promise.resolve(answer);
    };
    const at = (days: number) => new Date(Date.now() + days * DAY).toISOString();
    return new ProjectAccounts({
      resolver: { resolve: () => Promise.resolve({ ok: true, path: STAND_IN, source: 'setting' }) },
      refreshService: {
        getState: () => ({
          refreshing: false,
          snapshot: {
            accounts: [
              { slot: 1, email: 'ann@example.com', loginExpiresAt: at(20) },
              { slot: 2, email: 'bob@example.com', loginExpiresAt: at(-2) },
            ],
          },
        }),
      },
      homeDir: os.homedir(),
    } as unknown as ProjectAccountDependencies);
  }

  const settled = () => new Promise((resolve) => setTimeout(resolve, 500));

  test('an expired login: signing in is offered and nothing starts', async () => {
    await accounts(undefined).openClaude(2);
    await settled();
    assert.equal(asked.length, 1);
    assert.match(String(asked[0]?.[0]), /^#2.* needs signing in again: its login has expired or is no longer valid\. Claude Code may not start with it\.$/);
    assert.deepEqual(asked[0]?.slice(1), ['Sign In Again', 'Start Anyway']);
    assert.deepEqual(opened.filter((name) => name.startsWith('Claude · ')), []);
  });

  test('"Start Anyway" starts it, and a working login is not asked about', async () => {
    await accounts('Start Anyway').openClaude(2);
    await accounts(undefined).openClaude(1);
    await settled();
    assert.equal(asked.length, 1);
    assert.equal(opened.filter((name) => name.startsWith('Claude · ')).length, 2);
  });
});
