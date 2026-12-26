import * as vscode from 'vscode';
import type { Account, AccountsSnapshot } from '../core/model/types';
import { slotLabel } from '../core/presentation/accountTree';
import { accountKey, keptMutes, readAccountKeys, readSignInReminder, rememberSignInReminder, signInReminderDue } from '../core/presentation/notifications';
import { accountsToSignIn } from '../core/presentation/readiness';
import { sanitizeLabel, noticeText } from '../core/security/redact';
import type { RefreshService } from '../core/service/refreshService';
import type { ExtensionConfiguration } from './configuration';
import { t } from './presentation';
import { BACK, pickMany } from './quickPick';
import { notSignedInText, type SignInEnd, type SignInRunner } from './signIn';

/** The last reminder shown (account keys, no emails). */
const LAST_KEY = 'cswapManager.signInReminder.last';
/** The accounts the user left out of the reminders (account keys, no emails). */
const MUTED_KEY = 'cswapManager.signInReminder.muted';

export interface SignInRemindersDependencies {
  readonly memento: vscode.Memento;
  readonly refreshService: Pick<RefreshService, 'getState'>;
  readonly configuration: Pick<ExtensionConfiguration, 'notifyLoginExpiry'>;
  readonly signIn: Pick<SignInRunner, 'available' | 'showRunning' | 'signInAndWait'>;
}

/** Account data cannot add icons or links to a message. */
const shownLabel = (account: Account) => noticeText(slotLabel(account, t));

/**
 * The accounts that cannot be used until they are signed in to again: a daily reminder, the status
 * bar item, and signing in to all of them one after the other. An account left signed out on purpose
 * can be left out of the reminders; it is reminded about again after its next sign-in.
 */
