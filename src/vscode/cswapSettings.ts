import * as vscode from 'vscode';
import {
  CSWAP_THEMES,
  ORG_TAG_MODES,
  RULE_SINCE,
  ruleMatches,
  type AutoSwitchRuleKey,
  type LaterRuleKey,
} from '../core/cli/autoSwitchRules';
import type { CswapCli } from '../core/cli/cswapCli';
import { knowsSetting, type AutoSwitchRules } from '../core/model/autoSwitch';
import { limitProfileOf } from '../core/presentation/limits';
import { cswapThemeLabel, orgTagLabel, shareHistoryOn, tokenUsageLabel, tokenUsageLevel, type TokenUsageLevel } from '../core/presentation/quickSettings';
import type { AutoSwitchService } from '../core/service/autoSwitchService';
import type { OperationGate } from '../core/service/operationGate';
import type { RefreshService } from '../core/service/refreshService';
import { offerCswapUpdate } from './accountApps';
import { confirm } from './confirm';
import { showBusy, showCliFailure } from './messages';
import { t } from './presentation';
import { BACK, pickOne } from './quickPick';

/**
 * How a menu ended: `back` (the ← Back button), `done` (an action finished; a caller such as Quick
 * Settings shows its own list again) or `closed` (dismissed, or it handed over to other UI).
 */
export type MenuResult = 'back' | 'done' | 'closed';

export interface CswapSettingsDependencies {
  readonly cli: Pick<CswapCli, 'setAutoSwitchRule' | 'resetAutoSwitchRule'>;
  readonly gate: OperationGate;
  readonly refreshService: Pick<RefreshService, 'getState'>;
  /** Keeps cswap's settings as last read. */
  readonly service: Pick<AutoSwitchService, 'getState' | 'reloadRules' | 'knownRules'>;
  readonly homeDir: string;
}

/**
 * cswap's own settings (`cswap config`): reading them, changing one, and the screens for those that
 * have nothing to do with auto-switch. Every screen has a ← Back button to the list it came from.
 */
export class CswapSettings {
  constructor(private readonly deps: CswapSettingsDependencies) {}

  /** cswap's settings read again, or the last ones known when they cannot be read. */
  async read(): Promise<AutoSwitchRules | undefined> {
    return (await this.deps.service.reloadRules()) ?? this.deps.service.getState().rules;
  }

  /** Saves one setting in cswap's config (an empty value resets it) and verifies it by reading the config back. */
  async write(key: AutoSwitchRuleKey, value: string): Promise<boolean> {
    const outcome = await this.deps.gate.run(() => (value === '' ? this.deps.cli.resetAutoSwitchRule(key) : this.deps.cli.setAutoSwitchRule(key, value)));
    if (outcome === undefined) {
      showBusy();
      return false;
    }
    if (!outcome.ok) {
      showCliFailure(outcome.error, this.deps.homeDir);
      // cswap may have saved it all the same (a timeout), and the menu shows its list again.
      await this.deps.service.reloadRules();
      return false;
    }
    const rules = await this.deps.service.reloadRules();
    if (rules === undefined) {
      void vscode.window.showWarningMessage(t('The rule was saved, but cswap settings could not be read back.'));
      return false;
    }
    if (!ruleMatches(rules, key, value)) {
      void vscode.window.showWarningMessage(t('cswap accepted the change, but reading the settings back shows a different value.'));
      return false;
    }
    return true;
  }

  /** Whether the installed cswap has this setting; offers the update when it does not. */
  async has(rules: AutoSwitchRules | undefined, key: LaterRuleKey, name: string): Promise<boolean> {
    if (knowsSetting(rules, key)) {
      return true;
    }
    await offerCswapUpdate(t('"{0}" needs cswap {1} or newer.', name, RULE_SINCE[key]));
    return false;
  }

