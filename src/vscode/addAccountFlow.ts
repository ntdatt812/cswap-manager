import * as vscode from 'vscode';
import { isSessionKey, isValidTokenEmail, tokenKind, type TokenKind } from '../core/cli/cswapCli';
import type { AccountsSnapshot } from '../core/model/types';
import { canSignInAgain, TOKEN_PLACEHOLDER_DOMAIN } from '../core/model/accountPolicy';
import { accountAt } from '../core/model/reconcile';
import { epochOf } from '../core/model/time';
import { loginDue, slotLabel } from '../core/presentation/accountTree';
import { UNMANAGED_LOGIN_NOTICE_ID, renewedLoginNotice, unmanagedLoginNotice } from '../core/presentation/notifications';
import { renewedLoginSlot } from '../core/presentation/snapshotChanges';
import { usageStatusText } from '../core/presentation/usageStatus';
import { sanitizeLabel } from '../core/security/redact';
import type { AddOutcome, ManagementService } from '../core/service/managementService';
import type { OperationGate } from '../core/service/operationGate';
import type { RefreshService } from '../core/service/refreshService';
import { confirm } from './confirm';
import { describeCliError, showBusy, showCliFailure } from './messages';
import { t } from './presentation';
import type { ShownNotices } from './shownNotices';
import type { SignInRunner } from './signIn';
import { onFocusedSnapshotChange } from './snapshotTransitions';

export interface AddAccountDependencies {
  readonly refreshService: RefreshService;
  readonly managementService: ManagementService;
  readonly gate: OperationGate;
  readonly homeDir: string;
  /** `cswap login` (cswap 1.3): adds or signs in again without touching Claude Code's login. */
  readonly signIn: Pick<SignInRunner, 'available' | 'start'>;
  readonly shown: ShownNotices;
}

/** Free slots: gaps first, then the next number after the highest slot. */
export function freeSlots(usedSlots: readonly number[], count = 5): number[] {
  const used = new Set(usedSlots);
  const free: number[] = [];
  for (let slot = 1; free.length < count; slot++) {
    if (!used.has(slot)) {
      free.push(slot);
    }
  }
  return free;
}

/**
 * Adding accounts to cswap: the Accounts view's + button, the switcher's last row, and an offer that
 * appears by itself when Claude Code is logged in to an account cswap does not manage yet (right
 * after `/login` with a new account).
 *
 * cswap stores the login Claude Code uses right now (`cswap add`), a setup-token / API key pasted by
 * the user (`cswap add-token`, token sent on stdin only and never kept), or, from cswap 1.3, an
 * account signed in through Claude Code in a terminal (`cswap login`), which leaves the active login
 * alone.
 */
export class AccountAdder implements vscode.Disposable {
  /** Flows of this class running: the automatic offer waits rather than stacking a second dialog. */
  private flows = 0;
  private readonly subscription: vscode.Disposable;

  constructor(private readonly deps: AddAccountDependencies) {
    this.subscription = onFocusedSnapshotChange(deps.refreshService, (previous, current) => this.onRefresh(previous, current));
  }

  dispose(): void {
    this.subscription.dispose();
  }

  /** **Cswap: Add Account…** — asks how, with the likely way first. */
  run(): Promise<void> {
    return this.inFlow(() => this.chooseWay());
  }

  private async chooseWay(): Promise<void> {
    const snapshot = this.deps.refreshService.getState().snapshot;
    // The picker shows at once (busy) while cswap's version decides whether `cswap login` is there.
    const items = this.deps.signIn.available().then((canSignIn) => this.ways(snapshot, canSignIn));
    const picked = await vscode.window.showQuickPick(items, { title: t('Add an account to cswap') });
    await picked?.run();
  }

