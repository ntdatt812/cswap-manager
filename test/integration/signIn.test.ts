/**
 * `cswap login` from the extension, with a stand-in cswap: the task it runs and how it ends are
 * checked, but no sign-in runs (the stand-in program only fails at once).
 */
import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { parseCliVersion } from '../../src/core/cli/version';
import { SIGN_IN_TASK_TYPE, SignInRunner, type SignInDependencies } from '../../src/vscode/signIn';

/** A harmless program that fails at once when given arguments it does not know. */
const STAND_IN = process.platform === 'win32' ? 'C:\\Windows\\System32\\whoami.exe' : '/usr/bin/false';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The sign-in's own messages. The extension itself runs in the same host on the machine's real
 * accounts, so its other notices (a login expiring soon, for one) can arrive while the stub listens.
 */
function signInMessages(messages: readonly string[]): string[] {
  return messages.filter((message) => /^(Signing in from Cswap Manager|Added .* to cswap\.|Signed in to .* again)/.test(message));
}

function runner(version: string): { runner: SignInRunner; messages: string[]; refreshes: () => number; restore: () => void } {
  const window = vscode.window as unknown as { showInformationMessage: (...args: unknown[]) => Thenable<unknown> };
  const original = window.showInformationMessage;
  const messages: string[] = [];
  let refreshes = 0;
  window.showInformationMessage = (message: unknown) => {
    messages.push(String(message));
    return Promise.resolve(undefined);
  };
  const deps: SignInDependencies = {
    resolver: { resolve: () => Promise.resolve({ ok: true, path: STAND_IN, source: 'setting' }) },
    // A list is shown already, so nothing is read before the sign-in; the read after it fails.
    refreshService: {
      getState: () => ({ refreshing: false, snapshot: { accounts: [] } }),
      refresh: () => {
        refreshes++;
        return Promise.resolve({ ok: false });
      },
    },
    cswapVersion: () => Promise.resolve(parseCliVersion(`cswap ${version}`)),
    homeDir: os.homedir(),
    // The way to sign in is answered here; the picker is not part of what is tested.
    chooseSignIn: () => Promise.resolve({ method: 'link' }),
  } as unknown as SignInDependencies;
  const created = new SignInRunner(deps);
  return {
    runner: created,
    messages,
    refreshes: () => refreshes,
    restore: () => {
      window.showInformationMessage = original;
      created.dispose();
    },
  };
}

suite('cswap login (stand-in cswap, extension host)', () => {
  test('with cswap before 1.3 it offers the update and runs nothing', async () => {
    const { runner: signIn, messages, restore } = runner('1.2.0');
    let started = false;
    const listener = vscode.tasks.onDidStartTask(() => (started = true));
    try {
      await signIn.start(3);
      assert.deepEqual(signInMessages(messages), ['Signing in from Cswap Manager needs cswap 1.3 or newer (installed: 1.2.0).']);
      await pause(500);
      assert.equal(started, false);
    } finally {
      listener.dispose();
      restore();
    }
  });

  test('with cswap 1.3 it runs "login <slot>" as a task without a shell, which keeps its terminal open after cswap ends', async () => {
    const { runner: signIn, messages, refreshes, restore } = runner('1.3.0');
    const ended = new Promise<{ execution: vscode.TaskExecution; exitCode: number | undefined }>((resolve) => {
      const listener = vscode.tasks.onDidEndTaskProcess((event) => {
        if (event.execution.task.definition.type === SIGN_IN_TASK_TYPE) {
          listener.dispose();
          resolve({ execution: event.execution, exitCode: event.exitCode });
        }
      });
    });
    try {
      await signIn.start(3);
      const { execution, exitCode } = await ended;
      const process = execution.task.execution as vscode.ProcessExecution;
      assert.ok(process instanceof vscode.ProcessExecution, 'a process, not a shell command line');
      assert.equal(process.process, STAND_IN);
      assert.deepEqual(process.args, ['login', '3']);
      assert.equal(process.options?.cwd, os.homedir());
      assert.equal(execution.task.name, 'Cswap: sign in to slot 3');
      assert.notEqual(exitCode, 0, "the stand-in's failure is reported");
      // cswap's last words stay readable: the task's terminal is still open.
      await pause(1500);
      const terminal = vscode.window.terminals.find((candidate) => candidate.name === 'Cswap: sign in to slot 3');
      assert.ok(terminal, 'the terminal is still there');
      assert.equal(terminal.exitStatus, undefined);
      // The list is read again; with nothing new, nothing is announced (cswap said why in the terminal).
      assert.ok(refreshes() >= 1);
      assert.deepEqual(signInMessages(messages), []);
      terminal.dispose();
    } finally {
      restore();
    }
  });

  test('waits for the end of each sign-in made one after the other', async () => {
    const { runner: signIn, restore } = runner('1.7.0');
    try {
      // The stand-in fails at once, so neither account is signed in; the second waits for the first.
      assert.equal(await signIn.signInAndWait(3, { name: '#3 a', index: 1, total: 2 }), 'notSignedIn');
      assert.equal(signIn.showRunning(), false);
      assert.equal(await signIn.signInAndWait(5, { name: '#5 b', index: 2, total: 2 }), 'notSignedIn');
      for (const terminal of vscode.window.terminals.filter((candidate) => candidate.name.startsWith('Cswap: sign in to slot'))) {
        terminal.dispose();
      }
    } finally {
      restore();
    }
  });
});
