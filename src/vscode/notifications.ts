import * as vscode from 'vscode';
import type { Account } from '../core/model/types';
import { canSignInAgain } from '../core/model/accountPolicy';
import { accountName } from '../core/presentation/accountTree';
import { compactDuration, formatPercent, windowLabel } from '../core/presentation/format';
import { loginReminders, usageAlert, weeklyResetNotice, type LoginReminder, type UsageAlert } from '../core/presentation/notifications';
import { weeklyResets, weeklyWindow } from '../core/presentation/snapshotChanges';
import { noticeText } from '../core/security/redact';
import type { RefreshService } from '../core/service/refreshService';
import type { ExtensionConfiguration } from './configuration';
import { formatDateTime, t } from './presentation';
import type { ShownNotices } from './shownNotices';
import type { SignInRunner } from './signIn';
import type { SignInReminders } from './signInReminders';
import { onFocusedSnapshotChange } from './snapshotTransitions';

/**
 * The notifications that follow a refresh. Only the window in front speaks, so several open windows
 * do not repeat them:
 * - `cswapManager.notifyOnWeeklyReset` (off by default): which accounts' weekly limit reset, with a
 *   button to switch to one.
 * - `cswapManager.notifyAtUsage` (90% by default): the active account's limiting window reached the
 *   level, or its quota is used up, while automatic switching is not on.
 * - `cswapManager.notifyLoginExpiry` (on by default): a stored login expires within three days; with
 *   cswap 1.3 it offers to sign that account in again (`cswap login <slot>`). Once an account cannot
 *   be used without a new sign-in, {@link SignInReminders} reminds of it daily until it is done.
 * Each notice is shown once (per account, window and time), remembered across windows and reloads.
 */
export function watchNotifications(
  shown: ShownNotices,
  refreshService: RefreshService,
  configuration: ExtensionConfiguration,
  signIn: Pick<SignInRunner, 'available' | 'start'>,
  signInReminders: Pick<SignInReminders, 'onRefresh'>,
): vscode.Disposable {
  return onFocusedSnapshotChange(refreshService, (previous, current) => {
    const now = Date.now();
    if (configuration.notifyOnWeeklyReset()) {
      for (const { account, nextResetAt } of weeklyResets(previous, current)) {
        if (shown.once(weeklyResetNotice(account, nextResetAt), now)) {
          announceReset(account, current.active.slot === account.slot);
        }
      }
    }
    if (configuration.autoSwitchMode() !== 'switch') {
      const alert = usageAlert(current, configuration.notifyAtUsage(), now);
      if (alert !== undefined && shown.once(alert.notice, now)) {
        announceUsage(alert, configuration);
      }
    }
    if (configuration.notifyLoginExpiry()) {
      for (const reminder of loginReminders(current, now)) {
        if (shown.once(reminder.notice, now)) {
          void announceLogin(reminder, now, signIn);
        }
      }
      signInReminders.onRefresh(current, now);
    }
  });
}

/** Account data cannot add icons or links to a notification. */
function shownName(account: Account): string {
  return noticeText(accountName(account, t));
}

function announceReset(account: Account, isActive: boolean): void {
  const left = formatPercent(100 - (weeklyWindow(account)?.pct ?? 0));
  const text = t('{0} (slot {1}) has a fresh weekly limit: {2} left.', shownName(account), account.slot, left);
  if (isActive) {
    void vscode.window.showInformationMessage(text);
    return;
  }
  const switchTo = t('Switch');
  void vscode.window.showInformationMessage(text, switchTo).then((choice) => {
    if (choice === switchTo) {
      void vscode.commands.executeCommand('cswapManager.switchToAccount', { slot: account.slot });
    }
  });
}

function announceUsage(alert: UsageAlert, configuration: ExtensionConfiguration): void {
  const { account, window, pct, until } = alert;
  const text =
    window !== undefined
      ? t('{0} (slot {1}) is at {2} of its {3} limit.', shownName(account), account.slot, formatPercent(pct), noticeText(windowLabel(window.key)))
      : until === undefined
        ? t('{0} (slot {1}) has used up its quota.', shownName(account), account.slot)
        : t('{0} (slot {1}) has used up its quota until {2}.', shownName(account), account.slot, formatDateTime(until));
  const switchBest = t('Switch to most quota left');
  const switchAtLimit = t('Switch automatically when used up');
  void vscode.window.showWarningMessage(text, switchBest, switchAtLimit).then((choice) => {
    if (choice === switchBest) {
      void vscode.commands.executeCommand('cswapManager.switchBest');
    } else if (choice === switchAtLimit && configuration.autoSwitchMode() !== 'switch') {
      // The command is a toggle: once switching is on (turned on elsewhere meanwhile) it would undo it.
      void vscode.commands.executeCommand('cswapManager.toggleSwitchAtLimit');
    }
  });
}

async function announceLogin(reminder: LoginReminder, now: number, signIn: Pick<SignInRunner, 'available' | 'start'>): Promise<void> {
  const name = shownName(reminder.account);
  const slot = reminder.account.slot;
  // cswap 1.3 signs the account in again in a terminal, leaving Claude Code's own login alone.
  const canSignIn = canSignInAgain(reminder.account) && (await signIn.available());
  const again = t('Sign In Again');
  const when = t('in {0} ({1})', compactDuration(reminder.expiresAt - now), formatDateTime(reminder.expiresAt));
  const choice = await vscode.window.showInformationMessage(
    canSignIn
      ? t('The login of {0} (slot {1}) expires {2}. Sign in to it again; Claude Code can stay on its current account.', name, slot, when)
      : t('The login of {0} (slot {1}) expires {2}. Log in to it again with /login in Claude Code; the extension then stores the new login.', name, slot, when),
    ...(canSignIn ? [again] : []),
  );
  if (choice === again) {
    await signIn.start(slot);
  }
}