  private ways(snapshot: AccountsSnapshot | undefined, canSignIn: boolean): Array<vscode.QuickPickItem & { readonly run: () => Promise<void> | void }> {
    const activeSlot = snapshot?.active.slot;
    const signIn = {
      label: `$(sign-in) ${t('Sign in to another account…')}`,
      detail: t('Claude Code stays on its current account. A terminal shows a link to open in a private browser window.'),
      run: () => this.deps.signIn.start(),
    };
    return [
      ...(snapshot?.active.activeUnmanaged === true
        ? [{ label: `$(add) ${t('Add the account Claude Code is logged in to')}`, detail: t('cswap does not manage this login yet.'), run: () => this.addCurrentLogin() }]
        : []),
      ...(canSignIn ? [signIn] : []),
      canSignIn
        ? {
            label: `$(account) ${t('Log in with /login in Claude Code…')}`,
            detail: t('Claude Code moves to the new account; the extension then offers to add it.'),
            run: () => this.guideLogin(),
          }
        : { label: `$(sign-in) ${t('Log in to a new account…')}`, detail: t('Use /login in Claude Code; the extension then offers to add it. The usual way.'), run: () => this.guideLogin() },
      { label: `$(key) ${t('Paste a setup-token or API key…')}`, detail: t('Claude Code keeps its current login. Create a setup-token with "claude setup-token".'), run: () => this.addToken() },
      ...(canSignIn
        ? [
            {
              label: `$(sync) ${t('Sign in to an account again…')}`,
              detail: t('For a login that expired or is about to. Claude Code stays on its current account.'),
              run: () => this.signInAgain(snapshot),
            },
          ]
        : activeSlot === undefined
          ? []
          : [
              {
                label: `$(sync) ${t('Refresh the stored login of slot {0}', activeSlot)}`,
                detail: t('After logging in to this account again with /login, for example when its login is about to expire.'),
                run: () => this.refreshStoredLogin(),
              },
            ]),
      // Older cswap: the row says what it needs, and picking it offers the update.
      ...(canSignIn ? [] : [{ ...signIn, description: t('needs cswap 1.3') }]),
    ];
  }

  /** Picks a stored account (those cswap can sign in again) and runs `cswap login <slot>`. */
  private async signInAgain(snapshot: AccountsSnapshot | undefined): Promise<void> {
    const now = Date.now();
    const accounts = (snapshot?.accounts ?? []).filter((account) => canSignInAgain(account));
    if (accounts.length === 0) {
      void vscode.window.showInformationMessage(t('No account here can be signed in again: API keys and accounts added from a token have no sign-in.'));
      return;
    }
    const picked = await vscode.window.showQuickPick(
      accounts.map((account) => ({
        label: sanitizeLabel(slotLabel(account, t)),
        description:
          account.usageStatus === 'relogin_required' ? usageStatusText(account.usageStatus, t) : loginDue(account, now) === undefined ? undefined : t('Re-login due'),
        slot: account.slot,
      })),
      { title: t('Sign in to an account again') },
    );
    if (picked !== undefined) {
      await this.deps.signIn.start(picked.slot);
    }
  }

  /**
   * After a refresh: a login cswap does not manage yet is offered for adding, and a `/login` again
   * to an account cswap already has (expired or about to) replaces its stored login by itself.
   */
  private onRefresh(previous: AccountsSnapshot | undefined, snapshot: AccountsSnapshot): void {
    const renewed = renewedLoginSlot(previous, snapshot, Date.now());
    if (renewed !== undefined) {
      void this.storeRenewedLogin(renewed);
    }
    this.noticeNewLogin(snapshot);
  }

