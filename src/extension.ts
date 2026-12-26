import * as os from 'node:os';
import * as vscode from 'vscode';
import { CswapCli } from './core/cli/cswapCli';
import { CachedExecutableResolver, nodeResolverEnvironment, type ResolverEnvironment } from './core/cli/executableResolver';
import { PausableRunner } from './core/cli/pausableRunner';
import { NodeProcessRunner } from './core/cli/processRunner';
import { ManagementService } from './core/service/managementService';
import { OperationGate } from './core/service/operationGate';
import { RefreshService } from './core/service/refreshService';
import { SwitchService } from './core/service/switchService';
import { AccountsView } from './vscode/accountsView';
import { AutoRefreshController } from './vscode/autoRefresh';
import { AutoSwitchController } from './vscode/autoSwitchController';
import { registerCommands } from './vscode/commands';
import { useThemedDialogsOnce } from './vscode/dialogStyle';
import { SignInRunner } from './vscode/signIn';
import { SignInReminders } from './vscode/signInReminders';
import type { CliVersion, CswapVersionProvider } from './core/cli/version';
import { CONFIG_SECTION, ExtensionConfiguration } from './vscode/configuration';
import { DashboardController } from './vscode/dashboardPanel';
import { configureLocalization } from './vscode/l10n';
import { Logger } from './vscode/logger';
import { applyDisplayNames } from './core/model/displayNames';
import { PriorityStore } from './core/service/priorityStore';
import { CrossWindowSync } from './vscode/crossWindowSync';
import { CswapUpdateCheck } from './vscode/cswapUpdateCheck';
import { CswapInstaller } from './vscode/cswapInstall';
import { UsageHistoryStore } from './vscode/usageHistoryStore';
import { AccountAdder } from './vscode/addAccountFlow';
import { watchNotifications } from './vscode/notifications';
import { ProjectAccounts } from './vscode/projectAccounts';
import { keepPickersOpenOnFocusLoss, onDidShowPicker, type ShownPicker } from './vscode/quickPick';
import { ShownNotices } from './vscode/shownNotices';
import { StatusBarController } from './vscode/statusBarController';

/** Exposed only when running under the extension test harness. */
export interface TestApi {
  readonly refreshService: RefreshService;
  readonly switchService: SwitchService;
  readonly managementService: ManagementService;
  readonly accountsView: AccountsView;
  readonly dashboard: DashboardController;
  readonly autoSwitch: AutoSwitchController;
  readonly statusBar: StatusBarController;
  readonly crossWindow: CrossWindowSync;
  readonly usageHistory: UsageHistoryStore;
  /** The title of each picker the extension shows, as it is shown. */
  readonly onDidShowPicker: vscode.Event<ShownPicker>;
}

