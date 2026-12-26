import * as vscode from 'vscode';
import type { CachedExecutableResolver } from '../core/cli/executableResolver';
import { isPrefillEmail, signInArgs, type SignInMethod } from '../core/cli/cswapCli';
import { supportsSignIn, type CswapVersionProvider } from '../core/cli/version';
import type { Account, AccountsSnapshot } from '../core/model/types';
import { needsSignIn } from '../core/model/accountPolicy';
import { accountAt } from '../core/model/reconcile';
import { slotLabel } from '../core/presentation/accountTree';
import { accountKey } from '../core/presentation/notifications';
import { accountsToSignIn } from '../core/presentation/readiness';
import { noticeText } from '../core/security/redact';
import type { RefreshService } from '../core/service/refreshService';
import { offerCswapUpdate } from './accountApps';
import type { Logger } from './logger';
import { t } from './presentation';
import { askWithBack, BACK, pickOne } from './quickPick';
import { createGuardedTerminal, GUARDED_ENV } from './terminals';

export interface SignInDependencies {
  readonly resolver: Pick<CachedExecutableResolver, 'resolve'>;
  readonly refreshService: Pick<RefreshService, 'getState' | 'refresh'>;
  /** The installed cswap's version, when it can be read. */
  readonly cswapVersion: CswapVersionProvider;
  readonly homeDir: string;
  /** Gets how each sign-in ended: the slot and the outcome, never whose account it is. */
  readonly logger?: Pick<Logger, 'info'>;
  /** Remembers the way of signing in last used, which the next sign-in offers first. */
  readonly memento?: vscode.Memento;
  /** How to sign in; asked with a picker when absent (tests answer here). */
  readonly chooseSignIn?: (slot: number | undefined) => Promise<SignInChoice | undefined>;
}

/** Where a sign-in stands among several made one after the other. */
export interface SignInStep {
  /** The account by name, so the right one is picked in the browser. */
  readonly name: string;
  readonly index: number;
  readonly total: number;
}

/**
 * How a sign-in ended:
 * - `signedIn`: cswap holds the new login;
 * - `refused`: cswap ended with an error, such as a browser signed in as another account;
 * - `unchanged`: cswap ended normally and stored nothing. It was cancelled or, for a new account, the
 *   browser signed in as the one Claude Code is using, whose login cswap keeps;
 * - `unconfirmed`: cswap ended normally, but the accounts could not be read again;
 * - `notSignedIn`: the person stopped it;
 * - `notStarted`: nothing ran (the picker was closed, cswap is too old or was not found, or another
 *   sign-in is under way).
 */
export type SignInEnd = 'signedIn' | 'refused' | 'unchanged' | 'unconfirmed' | 'notSignedIn' | 'notStarted';

/** cswap's exit code when it gives a reason; a sign-in stopped with Ctrl+C ends with 0 or 130. */
const REFUSED_EXIT_CODE = 1;

/** How long a chosen way of signing in waits for the accounts to be read before the terminal opens. */
const READ_BEFORE_WAIT_MS = 3_000;

const linkMethodLabel = () => t('Open a sign-in link myself');

/**
 * What to say of a sign-in that is not known to have worked; without `label` it was to add an account.
 * The usual cause is a browser already signed in to claude.ai as another account, which cswap says in
 * its terminal only.
 */
export function notSignedInText(end: SignInEnd, label: string | undefined): string {
  if (end === 'unconfirmed') {
    return t('The accounts could not be read after the sign-in, so it is not known whether it worked.');
  }
  // cswap says nothing when the person stops it, and in Restricted Mode its terminal closes with it.
  const saysWhy = end !== 'notSignedIn' && vscode.workspace.isTrusted;
  return noticeText(
    [
      label === undefined ? t('No account was added.') : t('{0} is not signed in to again yet.', label),
      ...(saysWhy ? [t('The terminal says why.')] : []),
      label === undefined
        ? t('If the browser signed in as an account you already use, choose "{0}" and open the link in a private window.', linkMethodLabel())
        : t('If the browser signed in as another account, choose "{0}" and open the link in a private window.', linkMethodLabel()),
    ].join(' '),
  );
}