  /**
   * `cswap add` for the account Claude Code was just logged in to again, in one window only. cswap often resyncs this by
   * itself, but only as a best effort; running `add` makes sure the stored login is the new one and
   * lifts a "re-login needed" state. Same account, same slot: nothing else changes.
   */
  private async storeRenewedLogin(slot: number): Promise<void> {
    const snapshot = this.deps.refreshService.getState().snapshot;
    const account = accountAt(snapshot, slot);
    const expiresAt = epochOf(account?.loginExpiresAt);
    if (this.flows > 0 || this.deps.gate.isBusy() || snapshot?.active.slot !== slot || account === undefined || expiresAt === undefined) {
      return;
    }
    const notice = renewedLoginNotice(account, expiresAt);
    if (!this.deps.shown.once(notice, Date.now())) {
      return;
    }
    // `--slot` binds the run to that account: cswap rebuilds the slot in place (keeping its settings)
    // only when Claude Code is on that same account; with any other login it would have to ask to
    // overwrite, gets no answer, and cancels without changes.
    const outcome = await this.deps.managementService.addCurrent({ slot });
    if (outcome.kind === 'added' && outcome.result.slot === slot && outcome.verification === 'confirmed') {
      void vscode.window.showInformationMessage(t('You logged in to slot {0} again: cswap now stores the new login.', slot));
      return;
    }
    // Not stored: another `/login` soon after, whose expiry is nearly the same, must be tried again.
    this.deps.shown.forget(notice.id);
    if (outcome.kind === 'busy') {
      return;
    }
    const reason =
      outcome.kind === 'failed'
        ? describeCliError(outcome.error)
        : outcome.kind === 'cancelled'
          ? t('Claude Code is no longer on that account.')
          : t('The result could not be verified yet; refresh to check.');
    const retry = t('Try again');
    const choice = await vscode.window.showWarningMessage(t('You logged in to slot {0} again, but cswap could not store the new login: {1}', slot, reason), retry);
    if (choice === retry) {
      await this.inFlow(() => this.refreshStoredLogin());
    }
  }

  /** Offers to add the login once, when a refresh first sees Claude Code on an unmanaged account. */
  private noticeNewLogin(snapshot: AccountsSnapshot): void {
    const { activeUnmanaged, slot, verifiedWithStatus } = snapshot.active;
    if (activeUnmanaged !== true) {
      // Not when cswap could not say which login is in use: the same one may show up again.
      if (slot !== undefined || verifiedWithStatus) {
        this.deps.shown.forget(UNMANAGED_LOGIN_NOTICE_ID);
      }
      return;
    }
    const now = Date.now();
    if (this.flows > 0 || !this.deps.shown.once(unmanagedLoginNotice(now), now)) {
      return;
    }
    this.offerAddCurrent(t('Claude Code is logged in to an account cswap does not manage yet.'), t('Add to cswap…'));
  }

  private guideLogin(): void {
    const done = t('I have logged in');
    this.offerAddCurrent(t('In Claude Code, type /login and log in to the new account, then click "{0}". Accounts already in cswap stay there.', done), done);
  }

  /** A notice whose one button adds the current login. Not awaited: the user may leave it open while logging in elsewhere. */
  private offerAddCurrent(message: string, button: string): void {
    void vscode.window.showInformationMessage(message, button).then((choice) => {
      if (choice === button) {
        void this.inFlow(() => this.addCurrentLogin());
      }
    });
  }

  /** `cswap add` for the login Claude Code uses now, into a free slot. */
  private async addCurrentLogin(): Promise<void> {
    const snapshot = await this.freshSnapshot();
    if (snapshot === undefined) {
      return;
    }
    if (snapshot.active.activeUnmanaged !== true) {
      void vscode.window.showInformationMessage(
        snapshot.active.slot === undefined
          ? t('No Claude Code login found. Log in with /login in Claude Code first, then try again.')
          : t('Claude Code is using an account cswap already has (slot {0}). Log in to the new account with /login first, then try again.', snapshot.active.slot),
      );
      return;
    }
    const slot = await pickFreeSlot(snapshot, t('Add the current Claude Code login to cswap'));
    if (slot === undefined) {
      return;
    }
    await this.confirmAndAddCurrent(
      slot,
      t('Store the current Claude Code login in cswap slot {0}?', slot),
      t('cswap copies the login Claude Code uses right now, checks it with Anthropic, and makes it the active account in that slot.'),
      t('Add'),
    );
  }

