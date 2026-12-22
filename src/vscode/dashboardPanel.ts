import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { HostToWebview, WebviewToHost } from '../shared/dashboardProtocol';
import type { CswapCli } from '../core/cli/cswapCli';
import { supportsTokenCounts, type CswapVersionProvider } from '../core/cli/version';
import { accountAt } from '../core/model/reconcile';
import { buildDashboardModel } from '../core/presentation/dashboard';
import { buildTokenView, DEFAULT_TOKEN_HOURS, type TokenState } from '../core/presentation/tokenView';
import { assessFreshness, type RefreshService } from '../core/service/refreshService';
import type { AutoSwitchService } from '../core/service/autoSwitchService';
import type { ManagementService } from '../core/service/managementService';
import type { OperationGate } from '../core/service/operationGate';
import type { SwitchService } from '../core/service/switchService';
import { parseWebviewMessage } from '../core/webview/messages';
import type { AutoRefreshController } from './autoRefresh';
import { CONFIG_SECTION, type ExtensionConfiguration } from './configuration';
import type { Logger } from './logger';
import { currentLanguage, currentLocale } from './l10n';
import { CLOCK_TICK_MS, presentationOptions, t } from './presentation';
import { runAccountAction } from './manageFlow';
import { describeCliError } from './messages';
import { runSwitch } from './switchFlow';
import { Ticker } from './ticker';
import type { UsageHistoryStore } from './usageHistoryStore';

export interface DashboardDependencies {
  readonly extensionUri: vscode.Uri;
  readonly refreshService: RefreshService;
  readonly switchService: SwitchService;
  readonly managementService: ManagementService;
  readonly gate: OperationGate;
  readonly configuration: ExtensionConfiguration;
  readonly autoRefresh: AutoRefreshController;
  readonly logger: Logger;
  readonly homeDir: string;
  /** Mode and cswap strategy for the overview card. */
  readonly autoSwitch: AutoSwitchService;
  /** Recorded readings for each account's "Last 7 days". */
  readonly usageHistory: UsageHistoryStore;
  /** `cswap tokens` for the token counts, read when asked for. */
  readonly cli: Pick<CswapCli, 'tokenCounts'>;
  readonly cswapVersion: CswapVersionProvider;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Static shell; all content is rendered by the bundled script from posted, host-built data. */
export function dashboardHtml(webview: vscode.Webview, extensionUri: vscode.Uri, nonce: string, language: string): string {
  const script = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'dashboard.js')).toString();
  const style = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'dashboard.css')).toString();
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `style-src ${webview.cspSource}`,
    `img-src ${webview.cspSource}`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="${escapeAttribute(language)}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${escapeAttribute(style)}">