/** A button that signs in the first account that needs it, if there is one. */
function signInExpiredButton(snapshot: AccountsSnapshot | undefined): { readonly title: string; readonly slot: number } | undefined {
  const [first] = snapshot === undefined ? [] : accountsToSignIn(snapshot, Date.now());
  return first === undefined ? undefined : { title: t('Sign in to slot {0} again', first.slot), slot: first.slot };
}

/** How a sign-in goes: cswap 1.3's `--browser`/`--sso`, and for a new account an address to pre-fill. */
export interface SignInChoice {
  readonly method: SignInMethod;
  readonly email?: string;
}

const METHOD_KEY = 'cswapManager.signInMethod';

/** The task type of a sign-in; tasks of other types are not this runner's. */
export const SIGN_IN_TASK_TYPE = 'cswapManager.signIn';

interface Run {
  /** The terminal's name, by which it is brought to the front. */
  readonly name: string;
  readonly ended: Promise<SignInEnd>;
}

function sameAccount(a: Account, b: Account): boolean {
  return a.slot === b.slot && a.email?.toLowerCase() === b.email?.toLowerCase() && a.organizationUuid === b.organizationUuid;
}

function signInTitle(slot: number | undefined, step: SignInStep | undefined): string {
  if (slot === undefined) {
    return t('Sign in to another account');
  }
  if (step === undefined) {
    return t('Sign in to slot {0} again', slot);
  }
  return step.total === 1 ? t('Sign in to {0} again', step.name) : t('Sign in to {0} again ({1} of {2})', step.name, step.index, step.total);
}

/**
 * The slot's account holds a different login now: a new expiry (cswap's `loginExpiresAt` is the
 * stored refresh token's own expiry, which only a new login changes; older logins have none), or it
 * needed a new sign-in and no longer does.
 */
function signedInAgain(before: Account | undefined, after: Account | undefined): boolean {
  if (before === undefined || after === undefined || !sameAccount(before, after)) {
    return false;
  }
  const now = Date.now();
  return after.loginExpiresAt !== before.loginExpiresAt || (needsSignIn(before, now) && !needsSignIn(after, now));
}

/**
 * **Sign in** with `cswap login` (cswap 1.3): an account is added, or a stored one signed in again,
 * without touching the login Claude Code uses. The sign-in needs the person in a real terminal (a
 * link to open in a browser where the right account can sign in, and a code to paste back).
 *
 * cswap runs as a task with a `ProcessExecution`: started directly by its full path, without a shell,
 * from the home folder, in a real terminal; and unlike a terminal whose own program ends, which VS
 * Code closes with its output at once, a task's terminal stays open ("press any key to close") with
 * what cswap said last. Its end reports the exit code. A Restricted Mode window cannot run tasks, so
 * there cswap is the terminal's own program and its last words close with it. Either way the list is
 * read again at the end and a success announced, with the button to switch to an added account.
 */
export class SignInRunner implements vscode.Disposable {
  private run: Run | undefined;
  private starting = false;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(private readonly deps: SignInDependencies) {}

  dispose(): void {
    vscode.Disposable.from(...this.subscriptions).dispose();
  }

  /** Whether the installed cswap has `cswap login`. */
  async available(): Promise<boolean> {
    return supportsSignIn(await this.deps.cswapVersion(supportsSignIn));
  }

  /**
   * Signs in to a new account, or with `slot`, signs that stored account in again. Resolves once the
   * terminal is open. How it ended is said later, unless the person stopped it.
   */
  async start(slot?: number): Promise<void> {
    const run = await this.begin(slot);
    void run?.ended.then((end) => this.reportNotSignedIn(end, slot));
  }

  private async reportNotSignedIn(end: SignInEnd, slot: number | undefined): Promise<void> {
    // A stored account's sign-in that ends normally without a new login was cancelled.
    if (end === 'signedIn' || end === 'notSignedIn' || (end === 'unchanged' && slot !== undefined)) {
      return;
    }
    const { snapshot } = this.deps.refreshService.getState();
    const account = slot === undefined ? undefined : accountAt(snapshot, slot);
    const text = notSignedInText(end, slot === undefined ? undefined : account === undefined ? `#${slot}` : slotLabel(account, t));
    if (end === 'unconfirmed') {
      const refresh = t('Refresh');
      if ((await vscode.window.showWarningMessage(text, refresh)) === refresh) {
        void vscode.commands.executeCommand('cswapManager.refresh');
      }
      return;
    }
    const again = t('Try again');
    const expired = slot === undefined ? signInExpiredButton(snapshot) : undefined;
    const buttons = [again, ...(expired === undefined ? [] : [expired.title])];
    const choice = await (end === 'unchanged' ? vscode.window.showInformationMessage(text, ...buttons) : vscode.window.showWarningMessage(text, ...buttons));
    if (choice === again) {
      await this.startAgain(slot, account);
    } else if (expired !== undefined && choice === expired.title) {
      await this.start(expired.slot);
    }
  }