  /** `cswap add` for the active slot: refreshes the stored copy of the login Claude Code uses now. */
  private async refreshStoredLogin(): Promise<void> {
    const snapshot = await this.freshSnapshot();
    const slot = snapshot?.active.slot;
    if (slot === undefined) {
      return;
    }
    // Bound to the slot: if Claude Code is on another account by now, cswap cancels instead.
    await this.confirmAndAddCurrent(
      slot,
      t('Refresh the login cswap stored for slot {0}?', slot),
      t('cswap replaces it with the login Claude Code uses right now. Do this after logging in to that same account again with /login.'),
      t('Refresh stored login'),
    );
  }

  /** Asks in a modal, then runs `cswap add --slot` with progress and reports the outcome. */
  private async confirmAndAddCurrent(slot: number, question: string, detail: string, proceed: string): Promise<void> {
    if ((await confirm({ question, detail }, proceed)) !== proceed) {
      return;
    }
    const outcome = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Cswap: adding the current login…') }, () =>
      this.deps.managementService.addCurrent({ slot }),
    );
    this.report(outcome, 'login');
  }

  /** `cswap add-token -`: the token is typed into a password box and handed to cswap on stdin. */
  private async addToken(): Promise<void> {
    // The active account does not matter here: only the free slots and the emails in use.
    const snapshot = await this.freshSnapshot(false);
    if (snapshot === undefined) {
      return;
    }
    // Slot and email first, the token last: it is held only from the password box to the command.
    const slot = await pickFreeSlot(snapshot, t('Add a setup-token or API key (1/3)'));
    if (slot === undefined) {
      return;
    }
    const emailInput = await vscode.window.showInputBox({
      title: t('Add a setup-token or API key (2/3)'),
      prompt: t('An email to recognise the account by (optional). Left empty, cswap uses {0}.', `setup-token-${slot}${TOKEN_PLACEHOLDER_DOMAIN}`),
      ignoreFocusOut: true,
      validateInput: (input) => validateTokenEmail(input, snapshot),
    });
    if (emailInput === undefined) {
      return;
    }
    const email = emailInput.trim();
    const token = await vscode.window.showInputBox({
      title: t('Add a setup-token or API key (3/3)'),
      prompt: t('Run "claude setup-token" in a terminal (it opens the browser to log in to the account), then paste the token it prints and clear that terminal. It goes to cswap only; the extension does not keep it.'),
      placeHolder: 'sk-ant-oat01-…',
      password: true,
      ignoreFocusOut: true,
      validateInput: validateToken,
    });
    const kind = token === undefined ? undefined : tokenKind(token);
    if (token === undefined || kind === undefined) {
      return;
    }
    const proceed = t('Add');
    const choice = await confirm(
      {
        question: kind === 'api-key' ? t('Add this API key to cswap slot {0}?', slot) : t('Add this setup-token to cswap slot {0}?', slot),
        detail: [
          t('Claude Code stays logged in to its current account.'),
          kind === 'api-key'
            ? t('An API key is billed per token, and by default cswap auto-switch does not move onto API-key accounts.')
            : t('cswap cannot read a setup-token account\'s usage unless "Usage of token accounts" is on in Quick Settings (each reading spends 1 Haiku token).'),
        ],
        risky: kind === 'api-key',
      },
      proceed,
    );
    if (choice !== proceed) {
      return;
    }
    const outcome = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Cswap: adding the account…') }, () =>
      this.deps.managementService.addToken(token, { slot, ...(email === '' ? {} : { email }) }),
    );
    this.report(outcome, kind);
  }

  /** Re-reads cswap so the choice of free slots is current; `verifyActive` also checks the active login. */
  private async freshSnapshot(verifyActive = true): Promise<AccountsSnapshot | undefined> {
    if (this.deps.gate.isBusy()) {
      showBusy();
      return undefined;
    }
    const fresh = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Cswap: refreshing accounts…') }, () =>
      this.deps.refreshService.refresh({ requireFresh: true, verifyActive }),
    );
    if (!fresh.ok) {
      void vscode.window.showErrorMessage(describeCliError(fresh.error));
      return undefined;
    }
    return fresh.snapshot;
  }

  private async inFlow(run: () => Promise<void>): Promise<void> {
    this.flows++;
    try {
      await run();
    } finally {
      this.flows--;
    }
  }

  private report(outcome: AddOutcome, source: 'login' | TokenKind): void {
    switch (outcome.kind) {
      case 'busy':
        showBusy();
        return;
      case 'cancelled':
        void vscode.window.showWarningMessage(t('cswap did not add the account (it cancelled without changes).'));
        return;
      case 'failed':
        showCliFailure(outcome.error, this.deps.homeDir, (description) => t('cswap could not add the account: {0}', description));
        return;
      case 'added': {
        const text = addedText(outcome.result, source);
        if (outcome.verification === 'confirmed') {
          void vscode.window.showInformationMessage(text);
        } else {
          void vscode.window.showWarningMessage(`${text} ${t('The result could not be verified yet; refresh to check.')}`);
        }
        return;
      }
    }
  }
}

