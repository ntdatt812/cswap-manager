import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  AUTO_SWITCH_STRATEGIES,
  CSWAP_THEMES,
  ORG_TAG_MODES,
  THRESHOLD_RANGE,
  ruleMatches,
  ruleUpdate,
  validateRuleInput,
  type AutoSwitchRuleKey,
  type AutoSwitchStrategy,
} from '../core/cli/autoSwitchRules';
import type { CswapCli } from '../core/cli/cswapCli';
import { findEvent, knowsSetting, type AutoSwitchRules, type AutoTickResult } from '../core/model/autoSwitch';
import { relativeAge } from '../core/presentation/accountTree';
import { formatPercent } from '../core/presentation/format';
import { limitNames, limitProfileOf, switchThresholdHelp, weeklyThresholdHelp, weeklyThresholdVisible, type LimitProfile } from '../core/presentation/limits';
import {
  autoSwitchModeLabel,
  autoSwitchStrategyDetail,
  autoSwitchStrategyLabel,
  cooldownLabel,
  cswapThemeLabel,
  orgTagLabel,
  refreshLabel,
  sessionsAfterSwitchText,
  shareHistoryOn,
  tokenUsageLabel,
  tokenUsageLevel,
  type TokenUsageLevel,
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
import { offerCswapUpdate } from './accountApps';
import { CONFIG_SECTION, type ExtensionConfiguration } from './configuration';
import { confirm } from './confirm';
import type { Logger } from './logger';
import { describeCliError } from './messages';
import { CLOCK_TICK_MS, formatDateTime, t } from './presentation';
import { askWithBack, BACK, pickOne } from './quickPick';
import { STATUS_BAR_ENTRY_NAME } from './statusBarController';
import { runSwitch } from './switchFlow';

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

/**
 * How a menu ended: `back` (the ← Back button), `done` (an action finished; a caller such as Quick
 * Settings shows its own list again) or `closed` (dismissed, or it handed over to other UI).
 */
export type MenuResult = 'back' | 'done' | 'closed';

export interface MenuOptions {
  /** Show the ← Back button (the menu was opened from another list). */
  readonly back?: boolean;
}

/** Status bar item, menu, notifications and lease wiring for `cswap auto`. */
export class AutoSwitchController implements vscode.Disposable {
  readonly service: AutoSwitchService;
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private clock: ReturnType<typeof setInterval> | undefined;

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
    if (this.clock !== undefined) {
      clearInterval(this.clock);
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  // ---- Menu -----------------------------------------------------------------------------------

  async openMenu(options: MenuOptions = {}): Promise<MenuResult> {
    for (;;) {
      const result = await this.showMenuOnce(options);
      // A sub-menu's ← Back returns here; everything else ends the menu.
      if (result !== 'again') {
        return result;
      }
    }
  }

  private async showMenuOnce(options: MenuOptions): Promise<MenuResult | 'again'> {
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
      { label: `$(lightbulb) ${t('Strategy…')}`, description: strategyLabel(state.rules?.strategy), action: () => this.chooseStrategy({ back: true }) },
      {
        label: `$(beaker) ${t('Preview now')}`,
        description: t('what cswap would do right now (dry run)'),
        action: async () => {
          await this.preview();
          return 'closed';
        },
      },
      { label: `$(settings-gear) ${t('Rules…')}`, description: rulesSummary(state.rules), action: () => this.editRules({ back: true }) },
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
      back: options.back === true,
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
    if (mode === 'switch' && this.deps.configuration.autoSwitchMode() !== 'switch' && !(await this.confirmAutomaticSwitching(await this.freshRules()))) {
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
    await this.enableWith(await this.freshRules(), [['autoswitch.strategy', CONSUME_FIRST]], CONSUME_FIRST);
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
    const rules = await this.freshRules();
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

  /** `run.shareHistory`: whether accounts opened with `cswap run` see one shared conversation history. */
  async chooseShareHistory(options: MenuOptions = {}): Promise<MenuResult> {
    // Shared is cswap's default, also assumed when its settings cannot be read.
    const current = shareHistoryOn(await this.freshRules()) ?? true;
    return this.pickSetting(
      t('Chat history across accounts'),
      t('These are cswap settings; they also apply to `cswap run` in a terminal.'),
      [
        { label: t('Shared'), detail: t('Every account opened with "Open Claude Code as…" sees the same conversations (/resume) and prompt history. cswap default.'), value: true },
        { label: t('Separate per account'), detail: t('Each account keeps its own conversations.'), value: false },
      ],
      current,
      options,
      (value) => this.applyRule('run.shareHistory', String(value)),
    );
  }

  /**
   * `usage.headerProbe` / `usage.fableProbe`: the usage endpoint never answers a setup-token account,
   * so cswap can read its usage from a 1-token request's headers instead, which spends quota.
   */
  async chooseTokenUsage(options: MenuOptions = {}): Promise<MenuResult> {
    const rules = await this.freshRules();
    const limits = this.limits();
    return this.pickSetting<TokenUsageLevel>(
      t('Usage of token accounts'),
      t('Only for accounts added with a setup-token. These are cswap settings.'),
      [
        { label: t('Off'), detail: t('Setup-token accounts show "usage unavailable". cswap default.'), value: 'off' },
        { label: tokenUsageLabel('haiku', t, limits), detail: t('Each check sends a 1-token Haiku request from that account.'), value: 'haiku' },
        { label: tokenUsageLabel('fable', t, limits), detail: t('Also a 1-token Fable request per check, which spends Fable quota.'), value: 'fable' },
      ],
      tokenUsageLevel(rules),
      options,
      async (level) => {
        // Fable first when turning off, Haiku first when turning on: the Fable probe needs the Haiku one.
        const writes: Array<[AutoSwitchRuleKey, string]> = [
          ['usage.headerProbe', String(level !== 'off')],
          ['usage.fableProbe', String(level === 'fable')],
        ];
        for (const [key, value] of level === 'off' ? writes.reverse() : writes) {
          if (rules !== undefined && ruleMatches(rules, key, value)) {
            continue;
          }
          if (!(await this.applyRule(key, value))) {
            break;
          }
        }
      },
    );
  }

  /**
   * `claude.disableAccountDialog` (cswap 1.6). Claude Code ties an open session to the account that
   * started it: after a switch each session stops and asks, and one working in the background is
   * ended. cswap can turn that question off in Claude Code's own settings.json, for sessions started
   * afterwards; their conversation then goes on, on the new account. Asked before turning it on.
   */
  async chooseAccountDialog(options: MenuOptions = {}): Promise<MenuResult> {
    const rules = await this.freshRules();
    if (!(await this.hasSetting(rules, 'claude.disableAccountDialog', t('Open sessions after a switch'), '1.6'))) {
      return 'done';
    }
    return this.pickSetting(
      t('Open sessions after a switch'),
      t("A cswap setting that changes Claude Code's settings.json, for sessions started afterwards."),
      [
        {
          label: t('Ask first'),
          detail: t('Claude Code default. After a switch each open session stops and asks whether to go on with the new account; one working in the background is ended.'),
          value: false,
        },
        {
          label: t('Carry on without asking'),
          detail: t('Open sessions keep working, on the account switched to, which gets their conversation so far.'),
          value: true,
        },
      ],
      rules?.disableAccountDialog ?? false,
      options,
      async (carryOn) => {
        if (carryOn && !(await this.confirmCarryOn())) {
          return;
        }
        if (await this.applyRule('claude.disableAccountDialog', String(carryOn))) {
          void vscode.window.showInformationMessage(
            carryOn
              ? t('Claude Code sessions started from now on carry on after a switch. Restart the open ones for it to apply to them.')
              : t('Claude Code sessions started from now on ask again after a switch.'),
          );
        }
      },
    );
  }

  private async confirmCarryOn(): Promise<boolean> {
    const proceed = t('Carry On');
    const choice = await confirm(
      {
        question: t('Let Claude Code sessions carry on after a switch?'),
        detail: [
          t("cswap sets CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 in Claude Code's own settings.json."),
          t('A session started from then on keeps working after a switch, on the new account, and that account gets the conversation so far. Sessions already open keep asking until restarted; an organization that limits data retention may still ask.'),
        ],
      },
      proceed,
    );
    return choice === proceed;
  }

  /** `usage.requestLog` (cswap 1.3): one line per usage request in cswap's log, to trace a refused (429) reading. */
  async chooseRequestLog(options: MenuOptions = {}): Promise<MenuResult> {
    const rules = await this.freshRules();
    if (!(await this.hasSetting(rules, 'usage.requestLog', t('Usage request log'), '1.3'))) {
      return 'done';
    }
    return this.pickSetting(
      t('Usage request log'),
      t('A cswap setting, for tracing why usage readings fail.'),
      [
        { label: t('Off'), detail: t('cswap default.'), value: false },
        {
          label: t('On'),
          detail: t("cswap writes one line per usage request to its log file (account slot, request id), no tokens. For a report to cswap's author when readings keep failing."),
          value: true,
        },
      ],
      rules?.requestLog ?? false,
      options,
      (value) => this.applyRule('usage.requestLog', String(value)),
    );
  }

  /**
   * `autoswitch.includeApiKeyAccounts`: whether auto-switch and the strategies may move onto accounts
   * added with an API key. Those bill per token instead of using a plan's quota, so it is off by default.
   */
  async chooseApiKeyAccounts(options: MenuOptions = {}): Promise<MenuResult> {
    const rules = await this.freshRules();
    if (!(await this.hasSetting(rules, 'autoswitch.includeApiKeyAccounts', t('API-key accounts'), '1.2'))) {
      return 'done';
    }
    return this.pickSetting(
      t('API-key accounts'),
      t('These are cswap settings; they also apply to `cswap auto` in a terminal.'),
      [
        { label: t('Skipped'), detail: t('Automatic switches never land on an account added with an API key. cswap default.'), value: false },
        { label: t('Included'), detail: t('Automatic switches may land on them. API keys are billed per token, not from a plan.'), value: true },
      ],
      rules?.includeApiKeyAccounts ?? false,
      options,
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

  /** `ui.theme` and `ui.orgTag`: how cswap's own output looks in a terminal (`cswap run`, sign-in, `cswap list`). */
  async chooseTerminalLook(options: MenuOptions = {}): Promise<MenuResult> {
    let focus: 'ui.theme' | 'ui.orgTag' = 'ui.theme';
    for (;;) {
      const rules = await this.freshRules();
      const picked = await pickOne(
        [
          { label: `$(paintcan) ${t('Colours')}`, description: cswapThemeLabel(rules?.theme, t), key: 'ui.theme' as const },
          { label: `$(organization) ${t('[org] tag beside accounts')}`, description: orgTagLabel(rules?.orgTag, t), key: 'ui.orgTag' as const },
        ],
        {
          title: t('cswap in the terminal'),
          placeholder: t('These are cswap settings for its own output in a terminal.'),
          back: options.back === true,
          isActive: (item) => item.key === focus,
        },
      );
      if (picked === BACK) {
        return 'back';
      }
      if (picked === undefined) {
        return 'closed';
      }
      focus = picked.key;
      if (!(await this.hasSetting(rules, picked.key, picked.key === 'ui.theme' ? t('Colours') : t('[org] tag beside accounts'), '1.2'))) {
        return 'done';
      }
      const result =
        picked.key === 'ui.theme'
          ? await this.pickSetting(
              t('Colours'),
              t('Colours of cswap output in a terminal.'),
              CSWAP_THEMES.map((value) => ({ label: cswapThemeLabel(value, t), ...(value === 'auto' ? { detail: t('cswap asks the terminal for its background colour.') } : {}), value })),
              rules?.theme,
              { back: true },
              (value) => this.applyRule('ui.theme', value),
            )
          : await this.pickSetting(
              t('[org] tag beside accounts'),
              t('Marks accounts of an organization in cswap output.'),
              ORG_TAG_MODES.map((value) => ({ label: orgTagLabel(value, t), value })),
              rules?.orgTag,
              { back: true },
              (value) => this.applyRule('ui.orgTag', value),
            );
      if (result === 'closed') {
        return 'closed';
      }
    }
  }

  /** `updates.check`: cswap's own daily look at PyPI, which prints a hint in its terminal output. */
  async toggleCswapUpdateHint(): Promise<void> {
    const rules = await this.freshRules();
    // A toggle needs the current value: never write one guessed from settings that did not load.
    if (rules === undefined || (knowsSetting(rules, 'updates.check') && rules.updatesCheck === undefined)) {
      void vscode.window.showWarningMessage(t('cswap settings could not be read; try again or check Cswap: Show Diagnostics.'));
      return;
    }
    if (await this.hasSetting(rules, 'updates.check', t("Update hint in cswap's output"), '1.2')) {
      await this.applyRule('updates.check', String(rules.updatesCheck === false));
    }
  }

  /** Whether the installed cswap has this setting; offers the update when it does not. */
  private async hasSetting(rules: AutoSwitchRules | undefined, key: AutoSwitchRuleKey, name: string, since: string): Promise<boolean> {
    if (knowsSetting(rules, key)) {
      return true;
    }
    await offerCswapUpdate(t('"{0}" needs cswap {1} or newer.', name, since));
    return false;
  }

  /**
   * `autoswitch.model`: whether per-model weekly limits (e.g. Fable) count when cswap picks an
   * account. Used by manual "most headroom" / "next available" switches and by auto-switch alike.
   */
  async chooseModel(options: MenuOptions = {}): Promise<MenuResult> {
    const rules = await this.freshRules();
    const known = [
      ...new Set(
        (this.deps.refreshService.getState().snapshot?.accounts ?? []).flatMap((account) => (account.usage?.scoped ?? []).map((scope) => scope.name)),
      ),
    ].filter((name) => validateRuleInput('autoswitch.model', name).ok && name.toLowerCase() !== 'all');
    return this.pickSetting(
      t('Per-model limits'),
      t('These are cswap settings; they also apply to `cswap auto` in a terminal.'),
      [
        { label: t('Overall limits only'), detail: t('Compare accounts by their {0} limits only. cswap default.', limitNames(this.limits(), t)), value: '' },
        { label: t('All per-model limits'), detail: t('Also count every per-model weekly limit when picking an account.'), value: 'all' },
        ...known.map((name) => ({ label: name, detail: t('Also count the {0} weekly limit when picking an account.', name), value: name })),
      ],
      rules?.model ?? '',
      options,
      (value) => this.applyRule('autoswitch.model', value),
    );
  }

  /**
   * Picks one of cswap's auto-switch strategies (or cswap's default) and saves it in cswap's config.
   */
  async chooseStrategy(options: MenuOptions = {}): Promise<MenuResult> {
    const rules = await this.freshRules();
    const customized = (rules?.customized ?? []).includes('autoswitch.strategy');
    return this.pickSetting<string>(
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
      options,
      (value) => this.applyRule('autoswitch.strategy', value),
    );
  }

  /**
   * A one-of-many cswap setting: the current value is marked and highlighted, ← Back when asked for,
   * and `save` runs only when the choice differs from the current value.
   */
  private async pickSetting<T>(
    title: string,
    placeholder: string,
    choices: Array<vscode.QuickPickItem & { readonly value: T }>,
    current: T | undefined,
    options: MenuOptions,
    save: (value: T) => Promise<unknown>,
  ): Promise<MenuResult> {
    const items = choices.map((item) => (item.value === current ? { ...item, description: t('current') } : item));
    const picked = await pickOne(items, { title, placeholder, isActive: (item) => item.value === current, back: options.back === true });
    if (picked === BACK) {
      return 'back';
    }
    if (picked === undefined) {
      return 'closed';
    }
    if (picked.value !== current) {
      await save(picked.value);
    }
    return 'done';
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

  /** cswap's settings read again, or the last ones known when they cannot be read. */
  private async freshRules(): Promise<AutoSwitchRules | undefined> {
    return (await this.service.reloadRules()) ?? this.service.getState().rules;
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
  async editRules(options: MenuOptions = {}): Promise<MenuResult> {
    for (;;) {
      const result = await this.editRuleOnce(options);
      if (result !== 'again') {
        return result;
      }
    }
  }

  private async editRuleOnce(options: MenuOptions): Promise<MenuResult | 'again'> {
    const rules = await this.freshRules();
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
      { title: t('Cswap auto-switch rules'), placeholder: t('These are cswap settings; they also apply to `cswap auto` in a terminal.'), back: options.back === true },
    );
    if (picked === BACK) {
      return 'back';
    }
    if (picked === undefined) {
      return 'closed';
    }
    const key = picked.entry.key;
    if (key === 'autoswitch.strategy') {
      return (await this.chooseStrategy({ back: true })) === 'closed' ? 'closed' : 'again';
    }
    if (key === 'autoswitch.includeApiKeyAccounts') {
      return (await this.chooseApiKeyAccounts({ back: true })) === 'closed' ? 'closed' : 'again';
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

  /** Saves one rule in cswap's config and verifies it by reading the config back. */
  private async applyRule(key: AutoSwitchRuleKey, value: string): Promise<boolean> {
    const outcome = await this.deps.gate.run(async () => {
      if (value === '') {
        return this.deps.cli.resetAutoSwitchRule(key);
      }
      const validated = validateRuleInput(key, value);
      if (!validated.ok) {
        return undefined;
      }
      return this.deps.cli.setAutoSwitchRule(ruleUpdate(key, validated.value));
    });
    if (outcome === undefined) {
      void vscode.window.showInformationMessage(t('Another cswap operation is in progress. Try again when it finishes.'));
      return false;
    }
    if (!outcome.ok) {
      const detail = outcome.error.detail ? ` ${outcome.error.detail}` : '';
      void vscode.window.showErrorMessage(neutralizeLinks(`${describeCliError(outcome.error)}${detail}`));
      return false;
    }
    const rules = await this.service.reloadRules();
    if (rules === undefined) {
      void vscode.window.showWarningMessage(t('The rule was saved, but cswap settings could not be read back.'));
      return false;
    }
    this.render();
    if (!ruleMatches(rules, key, value)) {
      void vscode.window.showWarningMessage(t('cswap accepted the change, but reading the settings back shows a different value.'));
      return false;
    }
    // Other settings need no message: the list they were picked from shows the new value.
    if (key.startsWith('autoswitch.')) {
      void vscode.window.showInformationMessage(neutralizeLinks(t('Cswap auto-switch rules: {0}.', rulesSummary(rules))));
    }
    return true;
  }

  private switchDeps() {
    const { refreshService, switchService, configuration, homeDir } = this.deps;
    return { refreshService, switchService, configuration, homeDir, sessionsCarryOn: () => this.service.getState().rules?.disableAccountDialog };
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
      if (this.clock !== undefined) {
        clearInterval(this.clock);
        this.clock = undefined;
      }
      return;
    }
    this.clock ??= setInterval(() => this.render(), CLOCK_TICK_MS);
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