  /** The same sign-in once more; the account can have moved to another slot since. */
  private async startAgain(slot: number | undefined, account: Account | undefined): Promise<void> {
    if (slot === undefined) {
      await this.start();
      return;
    }
    const listed = this.deps.refreshService.getState().snapshot?.accounts ?? [];
    const now = account === undefined ? undefined : listed.find((candidate) => accountKey(candidate) === accountKey(account));
    if (now === undefined) {
      void vscode.window.showWarningMessage(t('That account is no longer listed by cswap. Refresh and try again.'));
      return;
    }
    await this.start(now.slot);
  }

  /** Signs a stored account in again and waits until that sign-in has ended. */
  async signInAndWait(slot: number, step: SignInStep): Promise<SignInEnd> {
    const run = await this.begin(slot, step);
    return run === undefined ? 'notStarted' : run.ended;
  }

  /** Brings the terminal of the sign-in under way to the front; false when none is. */
  showRunning(): boolean {
    const name = this.run?.name;
    vscode.window.terminals.find((terminal) => terminal.name === name)?.show();
    return name !== undefined;
  }

  /** Resolves once the terminal is open, with the run in it; undefined when nothing was started. */
  private async begin(slot: number | undefined, step?: SignInStep): Promise<Run | undefined> {
    // cswap runs one sign-in at a time; show the one under way.
    if (this.showRunning() || this.starting) {
      return undefined;
    }
    this.starting = true;
    try {
      return await this.open(slot, step);
    } finally {
      this.starting = false;
    }
  }

  private async open(slot: number | undefined, step: SignInStep | undefined): Promise<Run | undefined> {
    const version = await this.deps.cswapVersion(supportsSignIn);
    if (!supportsSignIn(version)) {
      await offerCswapUpdate(t('Signing in from Cswap Manager needs cswap 1.3 or newer (installed: {0}).', version?.text ?? t('unknown')));
      return undefined;
    }
    const resolution = await this.deps.resolver.resolve();
    if (!resolution.ok) {
      void vscode.window.showErrorMessage(t('The cswap executable was not found. Check the cswap path in Cswap Settings.'));
      return undefined;
    }
    // Read while the person chooses: a login renewed elsewhere since the list was read is not this one's doing.
    const reading = this.accountsNow();
    const choice = await (this.deps.chooseSignIn ?? ((target) => this.askHow(target, step)))(slot);
    const args = choice === undefined ? undefined : signInArgs(slot, choice);
    if (args === undefined) {
      return undefined;
    }
    const before = await this.soonOrShown(reading);
    const name = slot === undefined ? t('Cswap: sign in') : t('Cswap: sign in to slot {0}', slot);
    let settle: (end: SignInEnd | Promise<SignInEnd>) => void = () => undefined;
    const run: Run = { name, ended: new Promise((resolve) => (settle = resolve)) };
    // Under way until the accounts have been read again: a new round started before that would ask
    // for the account just signed in to.
    const ended = (exitCode: number | undefined) => {
      const finished = exitCode === undefined ? Promise.resolve<SignInEnd>('notSignedIn') : this.finish(slot, before, exitCode);
      settle(
        finished.catch((): SignInEnd => 'unconfirmed').then((end) => {
          if (this.run === run) {
            this.run = undefined;
          }
          this.deps.logger?.info(`sign-in (${slot === undefined ? 'new account' : `slot ${slot}`}): ${end} (exit ${exitCode ?? 'none'})`);
          return end;
        }),
      );
    };
    this.run = run;
    try {
      if (vscode.workspace.isTrusted) {
        await this.startTask(name, resolution.path, args, ended);
      } else {
        this.startTerminal(name, resolution.path, args, ended);
      }
    } catch (error) {
      this.run = undefined;
      throw error;
    }
    return run;
  }