function addedText(result: Extract<AddOutcome, { kind: 'added' }>['result'], source: 'login' | TokenKind): string {
  const slot = result.slot;
  if (result.kind === 'moved') {
    return t('The account moved to slot {0}.', slot);
  }
  if (result.kind === 'updated') {
    return source === 'login' ? t('Refreshed the stored login of slot {0}.', slot) : t('Updated the token of slot {0}.', slot);
  }
  switch (source) {
    case 'login':
      return t('Added the current login as slot {0}.', slot);
    case 'api-key':
      return t('Added slot {0} from an API key.', slot);
    case 'setup-token':
      return t('Added slot {0} from a setup-token.', slot);
  }
}

async function pickFreeSlot(snapshot: AccountsSnapshot, title: string): Promise<number | undefined> {
  const slots = freeSlots(snapshot.accounts.map((account) => account.slot));
  const picked = await vscode.window.showQuickPick(
    slots.map((slot, index) => ({ label: t('Slot {0}', slot), ...(index === 0 ? { description: t('first free slot') } : {}), slot })),
    { title, placeHolder: t('Choose a free slot'), ignoreFocusOut: true },
  );
  return picked?.slot;
}

/**
 * An email already used by an account would make cswap move that account into the new slot (or
 * replace its token), which the "add" confirmation would not say: refused here.
 */
function validateTokenEmail(input: string, snapshot: AccountsSnapshot): string | undefined {
  const email = input.trim();
  if (email === '') {
    return undefined;
  }
  if (!isValidTokenEmail(email)) {
    return t('Enter an email such as name@example.com, or leave it empty.');
  }
  const taken = snapshot.accounts.find((account) => account.email?.toLowerCase() === email.toLowerCase());
  return taken === undefined ? undefined : t('Slot {0} already uses this email. Use another one, or leave it empty.', taken.slot);
}

function validateToken(input: string): string | vscode.InputBoxValidationMessage | undefined {
  if (input.trim() === '') {
    return t('Paste the token here.');
  }
  if (isSessionKey(input)) {
    return t('This is a claude.ai session key (the browser\'s login cookie), which Claude Code cannot sign in with. Use "Sign in to another account…" instead, or create a setup-token with "claude setup-token".');
  }
  switch (tokenKind(input)) {
    case undefined:
      return t('A token starts with "sk-ant-" and has no spaces or line breaks.');
    case 'api-key':
      return { message: t('This is an API key (billed per token), not a setup-token.'), severity: vscode.InputBoxValidationSeverity.Info };
    case 'setup-token':
      return undefined;
  }
}
