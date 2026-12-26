import * as vscode from 'vscode';
import type { SwitchTarget } from '../core/cli/cswapCli';
import type { Account, AccountsSnapshot } from '../core/model/types';
import { accountsNeedingSignIn, canSignInAgain, needsSignIn } from '../core/model/accountPolicy';
import { accountAt } from '../core/model/reconcile';
import { accountName, slotLabel } from '../core/presentation/accountTree';
import { sessionsAfterSwitchText } from '../core/presentation/quickSettings';
import { buildQuickSwitchItems, colouredPickerIcon, picksStrategyTarget, strategyTarget, type QuickSwitchAction, type QuickSwitchItemModel } from '../core/presentation/quickSwitch';
import { neutralizeLinks, sanitizeLabel } from '../core/security/redact';
import type { AutoSwitchService } from '../core/service/autoSwitchService';
import { canTrustConfirmed, sameAccountsAt } from '../core/service/managementService';
import { assessFreshness, type RefreshResult, type RefreshService } from '../core/service/refreshService';
import type { SwitchOutcome, SwitchService } from '../core/service/switchService';
import type { ExtensionConfiguration } from './configuration';
import { confirm } from './confirm';
import { cliFailureWords, describeCliError, describeNoSwitchReason, showBusy } from './messages';
import { presentationOptions, t } from './presentation';
import { pickOne } from './quickPick';
import { showSaveFailed } from './settingErrors';

export interface SwitchFlowDependencies {
  readonly refreshService: RefreshService;
  readonly switchService: SwitchService;
  readonly configuration: ExtensionConfiguration;
  readonly homeDir: string;
  /** Where the coloured picker icons are shipped; plain icons without it. */
  readonly context?: Pick<vscode.ExtensionContext, 'extensionUri'>;
  /** cswap's settings: what open sessions do after a switch, and which per-model limits count. */
  readonly autoSwitch: Pick<AutoSwitchService, 'knownRules'>;
}

/**
 * Every row's icon goes in the icon column (`iconPath`), so the rows line up; accounts near or at
 * their limit get a coloured image when `display.pickerColors` is on (a quick pick ignores
 * theme-icon colours and cannot colour text).
 */
function pickerIcon(deps: SwitchFlowDependencies, model: QuickSwitchItemModel): vscode.QuickPickItem['iconPath'] {
  const coloured = deps.context !== undefined && deps.configuration.pickerColors() ? colouredPickerIcon(model.iconId, model.tone) : undefined;
  if (coloured !== undefined && deps.context !== undefined) {
    const folder = vscode.Uri.joinPath(deps.context.extensionUri, 'media', 'picker');
    return { light: vscode.Uri.joinPath(folder, `${coloured}-light.svg`), dark: vscode.Uri.joinPath(folder, `${coloured}-dark.svg`) };
  }
  return model.iconId === undefined ? undefined : new vscode.ThemeIcon(model.iconId);
}

interface ActionItem extends vscode.QuickPickItem {
  readonly action?: QuickSwitchAction;
  /** The last row: add an account instead of switching. */
  readonly addAccount?: true;
}

function findAccount(deps: SwitchFlowDependencies, slot: number): Account | undefined {
  const { snapshot } = deps.refreshService.getState();
  return snapshot === undefined ? undefined : accountAt(snapshot, slot);
}

function targetLabel(deps: SwitchFlowDependencies, target: SwitchTarget): string {
  if (target.kind === 'strategy') {
    return target.strategy === 'best' ? t('the account with the most headroom') : t('the next available account');
  }
  const account = findAccount(deps, target.slot);
  return account === undefined ? t('slot {0}', target.slot) : t('slot {0} ({1})', target.slot, accountName(account, t));
}

/** The question only words its detail after cswap's settings, so it does not wait longer than this for them. */
const RULES_WAIT_MS = 3_000;