  /**
   * The way to sign in, the last one used first; for a new account then an address to pre-fill
   * (optional). Undefined when the person closed the picker.
   */
  private async askHow(slot: number | undefined, step: SignInStep | undefined): Promise<SignInChoice | undefined> {
    const last = this.deps.memento?.get<string>(METHOD_KEY);
    for (;;) {
      const picked = await pickOne<vscode.QuickPickItem & { readonly method: SignInMethod }>(
        [
          {
            label: `$(link-external) ${linkMethodLabel()}`,
            detail: t('cswap prints a link: open it in the browser or profile where that account is signed in, then paste the code it shows into the terminal. Works for any account.'),
            method: 'link',
          },
          {
            label: `$(browser) ${t('In the default browser')}`,
            detail: t('The default browser opens and signs in the account it is logged in to claude.ai with. No code to paste.'),
            method: 'browser',
          },
          {
            label: `$(organization) ${t('Single sign-on (SSO)')}`,
            detail: t("For an organization's account that signs in through the organization's own login."),
            method: 'sso',
          },
        ],
        {
          title: signInTitle(slot, step),
          placeholder: t('How do you want to sign in?'),
          isActive: (item) => item.method === (last ?? 'link'),
        },
      );
      if (picked === undefined) {
        return undefined;
      }
      void this.deps.memento?.update(METHOD_KEY, picked.method);
      if (slot !== undefined) {
        return { method: picked.method };
      }
      const email = await askWithBack({
        title: t('Sign in to another account'),
        prompt: t('Email of the account to add, to pre-fill the sign-in page (optional). cswap then stores the account only if it signs in with this address. Press Enter to skip.'),
        value: '',
        validate: (input) => (input.trim() === '' || isPrefillEmail(input.trim()) ? undefined : t('Enter an email address, or leave it empty.')),
      });
      if (email === undefined) {
        return undefined;
      }
      if (email !== BACK) {
        return email.trim() === '' ? { method: picked.method } : { method: picked.method, email: email.trim() };
      }
    }
  }

