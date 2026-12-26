/**
 * `cswap login` from the extension, with a stand-in cswap: the task it runs and how it ends are
 * checked, but no sign-in runs (the stand-in program only fails at once).
 */
import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as vscode from 'vscode';
import { parseCliVersion } from '../../src/core/cli/version';
import type { Account } from '../../src/core/model/types';
import { notSignedInText, SIGN_IN_TASK_TYPE, SignInRunner, type SignInDependencies } from '../../src/vscode/signIn';

/** Lists a file's attributes; the exit code is 0 whatever it is given, as when cswap stored nothing. */
const STAND_IN_OK = process.platform === 'win32' ? 'C:\\Windows\\System32\\attrib.exe' : '/usr/bin/true';

/** A harmless program that fails at once when given arguments it does not know. */
const STAND_IN = process.platform === 'win32' ? 'C:\\Windows\\System32\\whoami.exe' : '/usr/bin/false';

const closeTerminals = () => vscode.window.terminals.filter((terminal) => terminal.name.startsWith('Cswap: sign in')).forEach((terminal) => terminal.dispose());

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until the end of a sign-in is logged, and what is said of it has been said. */
async function ended(log: readonly string[]): Promise<void> {
  for (let tries = 0; tries < 100 && log.length === 0; tries++) {
    await pause(100);
  }
  await pause(50);
}

/**
 * The sign-in's own messages. The extension itself runs in the same host on the machine's real
 * accounts, so its other notices (a login expiring soon, for one) can arrive while the stub listens.
 */
function signInMessages(messages: readonly string[]): string[] {
  return messages.filter((message) => /^(Signing in from Cswap Manager|Added .* to cswap\.|Signed in to .* again|.* is not signed in to again yet|.* is already in cswap|No account was added|The accounts could not be read|That account is no longer listed)/.test(message));
}

interface Accounts {
  readonly before: readonly Account[];
  /** The list read after the sign-in; that read fails without one. */
  readonly after?: readonly Account[];
  /** The read before the sign-in never comes back. */
  readonly stuck?: boolean;
  /** The read after the sign-in gives something no list is. */
  readonly broken?: boolean;
}

const NO_ACCOUNTS: Accounts = { before: [] };