async function confirmSwitch(deps: SwitchFlowDependencies, target: SwitchTarget): Promise<boolean> {
  if (!deps.configuration.confirmSwitch()) {
    return true;
  }
  const rules = await Promise.race([deps.autoSwitch.knownRules(), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), RULES_WAIT_MS))]);
  const proceed = t('Switch');
  const always = t("Switch, don't ask again");
  const choice = await confirm(
    {
      question: neutralizeLinks(t('Switch Claude Code to {0}?', targetLabel(deps, target))),
      detail: `${t('cswap replaces the active Claude Code login.')} ${sessionsAfterSwitchText(rules?.disableAccountDialog, t)}`,
    },
    proceed,
    always,
  );
  if (choice === always) {
    try {
      await deps.configuration.setConfirmSwitch(false);
      vscode.window.setStatusBarMessage(t('Cswap: switching without asking from now on. Turn it back on in Cswap Settings.'), 10_000);
    } catch (error) {
      // The switch the user asked for still goes ahead; only the preference was not saved.
      showSaveFailed(error);
    }
  }
  return choice === proceed || choice === always;
}

function verificationNote(outcome: Extract<SwitchOutcome, { verification: unknown }>): string {
  const { verification } = outcome;
  if (verification.refreshError) {
    return t('The result could not be verified: {0}', describeCliError(verification.refreshError));
  }
  return verification.activeSlot === undefined ? t('The active account is unknown.') : t('Active account is now slot {0}.', verification.activeSlot);
}

/** Reports only what the post-switch verification confirmed, never just what the CLI claimed. */
function report(deps: SwitchFlowDependencies, outcome: SwitchOutcome): void {
  // Messages may carry CLI-derived names or reasons; they must never render as links.
  const info = (text: string) => void vscode.window.showInformationMessage(neutralizeLinks(text));
  const warn = (text: string) => void vscode.window.showWarningMessage(neutralizeLinks(text));
  switch (outcome.kind) {
    case 'busy':
      showBusy();
      return;
    case 'rejected':
      if (outcome.reason === 'account-changed') {
        warn(t('The account in that slot has changed. Nothing was switched; check the list and try again.'));
      } else if (outcome.reason === 'not-read') {
        warn(t('The accounts could not be read again, so nothing was switched: {0}', describeCliError(outcome.error)));
      }
      // `needs-sign-in` is answered by runSwitch, with the way to sign in.
      return;
    case 'switched': {
      const slot = outcome.result.to?.slot ?? outcome.verification.activeSlot;
      const warnings = outcome.result.warnings.length > 0 ? ` ${t('cswap reported {0} warning(s).', outcome.result.warnings.length)}` : '';
      if (outcome.verification.status === 'confirmed' && slot !== undefined) {
        const account = findAccount(deps, slot);
        const name = account === undefined ? '' : ` (${accountName(account, t)})`;
        info(`${t('Cswap: switched to slot {0}{1}.', slot, name)}${warnings}`);
      } else {
        warn(`${t('cswap reported a switch, but the new state could not be confirmed.')} ${verificationNote(outcome)}${warnings}`);
      }
      return;
    }
    case 'not-switched':
      info(`${describeNoSwitchReason(outcome.result.reason)} ${verificationNote(outcome)}`);
      return;
    case 'failed': {
      const words = cliFailureWords(outcome.error, deps.homeDir);
      void vscode.window.showErrorMessage(neutralizeLinks(`${t('Cswap switch failed: {0}', describeCliError(outcome.error))}${words} ${verificationNote(outcome)}`));
      return;
    }
  }
}

/** A switch is being decided on: reading the accounts or asking. A second click must not queue another one behind it. */
let deciding = false;

export async function runSwitch(deps: SwitchFlowDependencies, requested: SwitchTarget): Promise<SwitchOutcome | undefined> {
  if (deciding || deps.switchService.isSwitching()) {
    report(deps, { kind: 'busy' });
    return { kind: 'busy' };
  }
  deciding = true;
  try {
    return await decideAndSwitch(deps, requested);
  } finally {
    deciding = false;
  }
}