  /** cswap as a task: its terminal stays open with cswap's output after it ends. */
  private async startTask(name: string, program: string, args: readonly string[], ended: (exitCode: number | undefined) => void): Promise<void> {
    const task = new vscode.Task(
      { type: SIGN_IN_TASK_TYPE },
      vscode.TaskScope.Global,
      name,
      'Cswap',
      new vscode.ProcessExecution(program, [...args], { cwd: this.deps.homeDir, env: { ...GUARDED_ENV } }),
    );
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, focus: true, panel: vscode.TaskPanelKind.Dedicated, clear: true, showReuseMessage: true };
    // Matched by type and name, not by the execution object: a quick end can arrive before
    // executeTask returns it, and one sign-in runs at a time. The name tells the end of the sign-in
    // before this one (another slot's) apart, when they are made one after the other.
    const ours = (execution: vscode.TaskExecution) => execution.task.definition.type === SIGN_IN_TASK_TYPE && execution.task.name === name;
    let processEnded = false;
    const listeners = [
      vscode.tasks.onDidEndTaskProcess((event) => {
        if (ours(event.execution)) {
          processEnded = true;
          ended(event.exitCode);
        }
      }),
      vscode.tasks.onDidEndTask((event) => {
        if (ours(event.execution)) {
          vscode.Disposable.from(...listeners).dispose();
          if (!processEnded) {
            // Stopped before its process ran or reported an end.
            ended(undefined);
          }
        }
      }),
    ];
    this.subscriptions.push(...listeners);
    try {
      await vscode.tasks.executeTask(task);
    } catch (error) {
      vscode.Disposable.from(...listeners).dispose();
      throw error;
    }
  }

  /** cswap as the terminal's own program (Restricted Mode): the terminal closes when cswap ends. */
  private startTerminal(name: string, program: string, args: readonly string[], ended: (exitCode: number | undefined) => void): void {
    const terminal = createGuardedTerminal({ name, cwd: this.deps.homeDir, shellPath: program, shellArgs: [...args], iconPath: new vscode.ThemeIcon('sign-in') });
    const listener = vscode.window.onDidCloseTerminal((closed) => {
      if (closed === terminal) {
        listener.dispose();
        // Closed by the person (or VS Code) before cswap ended: it was stopped there.
        ended(closed.exitStatus?.reason === vscode.TerminalExitReason.Process ? closed.exitStatus.code : undefined);
      }
    });
    this.subscriptions.push(listener);
    terminal.show();
  }

  /** The accounts read again; undefined when that failed. */
  private async readAccounts(): Promise<AccountsSnapshot | undefined> {
    const read = await this.deps.refreshService.refresh({ requireFresh: true }).catch(() => undefined);
    return read?.ok === true ? read.snapshot : undefined;
  }

  /** The accounts as they are before the sign-in; those shown when they cannot be read now. */
  private async accountsNow(): Promise<readonly Account[] | undefined> {
    return ((await this.readAccounts()) ?? this.deps.refreshService.getState().snapshot)?.accounts;
  }

  /** What `reading` gives, or the accounts shown when it takes too long: nothing on screen says that it is awaited. */
  private async soonOrShown(reading: Promise<readonly Account[] | undefined>): Promise<readonly Account[] | undefined> {
    const shown = this.deps.refreshService.getState().snapshot?.accounts;
    if (shown === undefined) {
      return reading;
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<readonly Account[]>((resolve) => (timer = setTimeout(() => resolve(shown), READ_BEFORE_WAIT_MS)));
    return Promise.race([reading, late]).finally(() => clearTimeout(timer));
  }

  /**
   * After cswap ended: what changed is announced. Whether an account was signed in to, only the accounts
   * say: cswap also exits 0 when it stored nothing.
   */
  private async finish(slot: number | undefined, before: readonly Account[] | undefined, exitCode: number): Promise<SignInEnd> {
    const after = await this.readAccounts();
    const known = after !== undefined && before !== undefined;
    if (known) {
      const signedIn =
        slot === undefined
          ? this.reportAdded(before, after) || (exitCode === 0 && this.reportRenewed(before, after))
          : this.reportSignedInAgain(before, slot, after);
      if (signedIn) {
        return 'signedIn';
      }
    }
    if (exitCode === 0) {
      return known ? 'unchanged' : 'unconfirmed';
    }
    return exitCode === REFUSED_EXIT_CODE ? 'refused' : 'notSignedIn';
  }

  private reportAdded(before: readonly Account[], snapshot: AccountsSnapshot): boolean {
    const added = snapshot.accounts.find((account) => !before.some((earlier) => sameAccount(earlier, account)));
    if (added === undefined) {
      return false;
    }
    const use = t('Switch to It');
    void vscode.window
      .showInformationMessage(noticeText(t('Added {0} to cswap. Claude Code stays on its current account.', slotLabel(added, t))), use)
      .then((choice) => {
        if (choice === use) {
          void vscode.commands.executeCommand('cswapManager.switchToAccount', { slot: added.slot });
        }
      });
    return true;
  }

  /**
   * A sign-in to a new account that turned out to be one already stored, and not the one Claude Code is
   * using: cswap renews its login and adds nothing. It happens when the browser is signed in as it.
   */
  private reportRenewed(before: readonly Account[], snapshot: AccountsSnapshot): boolean {
    const renewed = snapshot.accounts.find((account) => signedInAgain(before.find((earlier) => earlier.slot === account.slot), account));
    if (renewed === undefined) {
      return false;
    }
    const text = t(
      '{0} is already in cswap: its login was renewed and no account was added. To sign in to another account, choose "{1}" and open the link in a private window.',
      slotLabel(renewed, t),
      linkMethodLabel(),
    );
    const expired = signInExpiredButton(snapshot);
    void vscode.window.showWarningMessage(noticeText(text), ...(expired === undefined ? [] : [expired.title])).then((choice) => {
      if (expired !== undefined && choice === expired.title) {
        void this.start(expired.slot);
      }
    });
    return true;
  }

  private reportSignedInAgain(before: readonly Account[], slot: number, snapshot: AccountsSnapshot): boolean {
    const after = accountAt(snapshot, slot);
    if (after === undefined || !signedInAgain(before.find((account) => account.slot === slot), after)) {
      return false;
    }
    void vscode.window.showInformationMessage(noticeText(t('Signed in to {0} again: cswap stores the new login.', slotLabel(after, t))));
    return true;
  }
}
