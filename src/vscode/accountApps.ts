import * as vscode from 'vscode';
import type { CswapCli } from '../core/cli/cswapCli';
import { supportsDesktopAndRemoteControl, type CswapVersionProvider } from '../core/cli/version';
import type { Account } from '../core/model/types';
import { slotLabel } from '../core/presentation/accountTree';
import { sanitizeLabel } from '../core/presentation/statusBar';
import { neutralizeLinks } from '../core/security/redact';
import type { RefreshService } from '../core/service/refreshService';
import { confirm } from './confirm';
import { showCliFailure } from './messages';
import { t } from './presentation';
import type { ProjectAccounts } from './projectAccounts';

export interface AccountAppsDependencies {
  readonly cli: Pick<CswapCli, 'openDesktop' | 'desktopFolders' | 'deleteDesktopFolder'>;
  readonly refreshService: Pick<RefreshService, 'getState'>;
  /** The installed cswap's version, when it can be read. */
  readonly cswapVersion: CswapVersionProvider;
  readonly projectAccounts: Pick<ProjectAccounts, 'startRemoteControl'>;
  readonly homeDir: string;
}

/** Says what the installed cswap is too old for, with a button that checks for its update. */
export async function offerCswapUpdate(message: string): Promise<void> {
  const update = t('Update cswap');
  if ((await vscode.window.showInformationMessage(message, update)) === update) {
    void vscode.commands.executeCommand('cswapManager.checkCswapUpdate');
  }
}

function account(deps: AccountAppsDependencies, slot: number): Account | undefined {
  return deps.refreshService.getState().snapshot?.accounts.find((candidate) => candidate.slot === slot);
}

/** True (after offering the update) when the installed cswap is older than 1.5. */
async function needsCswap15(deps: AccountAppsDependencies, message: (installed: string) => string): Promise<boolean> {
  const version = await deps.cswapVersion(supportsDesktopAndRemoteControl);
  if (supportsDesktopAndRemoteControl(version)) {
    return false;
  }
  await offerCswapUpdate(message(version?.text ?? t('unknown')));
  return true;
}

/**
 * **Open Claude Desktop as This Account** — `cswap desktop <slot>` (cswap 1.5, experimental, macOS
 * and Windows): a copy of the app on that account's own data folder, beside the normal app. The
 * window keeps its own sign-in, made there by the person once; cswap and the extension never read it.
 * cswap starts the app and ends, so it runs in the background and its outcome is told here.
 */
export async function openDesktopAs(deps: AccountAppsDependencies, slot: number): Promise<void> {
  const target = account(deps, slot);
  if (target === undefined || (await needsCswap15(deps, (installed) => t('Claude Desktop windows per account need cswap 1.5 or newer (installed: {0}).', installed)))) {
    return;
  }
  const outcome = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Cswap: opening Claude Desktop…') }, () =>
    deps.cli.openDesktop(slot),
  );
  if (!outcome.ok) {
    showCliFailure(outcome.error, deps.homeDir);
    return;
  }
  const label = sanitizeLabel(slotLabel(target, t));
  const result = outcome.value;
  if (result.kind === 'already-open') {
    vscode.window.setStatusBarMessage(t('Cswap: the Claude Desktop window of {0} is in front.', label), 5000);
    return;
  }
  if (result.firstUse) {
    void vscode.window.showInformationMessage(
      neutralizeLinks(
        t(
          'Opened a Claude Desktop window for {0} (experimental). Sign in there as {1}, once: the window keeps its own sign-in. If the browser offers to open the app after the sign-in link, cancel and choose "Log in with code".',
          label,
          sanitizeLabel(target.email ?? ''),
        ),
      ),
    );
    return;
  }
  if (result.otherAccount) {
    void vscode.window.showWarningMessage(
      neutralizeLinks(t('The Claude Desktop window of {0} was last signed in to another account. Sign out there and sign in as {1}.', label, sanitizeLabel(target.email ?? ''))),
    );
    return;
  }
  vscode.window.setStatusBarMessage(t('Cswap: opened the Claude Desktop window of {0}.', label), 5000);
}

/**
 * **Start Remote Control as This Account…** — `cswap rc <slot>` (cswap 1.5) in a terminal in the
 * project folder, like *Open Claude Code as This Account…*.
 */
export async function startRemoteControlAs(deps: AccountAppsDependencies, slot: number): Promise<void> {
  if (account(deps, slot) === undefined || (await needsCswap15(deps, (installed) => t('Remote Control from Cswap Manager needs cswap 1.5 or newer (installed: {0}).', installed)))) {
    return;
  }
  await deps.projectAccounts.startRemoteControl(slot);
}

/**
 * **Delete Claude Desktop Data of This Account…** — `cswap desktop <slot> --delete` (cswap 1.5): the
 * folder of that account's Claude Desktop window, with the window's sign-in and its list of
 * conversations. The list `cswap desktop` prints says first whether there is a folder, whether its
 * window is open (cswap refuses then) and its size, for the question.
 */
export async function deleteDesktopDataOf(deps: AccountAppsDependencies, slot: number): Promise<void> {
  const target = account(deps, slot);
  if (target === undefined || (await needsCswap15(deps, (installed) => t('Claude Desktop windows per account need cswap 1.5 or newer (installed: {0}).', installed)))) {
    return;
  }
  const label = sanitizeLabel(slotLabel(target, t));
  const listed = await deps.cli.desktopFolders();
  if (!listed.ok) {
    showCliFailure(listed.error, deps.homeDir);
    return;
  }
  const folder = listed.value.find((candidate) => candidate.slot === slot);
  if (folder === undefined || !folder.used) {
    void vscode.window.showInformationMessage(neutralizeLinks(t('{0} has no Claude Desktop data: its window was never opened.', label)));
    return;
  }
  if (folder.state === 'open') {
    void vscode.window.showWarningMessage(neutralizeLinks(t('The Claude Desktop window of {0} is open. Quit it, then delete its data.', label)));
    return;
  }
  // cswap deletes only when it is sure no window uses the folder; when it cannot tell, it refuses.
  if (folder.state === 'unknown') {
    void vscode.window.showWarningMessage(neutralizeLinks(t('cswap cannot tell whether the Claude Desktop window of {0} is open, so it deletes nothing.', label)));
    return;
  }
  const remove = t('Delete');
  const choice = await confirm(
    {
      question: neutralizeLinks(
        folder.sizeMb === undefined ? t('Delete the Claude Desktop data of {0}?', label) : t('Delete the Claude Desktop data of {0} ({1} MB)?', label, folder.sizeMb),
      ),
      detail: t("The window's sign-in and its list of conversations go with it. Opening the window again starts afresh, with a new sign-in. The account stays in cswap."),
      risky: true,
    },
    remove,
  );
  if (choice !== remove) {
    return;
  }
  const outcome = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Cswap: deleting Claude Desktop data…') }, () =>
    deps.cli.deleteDesktopFolder(slot),
  );
  if (!outcome.ok) {
    showCliFailure(outcome.error, deps.homeDir);
    return;
  }
  vscode.window.setStatusBarMessage(
    outcome.value === 'deleted' ? t('Cswap: deleted the Claude Desktop data of {0}.', label) : t('{0} has no Claude Desktop data: its window was never opened.', label),
    8000,
  );
}
