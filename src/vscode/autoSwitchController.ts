import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  AUTO_SWITCH_STRATEGIES,
  THRESHOLD_RANGE,
  ruleMatches,
  validateRuleInput,
  type AutoSwitchRuleKey,
  type AutoSwitchStrategy,
} from '../core/cli/autoSwitchRules';
import type { CswapCli } from '../core/cli/cswapCli';
import { findEvent, type AutoSwitchRules, type AutoTickResult } from '../core/model/autoSwitch';
import { relativeAge } from '../core/presentation/accountTree';
import { formatPercent } from '../core/presentation/format';
import { limitNames, limitProfileOf, switchThresholdHelp, weeklyThresholdHelp, weeklyThresholdVisible, type LimitProfile } from '../core/presentation/limits';
import {
  autoSwitchModeLabel,
  autoSwitchStrategyDetail,
  autoSwitchStrategyLabel,
  cooldownLabel,
  refreshLabel,
  sessionsAfterSwitchText,
} from '../core/presentation/quickSettings';
import { neutralizeLinks, redactText } from '../core/security/redact';
import {
  AutoSwitchService,
  ERROR_NOTICE_AFTER,
  LEASE_UNAVAILABLE,
  FileLease,
  type AutoSwitchMode,
  type AutoSwitchNotice,
  type AutoSwitchState,
} from '../core/service/autoSwitchService';
import type { OperationGate } from '../core/service/operationGate';
import type { RefreshService } from '../core/service/refreshService';
import type { SwitchService } from '../core/service/switchService';
import { renderTooltip } from './accountsTreeProvider';
import { CONFIG_SECTION, type ExtensionConfiguration } from './configuration';
import { confirm } from './confirm';
import { CswapSettings, type MenuResult } from './cswapSettings';
import type { Logger } from './logger';
import { describeCliError } from './messages';
import { CLOCK_TICK_MS, formatDateTime, t } from './presentation';
import { askWithBack, BACK, pickOne } from './quickPick';
import { STATUS_BAR_ENTRY_NAME } from './statusBarController';
import { runSwitch, type SwitchFlowDependencies } from './switchFlow';
import { Ticker } from './ticker';

export interface AutoSwitchDependencies {
  readonly context: vscode.ExtensionContext;
  readonly cli: CswapCli;
  readonly gate: OperationGate;
  readonly refreshService: RefreshService;
  readonly switchService: SwitchService;
  readonly configuration: ExtensionConfiguration;
  readonly logger: Logger;
  readonly homeDir: string;
}

/** Human text for cswap's `no-switch` reasons (from the CLI source); unknown codes are shown as-is. */
export function describeAutoReason(reason: string | undefined): string {
  switch (reason) {
    case 'below-threshold':
      return t('the active account is below the switch threshold');
    case 'cooldown':
      return t('waiting for the cooldown after the last switch');
    case 'no-qualifying-candidate':
    case 'no-viable-target':
    case 'no-candidates':
      return t('no other account has enough quota left');
    case 'stale-usage':
      return t('usage data is too old to decide');
    case 'active-usage-unknown':
    case 'reset-unknown':
    case 'no-comparison':
      return t('usage is not known well enough to decide');
    // cswap 1.3: the active account's usage cannot be read (often rate-limited).
    case 'active-usage-stale':
      return t("the active account's usage cannot be read right now; cswap waits a few checks before moving");
    case 'active-usage-refreshed':
      return t("the active account's usage was just read again; the next check decides");
    case 'no-verified-target':
      return t("the active account's usage cannot be read, and no other account has a recent reading with room");
    case 'unmanaged-active-account':
      return t('the current Claude login is not managed by cswap');
    case 'no-active-account':
      return t('there is no active account');
    case 'active-idle':
      return t('the active account is idle');
    // cswap 1.8, see `noSwitchReason`.
    case 'active-offline':
      return t('cswap cannot reach the network; it goes on when the connection is back');
    case 'live-session':
      return t('the account to move to is in use by a "cswap run" session');
    case 'active-api-key':
      return t('the active account is an API key');
    case 'already-active':
    case 'already-consuming-soonest':
    case 'already-consuming-priority':
      return t('the active account is already the preferred one');
    case undefined:
      return t('no reason given');
    default:
      return /^[a-z0-9-]{1,64}$/.test(reason) ? reason : t('no reason given');
  }
}