export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const homeDir = os.homedir();
  const logger = new Logger(homeDir);
  const configuration = new ExtensionConfiguration();
  configureLocalization(context.extensionPath, configuration.language());
  // Registered before any view so the new language is loaded before they re-render.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${CONFIG_SECTION}.language`)) {
        configureLocalization(context.extensionPath, configuration.language());
      }
    }),
  );
  const resolverEnvironment: ResolverEnvironment = {
    ...nodeResolverEnvironment(),
    // PATH entries inside an open folder are not searched (cswap and the installers); read on every
    // lookup, so folders added or removed later count.
    get workspaceFolders() {
      return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    },
  };
  const resolver = new CachedExecutableResolver(() => configuration.cliPath(), resolverEnvironment);
  // Held while the cswap update replaces cswap's files.
  const cswapRunner = new PausableRunner(new NodeProcessRunner());

  const cli = new CswapCli({
    runner: cswapRunner,
    resolveExecutable: () => resolver.resolve(),
    onExecutableMissing: () => resolver.invalidate(),
    settings: () => configuration.cliRunSettings(),
    workingDirectory: homeDir,
    baseEnv: process.env,
    homeDir,
    onCommandFinished: (meta, error) => logger.commandFinished(meta, error),
  });
  // Display names (VS Code settings) and priorities (`cswap priority`, absent from list --json) are
  // added to every snapshot.
  const priorities = new PriorityStore(
    () => cli.priorities(),
    () => refreshService.redecorate(),
    (message) => logger.warn(message),
  );
  const refreshService = new RefreshService({
    cli,
    decorate: (snapshot) => priorities.apply(applyDisplayNames(snapshot, configuration.displayNameMap())),
  });
  const gate = new OperationGate();
  const switchService = new SwitchService(cli, refreshService, gate);
  const managementService = new ManagementService(cli, refreshService, gate);
  const firstLoad = refreshService.onDidChange((state) => {
    if (state.snapshot !== undefined && !state.refreshing) {
      firstLoad.dispose();
      void priorities.load();
    }
  });
  const autoRefresh = new AutoRefreshController(refreshService, configuration);
  const accountsView = new AccountsView({ refreshService, configuration, autoRefresh });
  const autoSwitch = new AutoSwitchController({ context, cli, gate, refreshService, switchService, configuration, logger, homeDir });
  const crossWindow = new CrossWindowSync(context.globalStorageUri, refreshService, logger);
  const updateCheck = new CswapUpdateCheck({
    context,
    cli,
    resolver,
    environment: resolverEnvironment,
    gate,
    cswapRunner,
    refreshService,
    logger,
    homeDir,
    enabled: () => configuration.checkCswapUpdates(),
    // The extension test host uses the machine's real cswap: it may only be offered an update.
    automatic: () => context.extensionMode !== vscode.ExtensionMode.Test && configuration.autoUpdateCswap(),
  });
  const projectAccounts = new ProjectAccounts({ cli, resolver, refreshService, gate, logger, homeDir });
  let versionRead: CliVersion | undefined;
  const cswapVersion: CswapVersionProvider = async (enough) => {
    const known = versionRead ?? updateCheck.getState().current;
    if (enough(known)) {
      return known;
    }
    const read = await cli.version();
    versionRead = read.ok ? read.value : known;
    return versionRead;
  };
  const signIn = new SignInRunner({ resolver, refreshService, cswapVersion, homeDir, logger, memento: context.globalState });
  const signInReminders = new SignInReminders({ memento: context.globalState, refreshService, configuration, signIn });
  const statusBar = new StatusBarController({ refreshService, switchService, configuration, autoRefresh, signInReminders });
  const shown = new ShownNotices(context.globalState);
  const accountAdder = new AccountAdder({ refreshService, managementService, gate, homeDir, signIn, shown });
  // The extension test host runs on the machine's real accounts: their notices (a login that has
  // expired, say) would land in the tests' stubs, so they stay off there.
  const testHost = context.extensionMode === vscode.ExtensionMode.Test;
  const notifications = testHost ? new vscode.Disposable(() => undefined) : watchNotifications(shown, refreshService, configuration, signIn, signInReminders);
  if (testHost) {
    keepPickersOpenOnFocusLoss();
  }
  const cswapInstaller = new CswapInstaller({ resolver, environment: resolverEnvironment, refreshService, logger });
  const usageHistory = new UsageHistoryStore(context.globalStorageUri, refreshService, logger, () => configuration.usageHistory());
  // Out of the way of start-up: one check shortly after activation, then at most daily.
  // Not in the extension test host: its tests build their own update checks, and a real offer
  // popping up 30 s in would take the focus from a picker a test is driving.
  const updateTimer = context.extensionMode === vscode.ExtensionMode.Test ? undefined : setTimeout(() => void updateCheck.check(), 30_000);
  // The test host keeps VS Code's own dialog style; tests call this with a stand-in state.
  if (context.extensionMode !== vscode.ExtensionMode.Test) {
    void useThemedDialogsOnce(context.globalState);
  }
  const dashboard = new DashboardController({
    extensionUri: context.extensionUri,
    autoSwitch: autoSwitch.service,
    refreshService,
    switchService,
    managementService,
    gate,
    configuration,
    autoRefresh,
    logger,
    homeDir,
    usageHistory,
    cli,
    cswapVersion,
  });

  context.subscriptions.push(
    logger,
    firstLoad,
    managementService,
    managementService.onDidApply((event) => priorities.onApplied(event)),
    refreshService,
    switchService,
    gate,
    autoRefresh,
    accountsView,
    statusBar,
    dashboard,
    autoSwitch,
    crossWindow,
    accountAdder,
    signIn,
    signInReminders,
    notifications,
    cswapInstaller,
    usageHistory,
    { dispose: () => clearTimeout(updateTimer) },
    // A cswap found before may now lie inside an open folder: look it up again on next use.
    vscode.workspace.onDidChangeWorkspaceFolders(() => resolver.invalidate()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(`${CONFIG_SECTION}.displayNames`)) {
        refreshService.redecorate();
      }
      if (event.affectsConfiguration(`${CONFIG_SECTION}.cliPath`)) {
        resolver.invalidate();
        versionRead = undefined;
        logger.info('cliPath setting changed; executable will be re-resolved.');
        void refreshService.refresh({ requireFresh: true });
      }
    }),
    ...registerCommands({ context, cli, resolver, refreshService, switchService, managementService, gate, configuration, accountsView, dashboard, autoSwitch, statusBar, updateCheck, projectAccounts, accountAdder, signIn, signInReminders, cswapVersion, cswapInstaller, usageHistory, homeDir }),
  );

  return context.extensionMode === vscode.ExtensionMode.Test ? { refreshService, switchService, managementService, accountsView, dashboard, autoSwitch, statusBar, crossWindow, usageHistory, onDidShowPicker } : undefined;
}

export function deactivate(): void {
  // Disposables registered in activate() are cleaned up by VS Code.
}