async function decideAndSwitch(deps: SwitchFlowDependencies, requested: SwitchTarget): Promise<SwitchOutcome | undefined> {
  // The state the user sees while confirming; the switch is refused if that slot changes meanwhile.
  const confirmedWith = await accountsToDecideOn(deps, requested);
  const target = confirmedWith === undefined ? undefined : await signedInTarget(requested, confirmedWith, deps);
  if (confirmedWith === undefined || target === undefined) {
    return undefined;
  }
  if (target.kind === 'slot' && confirmedWith.active.slot === target.slot) {
    void vscode.window.showInformationMessage(t('Slot {0} is already the active account.', target.slot));
    return undefined;
  }
  if (!(await confirmSwitch(deps, target))) {
    return undefined;
  }
  const outcome = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: neutralizeLinks(t('Cswap: switching to {0}…', targetLabel(deps, target))) },
    () => deps.switchService.switch(target, confirmedWith),
  );
  if (outcome.kind === 'rejected' && outcome.reason === 'needs-sign-in') {
    // The login stopped working after the confirmation. A strategy is worked out again on what was just read.
    if (target.kind === 'strategy') {
      return decideAndSwitch(deps, requested);
    }
    const account = findAccount(deps, target.slot);
    if (account !== undefined) {
      void offerSignIn(account);
    }
  }
  report(deps, outcome);
  return outcome;
}

function readAccounts(deps: SwitchFlowDependencies): Thenable<RefreshResult> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Cswap: refreshing accounts…') }, () => deps.refreshService.refresh());
}

/**
 * The accounts a switch is decided on. Those already loaded will do when they are recent, or when they
 * let the switch go ahead: the switch service reads them again after the confirmation. A strategy, or a
 * switch they would refuse ("already active", "needs signing in again"), needs a current read.
 * Undefined, after saying so, when that read failed or shows another account in the slot asked for.
 */
async function accountsToDecideOn(deps: SwitchFlowDependencies, requested: SwitchTarget): Promise<AccountsSnapshot | undefined> {
  const state = deps.refreshService.getState();
  const { snapshot } = state;
  const now = Date.now();
  if (snapshot !== undefined) {
    const account = requested.kind === 'slot' ? accountAt(snapshot, requested.slot) : undefined;
    const goesAhead = account !== undefined && account.slot !== snapshot.active.slot && !needsSignIn(account, now);
    if (goesAhead || canTrustConfirmed(state, snapshot, now)) {
      return snapshot;
    }
  }
  const read = await readAccounts(deps);
  if (!read.ok) {
    report(deps, { kind: 'rejected', reason: 'not-read', error: read.error });
    return undefined;
  }
  if (snapshot !== undefined && requested.kind === 'slot' && !sameAccountsAt(snapshot, read.snapshot, [requested.slot])) {
    report(deps, { kind: 'rejected', reason: 'account-changed' });
    return undefined;
  }
  return read.snapshot;
}

/**
 * The target to hand cswap, or undefined (after saying why) when switching would hand Claude Code a
 * login that cannot work: cswap switches anyway, and the running sessions take the new login at once
 * and stop. cswap's strategies do not skip such accounts either, nor every one whose quota is used up,
 * so while there are any the extension picks the strategy's slot itself (`strategyTarget`).
 */
async function signedInTarget(requested: SwitchTarget, snapshot: AccountsSnapshot, deps: SwitchFlowDependencies): Promise<SwitchTarget | undefined> {
  const now = Date.now();
  if (requested.kind === 'slot') {
    const account = accountsNeedingSignIn(snapshot, now).find((candidate) => candidate.slot === requested.slot);
    if (account !== undefined) {
      void offerSignIn(account);
      return undefined;
    }
    return requested;
  }
  if (!picksStrategyTarget(snapshot, now)) {
    return requested;
  }
  const rules = await deps.autoSwitch.knownRules();
  const pick = strategyTarget(snapshot, requested.strategy, now, rules?.model);
  switch (pick.kind) {
    case 'switch':
      return { kind: 'slot', slot: pick.slot };
    case 'stay':
      void vscode.window.showInformationMessage(describeNoSwitchReason(pick.reason));
      return undefined;
    case 'none':
      void vscode.window.showInformationMessage(t('No other account can take over now: the others are at their limit, disabled, need signing in again or their usage is not known.'));
      return undefined;
  }
}