  /**
   * A one-of-many cswap setting: the current value is marked and highlighted, there is a ← Back button,
   * and `save` runs only when the choice differs from the current value.
   */
  async pick<T>(
    title: string,
    placeholder: string,
    choices: Array<vscode.QuickPickItem & { readonly value: T }>,
    current: T | undefined,
    save: (value: T) => Promise<unknown>,
  ): Promise<MenuResult> {
    const items = choices.map((item) => (item.value === current ? { ...item, description: t('current') } : item));
    const picked = await pickOne(items, { title, placeholder, isActive: (item) => item.value === current, back: true });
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

  /** `run.shareHistory`: whether accounts opened with `cswap run` see one shared conversation history. */
  async chooseShareHistory(): Promise<MenuResult> {
    // Shared is cswap's default, also assumed when its settings cannot be read.
    const current = shareHistoryOn(await this.read()) ?? true;
    return this.pick(
      t('Chat history across accounts'),
      t('These are cswap settings; they also apply to `cswap run` in a terminal.'),
      [
        { label: t('Shared'), detail: t('Every account opened with "Open Claude Code as…" sees the same conversations (/resume) and prompt history. cswap default.'), value: true },
        { label: t('Separate per account'), detail: t('Each account keeps its own conversations.'), value: false },
      ],
      current,
      (value) => this.write('run.shareHistory', String(value)),
    );
  }

  /**
   * `usage.headerProbe` / `usage.fableProbe`: the usage endpoint never answers a setup-token account,
   * so cswap can read its usage from a 1-token request's headers instead, which spends quota.
   */
  async chooseTokenUsage(): Promise<MenuResult> {
    const rules = await this.read();
    const limits = limitProfileOf(this.deps.refreshService.getState().snapshot);
    return this.pick<TokenUsageLevel>(
      t('Usage of token accounts'),
      t('Only for accounts added with a setup-token. These are cswap settings.'),
      [
        { label: t('Off'), detail: t('Setup-token accounts show "usage unavailable". cswap default.'), value: 'off' },
        { label: tokenUsageLabel('haiku', t, limits), detail: t('Each check sends a 1-token Haiku request from that account.'), value: 'haiku' },
        { label: tokenUsageLabel('fable', t, limits), detail: t('Also a 1-token Fable request per check, which spends Fable quota.'), value: 'fable' },
      ],
      tokenUsageLevel(rules),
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
          if (!(await this.write(key, value))) {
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
  async chooseAccountDialog(): Promise<MenuResult> {
    const rules = await this.read();
    if (!(await this.has(rules, 'claude.disableAccountDialog', t('Open sessions after a switch')))) {
      return 'done';
    }
    return this.pick(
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
      async (carryOn) => {
        if (carryOn && !(await this.confirmCarryOn())) {
          return;
        }
        if (await this.write('claude.disableAccountDialog', String(carryOn))) {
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
  async chooseRequestLog(): Promise<MenuResult> {
    const rules = await this.read();
    if (!(await this.has(rules, 'usage.requestLog', t('Usage request log')))) {
      return 'done';
    }
    return this.pick(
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
      (value) => this.write('usage.requestLog', String(value)),
    );
  }

  /** `ui.theme` and `ui.orgTag`: how cswap's own output looks in a terminal (`cswap run`, sign-in, `cswap list`). */
  async chooseTerminalLook(): Promise<MenuResult> {
    let focus: 'ui.theme' | 'ui.orgTag' = 'ui.theme';
    // A change below has read them back.
    for (let rules = await this.read(); ; rules = await this.deps.service.knownRules()) {
      const picked = await pickOne(
        [
          { label: `$(paintcan) ${t('Colours')}`, description: cswapThemeLabel(rules?.theme, t), key: 'ui.theme' as const },
          { label: `$(organization) ${t('[org] tag beside accounts')}`, description: orgTagLabel(rules?.orgTag, t), key: 'ui.orgTag' as const },
        ],
        {
          title: t('cswap in the terminal'),
          placeholder: t('These are cswap settings for its own output in a terminal.'),
          back: true,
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
      if (!(await this.has(rules, picked.key, picked.key === 'ui.theme' ? t('Colours') : t('[org] tag beside accounts')))) {
        return 'done';
      }
      const result =
        picked.key === 'ui.theme'
          ? await this.pick(
              t('Colours'),
              t('Colours of cswap output in a terminal.'),
              CSWAP_THEMES.map((value) => ({ label: cswapThemeLabel(value, t), ...(value === 'auto' ? { detail: t('cswap asks the terminal for its background colour.') } : {}), value })),
              rules?.theme,
              (value) => this.write('ui.theme', value),
            )
          : await this.pick(
              t('[org] tag beside accounts'),
              t('Marks accounts of an organization in cswap output.'),
              ORG_TAG_MODES.map((value) => ({ label: orgTagLabel(value, t), value })),
              rules?.orgTag,
              (value) => this.write('ui.orgTag', value),
            );
      if (result === 'closed') {
        return 'closed';
      }
    }
  }

  /** `updates.check`: cswap's own daily look at PyPI, which prints a hint in its terminal output. */
  async toggleUpdateHint(): Promise<void> {
    const rules = await this.read();
    // A toggle needs the current value: never write one guessed from settings that did not load.
    if (rules === undefined || (knowsSetting(rules, 'updates.check') && rules.updatesCheck === undefined)) {
      void vscode.window.showWarningMessage(t('cswap settings could not be read; try again or check Cswap: Show Diagnostics.'));
      return;
    }
    if (await this.has(rules, 'updates.check', t("Update hint in cswap's output"))) {
      await this.write('updates.check', String(rules.updatesCheck === false));
    }
  }
}