function runner(version: string, { before, after, stuck, broken }: Accounts = NO_ACCOUNTS, program = STAND_IN, answer?: string) {
  const window = vscode.window as unknown as Record<'showInformationMessage' | 'showWarningMessage', (...args: unknown[]) => Thenable<unknown>>;
  const originals = { info: window.showInformationMessage, warning: window.showWarningMessage };
  const messages: string[] = [];
  let refreshes = 0;
  const log: string[] = [];
  window.showInformationMessage = (message: unknown, ...buttons: unknown[]) => {
    messages.push(String(message));
    return Promise.resolve(buttons.find((button) => button === answer));
  };
  window.showWarningMessage = window.showInformationMessage;
  const deps: SignInDependencies = {
    resolver: { resolve: () => Promise.resolve({ ok: true, path: program, source: 'setting' }) },
    // The first read comes before the sign-in. Without `after` no read works, and the list shown stands in for the first.
    refreshService: {
      getState: () => ({ refreshing: false, snapshot: { accounts: refreshes > 1 ? (after ?? before) : before, active: {} } }),
      refresh: () => {
        refreshes++;
        if (stuck === true && refreshes === 1) {
          return new Promise(() => undefined);
        }
        if (broken === true && refreshes === 2) {
          return Promise.resolve({ ok: true, snapshot: {} });
        }
        return Promise.resolve(after === undefined ? { ok: false } : { ok: true, snapshot: { accounts: refreshes === 1 ? before : after, active: {} } });
      },
    },
    cswapVersion: () => Promise.resolve(parseCliVersion(`cswap ${version}`)),
    homeDir: os.homedir(),
    logger: { info: (line: string) => log.push(line) },
    // The way to sign in is answered here; the picker is not part of what is tested.
    chooseSignIn: () => Promise.resolve({ method: 'link' }),
  } as unknown as SignInDependencies;
  const created = new SignInRunner(deps);
  return {
    runner: created,
    messages,
    log,
    refreshes: () => refreshes,
    restore: () => {
      window.showInformationMessage = originals.info;
      window.showWarningMessage = originals.warning;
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
      // The list is read again; cswap's refusal is in the terminal only, so it is said here too.
      assert.ok(refreshes() >= 1);
      assert.deepEqual(signInMessages(messages), [
        '#3 is not signed in to again yet. The terminal says why. If the browser signed in as another account, choose "Open a sign-in link myself" and open the link in a private window.',
      ]);
      terminal.dispose();
    } finally {
      restore();
    }
  });

  test('waits for the end of each sign-in made one after the other', async () => {
    const { runner: signIn, messages, log, restore } = runner('1.7.0');
    try {
      // The stand-in fails at once, so neither account is signed in; the second waits for the first.
      assert.equal(await signIn.signInAndWait(3, { name: '#3 a', index: 1, total: 2 }), 'refused');
      assert.equal(signIn.showRunning(), false);
      // Whoever waits for the end asks what next, so nothing is said twice; the log names no account.
      assert.deepEqual(signInMessages(messages), []);
      assert.deepEqual(log, ['sign-in (slot 3): refused (exit 1)']);
      assert.equal(await signIn.signInAndWait(5, { name: '#5 b', index: 2, total: 2 }), 'refused');
      closeTerminals();
    } finally {
      restore();
    }
  });

  const ann: Account = { slot: 1, email: 'ann@example.com' };
  const NOT_ADDED = /^No account was added\. The terminal says why\. If the browser signed in as an account you already use, choose/;
  const nothingStored: ReadonlyArray<{ name: string; accounts: Accounts; program: string; slot?: number; log: string; said: RegExp | undefined }> = [
    // cswap keeps the login of the account Claude Code is using, stores nothing and exits 0.
    { name: 'a new sign-in that stored nothing', accounts: { before: [ann], after: [ann] }, program: STAND_IN_OK, log: 'new account): unchanged (exit 0)', said: NOT_ADDED },
    // Another address than the one pre-filled.
    { name: 'a new sign-in cswap refused', accounts: { before: [ann], after: [ann] }, program: STAND_IN, log: 'new account): refused (exit 1)', said: NOT_ADDED },
    { name: 'accounts that cannot be read afterwards', accounts: { before: [ann] }, program: STAND_IN_OK, slot: 1, log: 'slot 1): unconfirmed (exit 0)', said: /^The accounts could not be read after the sign-in/ },
    { name: 'a cancelled sign-in to a stored account, which says nothing', accounts: { before: [ann], after: [ann] }, program: STAND_IN_OK, slot: 1, log: 'slot 1): unchanged (exit 0)', said: undefined },
  ];
  for (const { name, accounts, program, slot, log: logged, said: expected } of nothingStored) {
    test(`after ${name}`, async () => {
      const { runner: signIn, messages, log, restore } = runner('1.7.0', accounts, program);
      try {
        await signIn.start(slot);
        await ended(log);
        assert.deepEqual(log, [`sign-in (${logged}`]);
        const said = signInMessages(messages);
        assert.equal(said.length, expected === undefined ? 0 : 1);
        assert.match(said[0] ?? '', expected ?? /^$/);
        closeTerminals();
      } finally {
        restore();
      }
    });
  }

  test('does not send anyone to the terminal for a sign-in they stopped themselves', () => {
    assert.match(notSignedInText('refused', '#3'), /The terminal says why\./);
    assert.match(notSignedInText('notSignedIn', '#3'), /^#3 is not signed in to again yet\. If the browser signed in as another account/);
  });

  test('"Try again" says so when the account has been removed meanwhile, and starts nothing', async () => {
    const { runner: signIn, messages, log, restore } = runner('1.7.0', { before: [ann], after: [] }, STAND_IN, 'Try again');
    try {
      await signIn.start(1);
      await ended(log);
      assert.deepEqual(log, ['sign-in (slot 1): refused (exit 1)']);
      assert.equal(signInMessages(messages)[1], 'That account is no longer listed by cswap. Refresh and try again.');
      assert.equal(signIn.showRunning(), false);
      closeTerminals();
    } finally {
      restore();
    }
  });

  test('can be started again after an end that could not be worked out', async () => {
    const { runner: signIn, log, restore } = runner('1.7.0', { before: [ann], after: [ann], broken: true }, STAND_IN_OK);
    try {
      assert.equal(await signIn.signInAndWait(1, { name: '#1', index: 1, total: 1 }), 'unconfirmed');
      assert.equal(signIn.showRunning(), false);
      assert.deepEqual(log, ['sign-in (slot 1): unconfirmed (exit 0)']);
      closeTerminals();
    } finally {
      restore();
    }
  });

  test('starts from the accounts shown when reading them again takes too long', async () => {
    const { runner: signIn, log, restore } = runner('1.7.0', { before: [ann], after: [ann], stuck: true }, STAND_IN_OK);
    try {
      await signIn.start(1);
      await ended(log);
      assert.deepEqual(log, ['sign-in (slot 1): unchanged (exit 0)']);
      closeTerminals();
    } finally {
      restore();
    }
  });

  test('a new sign-in that renewed a stored account says which one, and that none was added', async () => {
    const day = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const expired: Account = { slot: 2, email: 'bob@example.com', loginExpiresAt: day(-12) };
    const { runner: signIn, messages, log, restore } = runner(
      '1.7.0',
      {
        before: [{ slot: 1, email: 'ann@example.com', loginExpiresAt: day(3) }, expired],
        after: [{ slot: 1, email: 'ann@example.com', loginExpiresAt: day(30) }, expired],
      },
      STAND_IN_OK,
    );
    try {
      await signIn.start();
      await ended(log);
      assert.deepEqual(log, ['sign-in (new account): signedIn (exit 0)']);
      const said = signInMessages(messages);
      assert.equal(said.length, 1);
      assert.match(said[0] ?? '', /^#1.* is already in cswap: its login was renewed and no account was added\./);
      closeTerminals();
    } finally {
      restore();
    }
  });
});