/** Says why the account is not switched to, with the way to make it usable again. */
async function offerSignIn(account: Account): Promise<void> {
  const again = t('Sign In Again');
  const choice = await vscode.window.showWarningMessage(
    neutralizeLinks(
      canSignInAgain(account)
        ? t(
            '{0} needs signing in again: its login has expired or is no longer valid. Claude Code was not switched to it, so the sessions that are running keep working.',
            sanitizeLabel(slotLabel(account, t)),
          )
        : t(
            'The token of {0} has expired, was revoked or is missing. Claude Code was not switched to it, so the sessions that are running keep working. To use the account again, remove it, then add the new token.',
            sanitizeLabel(slotLabel(account, t)),
          ),
    ),
    ...(canSignInAgain(account) ? [again] : []),
  );
  if (choice === again) {
    void vscode.commands.executeCommand('cswapManager.signInAgain', { slot: account.slot });
  }
}

async function ensureData(deps: SwitchFlowDependencies): Promise<boolean> {
  const state = deps.refreshService.getState();
  const freshness = assessFreshness(state, Date.now(), deps.configuration.staleAfterMs());
  if (freshness.freshness === 'fresh') {
    return true;
  }
  const result = await readAccounts(deps);
  if (!result.ok && result.snapshot === undefined) {
    void vscode.window.showErrorMessage(describeCliError(result.error));
    return false;
  }
  return true;
}

export async function runQuickSwitch(deps: SwitchFlowDependencies): Promise<SwitchOutcome | undefined> {
  if (deps.switchService.isSwitching()) {
    report(deps, { kind: 'busy' });
    return { kind: 'busy' };
  }
  if (!(await ensureData(deps))) {
    return undefined;
  }
  const state = deps.refreshService.getState();
  const snapshot = state.snapshot;
  if (snapshot === undefined) {
    return undefined;
  }
  const stale = assessFreshness(state, Date.now(), deps.configuration.staleAfterMs()).freshness === 'stale';
  const items: ActionItem[] = buildQuickSwitchItems(snapshot, presentationOptions(deps.configuration)).map((model) =>
    model.separator
      ? { label: model.label, kind: vscode.QuickPickItemKind.Separator }
      : {
          label: model.label,
          iconPath: pickerIcon(deps, model),
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(model.detail === undefined ? {} : { detail: sanitizeLabel(model.detail) }),
          ...(model.action === undefined ? {} : { action: model.action }),
        },
  );
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: t('Add Account…'), iconPath: new vscode.ThemeIcon('add'), addAccount: true });
  const active = snapshot.active.slot === undefined ? t('unknown') : `#${snapshot.active.slot}`;
  const picked = await pickOne(items, {
    title: t('Cswap: switch account (active: {0})', active),
    placeholder: stale ? t('Data may be out of date. Type to search by slot, email or plan.') : t('Type to search by slot, email or plan.'),
    matchOnDescription: true,
    matchOnDetail: true,
    buttons: [
      { iconId: 'sync', tooltip: t('Cswap Auto-Switch'), run: () => vscode.commands.executeCommand('cswapManager.autoSwitch') },
      { iconId: 'gear', tooltip: t('Cswap Settings'), run: () => vscode.commands.executeCommand('cswapManager.quickSettings') },
    ],
  });
  if (picked?.addAccount === true) {
    void vscode.commands.executeCommand('cswapManager.addAccount');
    return undefined;
  }
  const action = picked?.action;
  if (action === undefined) {
    return undefined;
  }
  if (action.kind === 'signIn') {
    const account = accountAt(snapshot, action.slot);
    if (account !== undefined && canSignInAgain(account)) {
      void vscode.commands.executeCommand('cswapManager.signInAgain', { slot: action.slot });
    } else if (account !== undefined) {
      void offerSignIn(account);
    }
    return undefined;
  }
  return runSwitch(deps, action.kind === 'strategy' ? { kind: 'strategy', strategy: action.strategy } : { kind: 'slot', slot: action.slot });
}