export class SignInReminders implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  /** The accounts reminded about have changed by a choice made here. */
  readonly onDidChange = this.changed.event;
  /** The latest round of sign-ins; an earlier one still waiting for an answer then ends. */
  private round = 0;

  constructor(private readonly deps: SignInRemindersDependencies) {}

  dispose(): void {
    this.changed.dispose();
  }

  /** The accounts to remind about, on the status bar and once a day: all that need signing in again but those left out. */
  accounts(): Account[] {
    const muted = this.muted();
    return this.needed().filter((account) => !muted.includes(accountKey(account)));
  }

  /** Every account that needs signing in again, and which of them the reminders leave out. */
  choices(): { readonly needed: Account[]; readonly muted: Account[] } {
    const needed = this.needed();
    const muted = this.muted();
    return { needed, muted: needed.filter((account) => muted.includes(accountKey(account))) };
  }

  /** After a refresh in the window in front: reminds once a day, and at once of a further account. */
  onRefresh(snapshot: AccountsSnapshot, now: number): void {
    this.forgetSignedIn(snapshot, now);
    if (!this.deps.configuration.notifyLoginExpiry()) {
      return;
    }
    const accounts = this.accounts();
    const last = readSignInReminder(this.deps.memento.get<unknown>(LAST_KEY));
    if (!signInReminderDue(accounts, last, now)) {
      return;
    }
    void this.store(LAST_KEY, rememberSignInReminder(accounts, last, now));
    void this.remind(accounts);
  }

  /**
   * Signs the accounts in again one after the other, asking how for each: the pause in which the
   * right account can be opened in the browser. Closing that question ends the round.
   */
  async signInAll(): Promise<void> {
    if (this.deps.signIn.showRunning()) {
      return;
    }
    const reminded = this.accounts();
    const accounts = reminded.length > 0 ? reminded : this.needed();
    if (accounts.length === 0) {
      void vscode.window.showInformationMessage(t('No account needs signing in again.'));
      return;
    }
    const round = ++this.round;
    for (let index = 0; index < accounts.length; ) {
      // As the list is now: an account can have moved to another slot, or be signed in meanwhile.
      const account = this.needed().find((candidate) => accountKey(candidate) === accountKey(accounts[index] as Account));
      if (account === undefined) {
        index++;
        continue;
      }
      const end = await this.deps.signIn.signInAndWait(account.slot, { name: slotLabel(account, t), index: index + 1, total: accounts.length });
      if (end === 'notStarted' || round !== this.round) {
        return;
      }
      const next = end === 'signedIn' ? 'next' : await this.askAfterFailure(account, end, index + 1 < accounts.length);
      if (next === undefined || round !== this.round) {
        return;
      }
      if (next === 'next') {
        index++;
      }
    }
  }

  /** A checkbox per account that needs signing in again; BACK or undefined when nothing was chosen. */
  async chooseReminded(back = false): Promise<typeof BACK | 'saved' | undefined> {
    const { needed, muted } = this.choices();
    const picked = await pickMany(
      needed.map((account) => ({ label: sanitizeLabel(slotLabel(account, t)), account })),
      {
        title: t('Accounts to remind about'),
        placeholder: t('Untick an account you leave signed out on purpose. It is reminded about again after its next sign-in.'),
        isSelected: (item) => !muted.includes(item.account),
        back,
      },
    );
    if (picked === undefined || picked === BACK) {
      return picked;
    }
    await this.mute(needed.filter((account) => !picked.some((item) => item.account === account)), needed);
    return 'saved';
  }

  private needed(now = Date.now()): Account[] {
    const snapshot = this.deps.refreshService.getState().snapshot;
    return snapshot === undefined ? [] : accountsToSignIn(snapshot, now);
  }

  private muted(): string[] {
    return readAccountKeys(this.deps.memento.get<unknown>(MUTED_KEY));
  }

  /** Leaves exactly `accounts` of the `shown` ones out; accounts not shown keep their choice. */
  private async mute(accounts: readonly Account[], shown: readonly Account[]): Promise<void> {
    const asked = new Set(shown.map(accountKey));
    await this.store(MUTED_KEY, [...this.muted().filter((key) => !asked.has(key)), ...accounts.map(accountKey)]);
    this.changed.fire();
  }

  private forgetSignedIn(snapshot: AccountsSnapshot, now: number): void {
    const muted = this.muted();
    const kept = keptMutes(muted, snapshot, now);
    if (kept.length !== muted.length) {
      void this.store(MUTED_KEY, kept);
    }
  }

  private async store(key: string, value: unknown): Promise<void> {
    await this.deps.memento.update(key, value).then(undefined, () => undefined);
  }

  private async remind(accounts: readonly Account[]): Promise<void> {
    const [first] = accounts;
    if (first === undefined) {
      return;
    }
    const single = accounts.length === 1;
    const names = accounts.map(shownLabel).join(', ');
    // Before cswap 1.3 the way back is /login in Claude Code; the button then offers the cswap update.
    const canSignIn = await this.deps.signIn.available();
    const text = single
      ? canSignIn
        ? t('{0} cannot be used until it is signed in to again. Signing in again does not switch accounts.', names)
        : t('{0} cannot be used until it is signed in to again. Log in to it with /login in Claude Code; the extension then stores the new login.', names)
      : canSignIn
        ? t('{0} accounts cannot be used until they are signed in to again: {1}. Signing in again does not switch accounts.', accounts.length, names)
        : t('{0} accounts cannot be used until they are signed in to again: {1}. Log in to each with /login in Claude Code; the extension then stores the new logins.', accounts.length, names);
    const again = t('Sign In Again');
    const quiet = single ? t('Stop Reminding') : t('Choose Reminders…');
    const choice = await vscode.window.showWarningMessage(text, again, quiet);
    if (choice === again) {
      await this.signInAll();
    } else if (choice === quiet) {
      await (single ? this.mute([first], [first]) : this.chooseReminded());
    }
  }

  private async askAfterFailure(account: Account, end: SignInEnd, more: boolean): Promise<'again' | 'next' | undefined> {
    const again = t('Try again');
    const next = t('Next account');
    const choice = await vscode.window.showWarningMessage(notSignedInText(end, slotLabel(account, t)), again, ...(more ? [next] : []));
    return choice === again ? 'again' : choice === next ? 'next' : undefined;
  }
}