const modeLabel = (mode: AutoSwitchMode): string => autoSwitchModeLabel(mode, t);
const strategyLabel = (strategy: string | undefined): string => autoSwitchStrategyLabel(strategy, t);

/** The strategy that spends quota before it resets instead of letting it expire unused. */
const CONSUME_FIRST: AutoSwitchStrategy = 'consume-first';

interface SummaryParts {
  /** The check interval (default on). */
  readonly interval?: boolean;
  /** The strategy (default on). */
  readonly strategy?: boolean;
}

function rulesSummary(rules: AutoSwitchRules | undefined, show: SummaryParts = {}): string {
  if (rules === undefined) {
    return t('rules not loaded');
  }
  const parts = [t('switch at {0}', rules.threshold === undefined ? '?' : formatPercent(rules.threshold))];
  if (rules.weeklyThreshold !== undefined) {
    parts.push(t('weekly at {0}', formatPercent(rules.weeklyThreshold)));
  }
  parts.push(rules.cooldownSeconds === undefined ? t('cooldown {0}s', '?') : cooldownLabel(rules.cooldownSeconds, t));
  if (show.interval !== false) {
    parts.push(rules.intervalSeconds === undefined ? t('every {0}s', '?') : refreshLabel(rules.intervalSeconds, t));
  }
  if (show.strategy !== false) {
    parts.push(strategyLabel(rules.strategy));
  }
  return parts.join(' · ');
}

/** Status bar item, menu, notifications and lease wiring for `cswap auto`. */
export class AutoSwitchController implements vscode.Disposable {
  readonly service: AutoSwitchService;
  readonly settings: CswapSettings;
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly clock = new Ticker(() => this.render(), CLOCK_TICK_MS);