<title>${escapeAttribute(t('Cswap Dashboard'))}</title>
</head>
<body>
<main id="app" aria-busy="true"></main>
<script nonce="${escapeAttribute(nonce)}" src="${escapeAttribute(script)}"></script>
</body>
</html>`;
}

/** The requests that only run a command. The page names a request; which command it runs is decided here. */
const COMMAND_OF: Partial<Record<WebviewToHost['type'], string>> = {
  openSettings: 'cswapManager.quickSettings',
  openAutoSwitch: 'cswapManager.autoSwitch',
  showDiagnostics: 'cswapManager.showDiagnostics',
  signInAgain: 'cswapManager.signInExpired',
  updateCswap: 'cswapManager.checkCswapUpdate',
};

const VIEW_TYPE = 'cswapManager.dashboard';

/** How long VS Code gets to hand over a tab it kept before the tab counts as left behind. */
const HAND_OVER_MS = 2000;

/** Dashboard tabs in this window. VS Code prefixes the view type of a tab's webview. */
function dashboardTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter((tab) => tab.input instanceof vscode.TabInputWebview && (tab.input.viewType === VIEW_TYPE || tab.input.viewType.endsWith(`-${VIEW_TYPE}`)));
}

/** Singleton dashboard panel: posts host-built state and handles allow-listed webview requests. */
export class DashboardController implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private panelDisposables: vscode.Disposable[] = [];
  private readonly disposables: vscode.Disposable[] = [];
  private readonly clock = new Ticker(() => this.postState(), CLOCK_TICK_MS);
  private pendingPost: ReturnType<typeof setTimeout> | undefined;
  private pendingSelection: number | undefined;
  /** Kept while VS Code runs: reading the logs again is a button away. */
  private tokens: TokenState = { kind: 'idle', hours: DEFAULT_TOKEN_HOURS };
  /** Stops a token read (cswap scans every log of the period) when the panel closes. */
  private tokensRead: AbortController | undefined;
  private handOver: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly deps: DashboardDependencies) {
    this.disposables.push(
      deps.refreshService.onDidChange(() => this.schedulePost()),
      deps.switchService.onDidChangeSwitching(() => this.schedulePost()),
      deps.gate.onDidChange(() => this.schedulePost()),
      deps.autoSwitch.onDidChange(() => this.schedulePost()),
      deps.autoRefresh.onDidChangeSchedule(() => this.schedulePost()),
      deps.usageHistory.onDidChange(() => this.schedulePost()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(CONFIG_SECTION)) {
          this.schedulePost();
        }
      }),
      // After a window reload VS Code brings the tab back and asks for its content.
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
        deserializeWebviewPanel: (panel) => {
          this.restore(panel);
          return Promise.resolve();
        },
      }),
      vscode.window.tabGroups.onDidChangeTabs(() => this.replaceLeftBehind()),
    );
    this.replaceLeftBehind();
  }

  isOpen(): boolean {
    return this.panel !== undefined;
  }

  show(slot?: number): void {
    if (slot !== undefined) {
      this.pendingSelection = slot;
    }
    if (this.panel) {
      // A hidden panel's webview reloads on reveal; its 'ready' message flushes the selection then.
      const wasVisible = this.panel.visible;
      this.panel.reveal();
      if (wasVisible) {
        this.flushSelection();
      }
      return;
    }
    this.open({ viewColumn: vscode.ViewColumn.Active });
  }

  /** A new panel. It takes the place of a tab that is there without one: not shown yet, or left behind. */
  private open(where: { readonly viewColumn: vscode.ViewColumn; readonly preserveFocus?: boolean }): void {
    const leftover = dashboardTabs();
    this.adopt(vscode.window.createWebviewPanel(VIEW_TYPE, t('Cswap Dashboard'), where, { ...this.webviewOptions(), retainContextWhenHidden: false }));
    if (leftover.length > 0) {
      void vscode.window.tabGroups.close(leftover, true);
    }
  }

  /**
   * VS Code hands a tab over after a window reload, but not after **Restart Extensions**, as for an
   * extension update: the tab stays, and nothing answers its page any more. One in view that has not
   * been handed over in time is therefore replaced where it is.
   */
  private replaceLeftBehind(): void {
    const inView = () => dashboardTabs().find((tab) => tab.isActive);
    if (this.panel !== undefined || this.handOver !== undefined || inView() === undefined) {
      return;
    }
    this.handOver = setTimeout(() => {
      this.handOver = undefined;
      const tab = inView();
      if (this.panel === undefined && tab !== undefined) {
        this.open({ viewColumn: tab.group.viewColumn, preserveFocus: true });
      }
    }, HAND_OVER_MS);
  }

  /**
   * Fills a tab VS Code brought back. Its options are set again, because an update moves the
   * extension to another folder and the old one may no longer be read from. The page keeps its own
   * selection, sort order and open sections (`setState`).
   */
  private restore(panel: vscode.WebviewPanel): void {
    if (this.panel !== undefined) {
      panel.dispose();
      return;
    }
    panel.webview.options = this.webviewOptions();
    this.adopt(panel);
  }

  private webviewOptions(): vscode.WebviewOptions {
    return {
      enableScripts: true,
      enableCommandUris: false,
      localResourceRoots: [vscode.Uri.joinPath(this.deps.extensionUri, 'dist', 'webview'), vscode.Uri.joinPath(this.deps.extensionUri, 'media')],
    };
  }

  private adopt(panel: vscode.WebviewPanel): void {
    panel.iconPath = vscode.Uri.joinPath(this.deps.extensionUri, 'resources', 'cswap.svg');
    panel.webview.html = dashboardHtml(panel.webview, this.deps.extensionUri, randomBytes(16).toString('base64'), currentLanguage());
    this.panel = panel;
    this.panelDisposables = [
      panel.webview.onDidReceiveMessage((raw: unknown) => void this.handleMessage(raw)),
      panel.onDidChangeViewState(() => this.onVisibilityChanged()),
      panel.onDidDispose(() => this.onPanelDisposed()),
    ];
    this.onVisibilityChanged();
  }

  /** Validates and dispatches a webview message. Returns whether it was accepted. */
  async handleMessage(raw: unknown): Promise<boolean> {
    const message = parseWebviewMessage(raw);
    if (message === undefined) {
      this.deps.logger.warn('Ignored an invalid message from the dashboard webview.');
      return false;
    }
    switch (message.type) {
      case 'ready':
        this.postState();
        this.flushSelection();
        return true;
      case 'refresh':
        void this.deps.refreshService.refresh();
        return true;
      case 'switchToAccount':
        if (!this.isKnownSlot(message.slot)) {
          this.deps.logger.warn('Ignored a dashboard switch request for an unknown slot.');
          return false;
        }
        void runSwitch(this.deps, { kind: 'slot', slot: message.slot });
        return true;
      case 'switchStrategy':
        void runSwitch(this.deps, { kind: 'strategy', strategy: message.strategy });
        return true;
      case 'manageAccount':
        if (!this.isKnownSlot(message.slot)) {
          this.deps.logger.warn('Ignored a dashboard account action for an unknown slot.');
          return false;
        }
        void runAccountAction(this.deps, message.action, message.slot);
        return true;
      case 'loadTokens':
        void this.loadTokens(message.hours);
        return true;
      default: {
        const command = COMMAND_OF[message.type];
        if (command === undefined) {
          return false;
        }
        await vscode.commands.executeCommand(command);
        return true;
      }
    }
  }

  private isKnownSlot(slot: number): boolean {
    const { snapshot } = this.deps.refreshService.getState();
    return snapshot !== undefined && accountAt(snapshot, slot) !== undefined;
  }

  /** `cswap tokens --json` for the period; one read at a time. */
  private async loadTokens(hours: number): Promise<void> {
    const { cli, cswapVersion } = this.deps;
    if (this.tokens.kind === 'loading') {
      return;
    }
    // Marked as loading before the first await, so a second click meanwhile is ignored.
    const previous = this.tokens.kind === 'ready' ? { report: this.tokens.report, readAt: this.tokens.readAt } : undefined;
    this.tokens = { kind: 'loading', hours, ...(previous === undefined ? {} : { previous }) };
    this.postState();
    const read = new AbortController();
    this.tokensRead = read;
    let next: TokenState;
    try {
      const version = await cswapVersion(supportsTokenCounts);
      if (!supportsTokenCounts(version)) {
        next = { kind: 'unsupported', hours, installed: version?.text ?? t('unknown') };
      } else {
        const outcome = await cli.tokenCounts(hours, read.signal);
        next = outcome.ok
          ? { kind: 'ready', hours, report: outcome.value, readAt: Date.now() }
          : { kind: 'error', hours, message: describeCliError(outcome.error) };
      }
    } catch {
      next = { kind: 'error', hours, message: t('Token counts could not be read.') };
    } finally {
      if (this.tokensRead === read) {
        this.tokensRead = undefined;
      }
    }
    // A read stopped by closing the panel leaves nothing behind: the panel starts afresh next time.
    if (!read.signal.aborted) {
      this.tokens = next;
      this.postState();
    }
  }

  dispose(): void {
    clearTimeout(this.handOver);
    this.panel?.dispose();
    this.onPanelDisposed();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private onVisibilityChanged(): void {
    const visible = this.panel?.visible === true;
    this.deps.autoRefresh.setConsumer('dashboard', visible);
    this.clock.setRunning(visible);
    if (visible) {
      this.postState();
    }
  }

  private onPanelDisposed(): void {
    if (this.tokensRead !== undefined) {
      this.tokensRead.abort();
      this.tokensRead = undefined;
      this.tokens = { kind: 'idle', hours: this.tokens.hours };
    }
    for (const disposable of this.panelDisposables) {
      disposable.dispose();
    }
    this.panelDisposables = [];
    this.panel = undefined;
    this.cancelPendingPost();
    this.onVisibilityChanged();
  }

  private post(message: HostToWebview): void {
    void this.panel?.webview.postMessage(message);
  }

  private flushSelection(): void {
    if (this.pendingSelection !== undefined && this.panel !== undefined) {
      if (this.pendingPost !== undefined) {
        // The page must know the account before it can select it.
        this.postState();
      }
      this.post({ type: 'select', slot: this.pendingSelection });
      this.pendingSelection = undefined;
    }
  }

  /** One change often comes as several events in a row; the page is drawn once for all of them. */
  private schedulePost(): void {
    this.pendingPost ??= setTimeout(() => this.postState(), 0);
  }

  private cancelPendingPost(): void {
    clearTimeout(this.pendingPost);
    this.pendingPost = undefined;
  }

  private postState(): void {
    this.cancelPendingPost();
    if (this.panel === undefined || !this.panel.visible) {
      return;
    }
    const { refreshService, switchService, configuration } = this.deps;
    const state = refreshService.getState();
    const options = presentationOptions(configuration);
    const auto = this.deps.autoSwitch.getState();
    const locale = currentLocale();
    const nextRefreshAt = this.deps.autoRefresh.nextRefreshAt();
    const usageHistory = configuration.usageHistory() ? this.deps.usageHistory.current() : undefined;
    const model = buildDashboardModel(state, {
      ...options,
      freshness: assessFreshness(state, options.now, configuration.staleAfterMs()),
      switching: switchService.isSwitching() || this.deps.gate.isBusy(),
      describeError: describeCliError,
      autoSwitch: { mode: configuration.autoSwitchMode(), strategy: auto.rules?.strategy },
      formatDecimal: (value) => value.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
      ...(nextRefreshAt === undefined ? {} : { nextRefreshAt }),
      ...(usageHistory === undefined ? {} : { usageHistory }),
    });
    // Keep the tab title in the chosen language after a language change.
    this.panel.title = t('Cswap Dashboard');
    this.post({ type: 'state', model: { ...model, tokens: buildTokenView(this.tokens, state.snapshot, options) } });
  }
}