  constructor(private readonly deps: AutoSwitchDependencies) {
    const storage = deps.context.globalStorageUri.fsPath;
    const leasePath = path.join(storage, 'auto-switch.lease.json');
    const lease = new FileLease(
      {
        read: async () => {
          try {
            return await fs.readFile(leasePath, 'utf8');
          } catch {
            return undefined;
          }
        },
        write: async (content) => {
          await fs.mkdir(storage, { recursive: true });
          await fs.writeFile(leasePath, content, 'utf8');
        },
        remove: async () => {
          await fs.rm(leasePath, { force: true });
        },
      },
      vscode.env.sessionId,
      () => 3 * this.service.intervalMs(),
    );
    this.service = new AutoSwitchService({
      cli: deps.cli,
      refresher: deps.refreshService,
      gate: deps.gate,
      lease,
      onNotice: (notice) => void this.notify(notice),
    });
    this.settings = new CswapSettings({ cli: deps.cli, gate: deps.gate, refreshService: deps.refreshService, service: this.service, homeDir: deps.homeDir });
    // No id: grouped with the other Cswap items as one entry in the status bar's context menu.
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    this.item.name = STATUS_BAR_ENTRY_NAME;
    this.item.command = 'cswapManager.autoSwitch';
    this.disposables.push(
      this.item,
      this.service,
      this.service.onDidChange((state) => {
        this.logState(state);
        this.render();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(`${CONFIG_SECTION}.autoSwitch.mode`)) {
          void this.service.setMode(deps.configuration.autoSwitchMode());
        }
        if (event.affectsConfiguration(`${CONFIG_SECTION}.language`)) {
          this.render();
        }
      }),
    );
    void this.service.setMode(deps.configuration.autoSwitchMode());
    this.render();
  }

  dispose(): void {
    this.clock.dispose();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  // ---- Menu -----------------------------------------------------------------------------------

  /** @param back shows the ← Back button (the menu was opened from another list). */
  async openMenu(back = false): Promise<MenuResult> {
    for (;;) {
      const result = await this.showMenuOnce(back);
      // A sub-menu's ← Back returns here; everything else ends the menu.
      if (result !== 'again') {
        return result;
      }
    }
  }

  private async showMenuOnce(back: boolean): Promise<MenuResult | 'again'> {
    if (this.service.getState().rules === undefined) {
      // Rules are only loaded once auto-switch runs; read them so the menu shows the real strategy.
      await this.service.reloadRules();
    }
    const state = this.service.getState();
    type Item = vscode.QuickPickItem & { action: () => Promise<MenuResult>; mode?: AutoSwitchMode };
    const modeItem = (mode: AutoSwitchMode, icon: string, description: string): Item => ({
      label: `$(${icon}) ${modeLabel(mode)}`,
      description: mode === state.mode ? `${t('current')} · ${description}` : description,
      mode,
      action: async () => ((await this.chooseMode(mode)) ? 'done' : 'closed'),
    });
    const consuming = state.mode === 'switch' && state.rules?.strategy === CONSUME_FIRST;
    const atLimit = this.isSwitchingAtLimit();
    const items: Array<Item | vscode.QuickPickItem> = [
      {
        label: atLimit ? `$(debug-pause) ${t('Turn off switching when used up')}` : `$(zap) ${t('Switch when an account is used up')}`,
        description: atLimit ? t('on') : `${THRESHOLD_RANGE.max}%`,
        detail: t('Moves to another account as soon as the active one reaches {0}%, so a session is not stopped by the limit.', THRESHOLD_RANGE.max),
        action: async () => {
          await this.toggleSwitchAtLimit();
          return 'done';
        },
      },
      {
        label: `$(flame) ${t('Switch automatically, use quota before it resets')}`,
        description: consuming ? t('current') : t('recommended'),
        detail: autoSwitchStrategyDetail(CONSUME_FIRST, t),
        action: async () => {
          await this.useConsumeFirst();
          return 'done';
        },
      },
      { label: t('Mode'), kind: vscode.QuickPickItemKind.Separator },
      modeItem('off', 'circle-slash', t('nothing runs')),
      modeItem('notify', 'eye', t('check regularly and tell me when cswap would switch')),
      modeItem('switch', 'sync', t('let cswap switch accounts by itself')),
      { label: t('Tools'), kind: vscode.QuickPickItemKind.Separator },
      { label: `$(lightbulb) ${t('Strategy…')}`, description: strategyLabel(state.rules?.strategy), action: () => this.chooseStrategy() },
      {
        label: `$(beaker) ${t('Preview now')}`,
        description: t('what cswap would do right now (dry run)'),
        action: async () => {
          await this.preview();
          return 'closed';
        },
      },
      { label: `$(settings-gear) ${t('Rules…')}`, description: rulesSummary(state.rules), action: () => this.editRules() },
      {
        label: `$(output) ${t('Show log')}`,
        action: () => {
          this.deps.logger.show();
          return Promise.resolve('closed');
        },
      },
    ];
    // The current mode is highlighted, so Enter on an unchanged menu never changes anything.
    const picked = await pickOne(items, {
      title: t('Cswap Auto-Switch ({0})', modeLabel(state.mode)),
      isActive: (item) => 'mode' in item && item.mode === state.mode,
      back,
    });
    if (picked === BACK) {
      return 'back';
    }
    if (picked === undefined || !('action' in picked)) {
      return 'closed';
    }
    const result = await picked.action();
    return result === 'back' ? 'again' : result;
  }

  /** cswap's thresholds, cooldown and check interval (not the strategy); undefined until loaded. */
  rulesText(): string | undefined {
    const rules = this.service.getState().rules;
    return rules === undefined ? undefined : rulesSummary(rules, { strategy: false });
  }

  /** Returns false when the user declined turning automatic switching on. */
  async chooseMode(mode: AutoSwitchMode): Promise<boolean> {
    if (mode === 'switch' && this.deps.configuration.autoSwitchMode() !== 'switch' && !(await this.confirmAutomaticSwitching(await this.settings.read()))) {
      return false;
    }
    await this.deps.configuration.setAutoSwitchMode(mode);
    return true;
  }

  /**
   * One step to the "don't waste quota" setup: cswap's own `consume-first` strategy plus automatic
   * switching.
   */
  async useConsumeFirst(): Promise<void> {
    await this.enableWith(await this.settings.read(), [['autoswitch.strategy', CONSUME_FIRST]], CONSUME_FIRST);
  }

  /** Automatic switching at cswap's highest threshold, with the weekly line following it. */
  isSwitchingAtLimit(): boolean {
    const rules = this.service.getState().rules;
    return (
      this.deps.configuration.autoSwitchMode() === 'switch' &&
      rules?.threshold === THRESHOLD_RANGE.max &&
      (rules.weeklyThreshold === undefined || rules.weeklyThreshold === THRESHOLD_RANGE.max)
    );
  }

  /**
   * **Switch when an account is used up** (on/off in one step). On: cswap's switch threshold goes to
   * its highest value (99.9%), the weekly threshold follows it, and automatic switching starts (the
   * strategy stays as chosen). Off: automatic switching stops; the threshold stays for next time.
   */
  async toggleSwitchAtLimit(): Promise<void> {
    const rules = await this.settings.read();
    if (this.isSwitchingAtLimit()) {
      await this.deps.configuration.setAutoSwitchMode('off');
      void vscode.window.showInformationMessage(t('Automatic switching is off.'));
      return;
    }
    const writes: Array<[AutoSwitchRuleKey, string]> = [['autoswitch.threshold', String(THRESHOLD_RANGE.max)]];
    // A weekly line already at the maximum may stay; any other one is reset so it follows the threshold.
    if (rules?.weeklyThreshold !== undefined && rules.weeklyThreshold !== THRESHOLD_RANGE.max) {
      writes.push(['autoswitch.weeklyThreshold', '']);
    }
    await this.enableWith(rules, writes);
  }

  /**
   * `autoswitch.includeApiKeyAccounts`: whether auto-switch and the strategies may move onto accounts
   * added with an API key. Those bill per token instead of using a plan's quota, so it is off by default.
   */
  async chooseApiKeyAccounts(): Promise<MenuResult> {
    const rules = await this.settings.read();
    if (!(await this.settings.has(rules, 'autoswitch.includeApiKeyAccounts', t('API-key accounts')))) {
      return 'done';
    }
    return this.settings.pick(
      t('API-key accounts'),
      t('These are cswap settings; they also apply to `cswap auto` in a terminal.'),
      [
        { label: t('Skipped'), detail: t('Automatic switches never land on an account added with an API key. cswap default.'), value: false },
        { label: t('Included'), detail: t('Automatic switches may land on them. API keys are billed per token, not from a plan.'), value: true },
      ],
      rules?.includeApiKeyAccounts ?? false,
      async (include) => {
        if (include && !(await this.confirmApiKeyAccounts())) {
          return;
        }
        await this.applyRule('autoswitch.includeApiKeyAccounts', String(include));
      },
    );
  }

  private async confirmApiKeyAccounts(): Promise<boolean> {
    const proceed = t('Include Them');
    const choice = await confirm(
      {
        question: t('Let automatic switches land on API-key accounts?'),
        detail: t("Requests sent on an API key are billed per token to that key's account, not taken from a plan."),
        risky: true,
      },
      proceed,
    );
    return choice === proceed;
  }

  /**
   * `autoswitch.model`: whether per-model weekly limits (e.g. Fable) count when cswap picks an
   * account. Used by manual "most headroom" / "next available" switches and by auto-switch alike.
   */
  async chooseModel(): Promise<MenuResult> {
    const rules = await this.settings.read();
    const known = [
      ...new Set(
        (this.deps.refreshService.getState().snapshot?.accounts ?? []).flatMap((account) => (account.usage?.scoped ?? []).map((scope) => scope.name)),
      ),
    ].filter((name) => validateRuleInput('autoswitch.model', name).ok && name.toLowerCase() !== 'all');
    return this.settings.pick(
      t('Per-model limits'),
      t('These are cswap settings; they also apply to `cswap auto` in a terminal.'),
      [
        { label: t('Overall limits only'), detail: t('Compare accounts by their {0} limits only. cswap default.', limitNames(this.limits(), t)), value: '' },
        { label: t('All per-model limits'), detail: t('Also count every per-model weekly limit when picking an account.'), value: 'all' },
        ...known.map((name) => ({ label: name, detail: t('Also count the {0} weekly limit when picking an account.', name), value: name })),
      ],
      rules?.model ?? '',
      (value) => this.applyRule('autoswitch.model', value),
    );
  }

  /**
   * Picks one of cswap's auto-switch strategies (or cswap's default) and saves it in cswap's config.
   */
  async chooseStrategy(): Promise<MenuResult> {
    const rules = await this.settings.read();
    const customized = (rules?.customized ?? []).includes('autoswitch.strategy');
    return this.settings.pick<string>(
      t('Auto-switch strategy'),
      t('These are cswap settings; they also apply to `cswap auto` in a terminal.'),
      [
        ...AUTO_SWITCH_STRATEGIES.map((value) => ({
          label: `${value === CONSUME_FIRST ? '$(flame)' : '$(circle-large-outline)'} ${strategyLabel(value)}`,
          description: value,
          detail: autoSwitchStrategyDetail(value, t),
          value,
        })),
        ...(customized ? [{ label: `$(discard) ${t('Reset to default')}`, value: '' }] : []),
      ],
      rules?.strategy,
      (value) => this.applyRule('autoswitch.strategy', value),
    );
  }

  /**
   * Turns automatic switching on with these cswap rules, asking first when it is not on yet. Rules
   * already at that value are not written again; they are saved before the mode, so no tick runs
   * with the old ones.
   */
  private async enableWith(rules: AutoSwitchRules | undefined, writes: ReadonlyArray<readonly [AutoSwitchRuleKey, string]>, strategyForConfirm?: AutoSwitchStrategy): Promise<void> {
    const enabling = this.deps.configuration.autoSwitchMode() !== 'switch';
    if (enabling && !(await this.confirmAutomaticSwitching(rules, strategyForConfirm))) {
      return;
    }
    for (const [key, value] of writes) {
      if ((rules === undefined || !ruleMatches(rules, key, value)) && !(await this.applyRule(key, value))) {
        if (enabling) {
          void vscode.window.showWarningMessage(t('Automatic switching was not turned on.'));
        }
        return;
      }
    }
    if (enabling) {
      await this.deps.configuration.setAutoSwitchMode('switch');
    }
  }

  private async confirmAutomaticSwitching(loaded: AutoSwitchRules | undefined, strategy?: AutoSwitchStrategy): Promise<boolean> {
    const rules = loaded !== undefined && strategy !== undefined ? { ...loaded, strategy } : loaded;
    const consumeFirst = (strategy ?? rules?.strategy) === CONSUME_FIRST;
    const seconds = Math.round(this.service.intervalMs() / 1000);
    const proceed = t('Turn on');
    const choice = await confirm(
      {
        question: t('Turn on automatic account switching?'),
        detail: [
          consumeFirst
            ? t('While VS Code is open, cswap checks usage every {0} seconds and moves early to an account with quota left whose week resets sooner, so that quota is not wasted.', seconds)
            : t('While VS Code is open, cswap checks usage every {0} seconds and switches the active Claude Code account when it reaches the limit.', seconds),
          // The first paragraph already gives the interval, and the consume-first strategy.
          t('Rules: {0}.', rulesSummary(rules, { interval: false, strategy: !consumeFirst })),
          `${sessionsAfterSwitchText(rules?.disableAccountDialog, t)} ${t('You get a notification for every switch and can turn this off at any time.')}`,
        ],
      },
      proceed,
    );
    return choice === proceed;
  }

  async preview(): Promise<AutoTickResult | undefined> {
    const outcome = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: t('Cswap: checking what auto-switch would do…') },
      () => this.service.preview(),
    );
    if (!outcome.ok) {
      void vscode.window.showErrorMessage(neutralizeLinks(describeCliError(outcome.error)));
      return undefined;
    }
    const result = outcome.value;
    const switchEvent = findEvent(result, 'switch');
    const exhausted = findEvent(result, 'all-exhausted');
    if (switchEvent !== undefined) {
      const switchNow = t('Switch now');
      const choice = await vscode.window.showInformationMessage(
        t('Auto-switch would move from slot {0} to slot {1} now.', switchEvent.fromSlot ?? '?', switchEvent.toSlot ?? '?'),
        ...(switchEvent.toSlot === undefined ? [] : [switchNow]),
      );
      if (choice === switchNow && switchEvent.toSlot !== undefined) {
        await runSwitch(this.switchDeps(), { kind: 'slot', slot: switchEvent.toSlot });
      }
    } else if (exhausted !== undefined || result.outcome === 'blocked') {
      void vscode.window.showWarningMessage(this.blockedText(exhausted?.earliestResetAt));
    } else {
      void vscode.window.showInformationMessage(
        neutralizeLinks(t('Auto-switch would not switch now: {0}.', describeAutoReason(findEvent(result, 'no-switch')?.reason))),
      );
    }
    return result;
  }

  /** cswap's auto-switch rules; after each change the list shows again with the new values. */
  async editRules(): Promise<MenuResult> {
    // A change made here has read them back.
    for (let rules = await this.settings.read(); ; rules = await this.service.knownRules()) {
      const result = await this.editRuleOnce(rules);
      if (result !== 'again') {
        return result;
      }
    }
  }

  private async editRuleOnce(rules: AutoSwitchRules | undefined): Promise<MenuResult | 'again'> {
    const valueText = (value: number | string | undefined, suffix = '') => (value === undefined ? t('not set') : `${value}${suffix}`);
    const limits = this.limits();
    const weeklySet = rules?.weeklyThreshold !== undefined;
    const entries: Array<{ key: AutoSwitchRuleKey; label: string; value: string; help: string }> = [
      { key: 'autoswitch.threshold', label: t('Switch threshold'), value: valueText(rules?.threshold, '%'), help: switchThresholdHelp(limits, weeklySet, t) },
      ...(weeklyThresholdVisible(limits, weeklySet)
        ? [{ key: 'autoswitch.weeklyThreshold' as const, label: t('Weekly threshold'), value: valueText(rules?.weeklyThreshold, '%'), help: weeklyThresholdHelp(limits, t) }]
        : []),
      { key: 'autoswitch.cooldownSeconds', label: t('Cooldown'), value: valueText(rules?.cooldownSeconds, ' s'), help: t('Minimum time between two automatic switches.') },
      { key: 'autoswitch.intervalSeconds', label: t('Check interval'), value: valueText(rules?.intervalSeconds, ' s'), help: t('How often usage is checked while auto-switch is on.') },
      {
        key: 'autoswitch.hysteresisPct',
        label: t('Minimum advantage'),
        value: valueText(rules?.hysteresisPct, '%'),
        help: t('Auto-switch moves only to an account with at least this many percentage points more quota left than the active one, so it does not bounce between similar accounts.'),
      },
      {
        key: 'autoswitch.unhealthyTicks',
        label: t('Failed checks before skipping'),
        value: valueText(rules?.unhealthyTicks),
        help: t('After this many failed usage checks in a row, auto-switch treats an account as unhealthy and skips it.'),
      },
      { key: 'autoswitch.strategy', label: t('Strategy'), value: strategyLabel(rules?.strategy), help: t('How the next account is chosen.') },
      {
        key: 'autoswitch.includeApiKeyAccounts',
        label: t('API-key accounts'),
        value: rules?.includeApiKeyAccounts === true ? t('Included') : t('Skipped'),
        help: t('Whether automatic switches may land on accounts added with an API key, which are billed per token.'),
      },
    ];
    const picked = await pickOne(
      entries.map((entry) => ({
        label: entry.label,
        description: entry.value + ((rules?.customized ?? []).includes(entry.key) ? '' : ` · ${t('default')}`),
        detail: entry.help,
        entry,
      })),
      { title: t('Cswap auto-switch rules'), placeholder: t('These are cswap settings; they also apply to `cswap auto` in a terminal.'), back: true },
    );
    if (picked === BACK) {
      return 'back';
    }
    if (picked === undefined) {
      return 'closed';
    }
    const key = picked.entry.key;
    if (key === 'autoswitch.strategy') {
      return (await this.chooseStrategy()) === 'closed' ? 'closed' : 'again';
    }
    if (key === 'autoswitch.includeApiKeyAccounts') {
      return (await this.chooseApiKeyAccounts()) === 'closed' ? 'closed' : 'again';
    }
    const newValue = await askWithBack({
      title: picked.entry.label,
      prompt: `${picked.entry.help} ${t('Leave empty to reset to the default.')}`,
      value: '',
      validate: (input) => {
        if (input.trim() === '') {
          return undefined;
        }
        const result = validateRuleInput(key, input);
        return result.ok ? undefined : t('Enter a value in {0}.', result.range);
      },
    });
    if (newValue === BACK) {
      return 'again';
    }
    if (newValue === undefined) {
      return 'closed';
    }
    await this.applyRule(key, newValue.trim());
    return 'again';
  }

  // ---- Internals ------------------------------------------------------------------------------

  /** The limits the accounts report, so menus name only those (no 5-hour wording without one). */
  private limits(): LimitProfile {
    return limitProfileOf(this.deps.refreshService.getState().snapshot);
  }

  /** Saves one auto-switch rule and says what the rules are now. */
  private async applyRule(key: AutoSwitchRuleKey, value: string): Promise<boolean> {
    if (!(await this.settings.write(key, value))) {
      return false;
    }
    void vscode.window.showInformationMessage(neutralizeLinks(t('Cswap auto-switch rules: {0}.', rulesSummary(this.service.getState().rules))));
    return true;
  }

  private switchDeps(): SwitchFlowDependencies {
    return { ...this.deps, autoSwitch: this.service };
  }

  private blockedText(earliestResetAt: string | undefined): string {
    const epoch = earliestResetAt === undefined ? Number.NaN : Date.parse(earliestResetAt);
    return Number.isNaN(epoch)
      ? t('Cswap auto-switch: every account is at its limit.')
      : t('Cswap auto-switch: every account is at its limit. The first one resets at {0}.', formatDateTime(epoch));
  }

  private async notify(notice: AutoSwitchNotice): Promise<void> {
    switch (notice.kind) {
      case 'switched': {
        const text = t('Cswap auto-switch moved from slot {0} to slot {1}.', notice.fromSlot ?? '?', notice.toSlot ?? '?');
        if (notice.verification === 'confirmed') {
          void vscode.window.showInformationMessage(text);
        } else if (notice.verification === 'mismatch' && notice.activeSlot !== undefined) {
          void vscode.window.showWarningMessage(
            t('Cswap auto-switch reported a move to slot {0}, but slot {1} is now active.', notice.toSlot ?? '?', notice.activeSlot),
          );
        } else {
          void vscode.window.showWarningMessage(`${text} ${t('The new active account could not be confirmed yet.')}`);
        }
        return;
      }
      case 'would-switch': {
        const switchNow = t('Switch now');
        const automatic = t('Switch automatically');
        const choice = await vscode.window.showInformationMessage(
          t('Cswap auto-switch would move from slot {0} to slot {1}.', notice.fromSlot ?? '?', notice.toSlot ?? '?'),
          ...(notice.toSlot === undefined ? [] : [switchNow]),
          automatic,
        );
        if (choice === switchNow && notice.toSlot !== undefined) {
          await runSwitch(this.switchDeps(), { kind: 'slot', slot: notice.toSlot });
        } else if (choice === automatic) {
          await this.chooseMode('switch');
        }
        return;
      }
      case 'blocked':
        void vscode.window.showWarningMessage(this.blockedText(notice.earliestResetAt));
        return;
      case 'failing': {
        const reason = notice.error
          ? describeCliError(notice.error)
          : notice.message === LEASE_UNAVAILABLE
            ? t('the coordination file between VS Code windows could not be written')
            : notice.message === undefined
              ? t('unknown')
              : redactText(notice.message, { homeDir: this.deps.homeDir, maxLength: 200 });
        const log = t('Show log');
        const choice = await vscode.window.showWarningMessage(
          neutralizeLinks(t('Cswap auto-switch failed {0} times in a row: {1}', ERROR_NOTICE_AFTER, reason)),
          log,
        );
        if (choice === log) {
          this.deps.logger.show();
        }
        return;
      }
    }
  }

  private lastLoggedTick: number | undefined;

  private logState(state: AutoSwitchState): void {
    if (state.lastTickAt === undefined || state.lastTickAt === this.lastLoggedTick || state.ticking) {
      return;
    }
    this.lastLoggedTick = state.lastTickAt;
    const moved = state.lastSwitch?.at === state.lastTickAt ? ` ${state.lastSwitch.fromSlot ?? '?'} -> ${state.lastSwitch.toSlot ?? '?'}${state.lastSwitch.dryRun ? ' (dry run)' : ''}` : '';
    this.deps.logger.info(`auto-switch tick (${state.mode}): ${state.lastOutcome ?? 'unknown'}${state.lastReason ? ` [${state.lastReason}]` : ''}${moved}`);
  }

  private render(): void {
    const state = this.service.getState();
    if (state.mode === 'off') {
      this.item.hide();
      this.clock.setRunning(false);
      return;
    }
    this.clock.setRunning(true);
    // Icon only (sync = switches automatically, eye = notify only, spinning = checking now); the
    // tooltip carries the mode, rules and last check.
    const icon = state.ticking ? 'sync~spin' : state.mode === 'switch' ? 'sync' : 'eye';
    this.item.text = `$(${icon})`;
    const rows = [
      { label: t('Mode'), value: modeLabel(state.mode) },
      { label: t('Rules'), value: rulesSummary(state.rules) },
      {
        label: t('Runs in'),
        value: state.role === 'standby' ? t('another VS Code window') : state.role === 'leader' ? t('this window') : t('starting…'),
      },
    ];
    if (state.lastTickAt !== undefined) {
      const result =
        state.lastOutcome === 'error'
          ? t('error ({0} in a row)', state.consecutiveErrors)
          : state.lastSwitch?.at === state.lastTickAt
            ? state.lastSwitch.dryRun
              ? t('would switch slot {0} → {1}', state.lastSwitch.fromSlot ?? '?', state.lastSwitch.toSlot ?? '?')
              : t('switched slot {0} → {1}', state.lastSwitch.fromSlot ?? '?', state.lastSwitch.toSlot ?? '?')
            : describeAutoReason(state.lastReason);
      rows.push({ label: t('Last check'), value: `${relativeAge(Date.now() - state.lastTickAt, t)} · ${result}` });
    }
    this.item.tooltip = renderTooltip({ title: t('Cswap Auto-Switch'), rows, notes: [t('Click for options.')] });
    this.item.accessibilityInformation = { label: `${t('Cswap Auto-Switch')}: ${modeLabel(state.mode)}` };
    this.item.backgroundColor = state.consecutiveErrors >= ERROR_NOTICE_AFTER ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.item.show();
  }
}
