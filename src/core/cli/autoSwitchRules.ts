import { THRESHOLD_MAX, THRESHOLD_MIN } from '../model/accountPolicy';
import { ruleField, type AutoSwitchRules } from '../model/autoSwitch';

/**
 * cswap settings the extension may change through `cswap config set/unset`: every key of cswap 1.7's
 * `settings.SETTING_SPECS`, with the same validation cswap applies (verified with live probes). A key
 * an older cswap does not list in `config --json list` is offered as needing an update instead.
 */
export const AUTO_SWITCH_RULE_KEYS = [
  'autoswitch.threshold',
  'autoswitch.weeklyThreshold',
  'autoswitch.cooldownSeconds',
  'autoswitch.intervalSeconds',
  'autoswitch.hysteresisPct',
  'autoswitch.unhealthyTicks',
  'autoswitch.strategy',
  'autoswitch.model',
  'autoswitch.includeApiKeyAccounts',
  'claude.disableAccountDialog',
  'run.shareHistory',
  'usage.headerProbe',
  'usage.fableProbe',
  'usage.requestLog',
  'updates.check',
  'ui.theme',
  'ui.orgTag',
] as const;
export type AutoSwitchRuleKey = (typeof AUTO_SWITCH_RULE_KEYS)[number];

/** The cswap release that added a setting, for those the oldest supported cswap does not have. */
export const RULE_SINCE = {
  'autoswitch.includeApiKeyAccounts': '1.2',
  'updates.check': '1.2',
  'ui.theme': '1.2',
  'ui.orgTag': '1.2',
  'usage.requestLog': '1.3',
  'claude.disableAccountDialog': '1.6',
} as const satisfies Partial<Record<AutoSwitchRuleKey, string>>;
export type LaterRuleKey = keyof typeof RULE_SINCE;

export const AUTO_SWITCH_STRATEGIES = ['best', 'weekly-first', 'consume-first', 'priority-consume-first'] as const;
export type AutoSwitchStrategy = (typeof AUTO_SWITCH_STRATEGIES)[number];

/** `autoswitch.threshold`: cswap 1.3 accepts 40–99.9 (1.1 and 1.2 refused below 50; cswap stays the authority). */
export const THRESHOLD_RANGE = { min: THRESHOLD_MIN, max: THRESHOLD_MAX } as const;
/** `autoswitch.weeklyThreshold` kept its 50–99.9 range in cswap 1.3. */
export const WEEKLY_THRESHOLD_RANGE = { min: 50, max: 99.9 } as const;
export const INTERVAL_MIN_SECONDS = 15;
export const COOLDOWN_MAX_SECONDS = 86_400;
export const INTERVAL_MAX_SECONDS = 3_600;
export const HYSTERESIS_MAX_PCT = 50;
export const UNHEALTHY_TICKS_RANGE = { min: 1, max: 100 } as const;

/** `ui.theme`: the colours of cswap's own terminal output; `auto` follows the terminal background. */
export const CSWAP_THEMES = ['auto', 'dark', 'light'] as const;
/** `ui.orgTag`: the `[org]` tag beside accounts in cswap's output; `auto` only where accounts share an email. */
export const ORG_TAG_MODES = ['auto', 'on', 'off'] as const;

function choice(text: string, choices: readonly string[]): RuleValidation {
  return choices.includes(text) ? { ok: true, value: text } : { ok: false, range: choices.join(', ') };
}

/**
 * `autoswitch.model`: "all" or comma-separated per-model window names (e.g. "Fable"). cswap accepts
 * any non-empty string and matches names case-insensitively; the extension only lets plain names
 * through, so nothing that could be read as a flag or contain control characters reaches the CLI.
 */
const MODEL_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
const MODEL_RANGE = 'all | Fable, Opus, …';

function validateModels(text: string): RuleValidation {
  if (text.toLowerCase() === 'all') {
    return { ok: true, value: 'all' };
  }
  const names = text
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0 || names.length > 10 || names.some((name) => !MODEL_NAME.test(name))) {
    return { ok: false, range: MODEL_RANGE };
  }
  return { ok: true, value: names.join(',') };
}

export type RuleValidation = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly range: string };

/** Parses user input for one rule into the exact string cswap receives. */
export function validateRuleInput(key: AutoSwitchRuleKey, input: string): RuleValidation {
  const text = input.trim();
  switch (key) {
    case 'autoswitch.threshold':
    case 'autoswitch.weeklyThreshold': {
      const limits = key === 'autoswitch.threshold' ? THRESHOLD_RANGE : WEEKLY_THRESHOLD_RANGE;
      const range = `${limits.min}–${limits.max}`;
      if (!/^\d+(\.\d+)?$/.test(text)) {
        return { ok: false, range };
      }
      const value = Number(text);
      return value >= limits.min && value <= limits.max ? { ok: true, value: String(value) } : { ok: false, range };
    }
    case 'autoswitch.cooldownSeconds': {
      const range = `0–${COOLDOWN_MAX_SECONDS}`;
      return /^\d+$/.test(text) && Number(text) <= COOLDOWN_MAX_SECONDS ? { ok: true, value: String(Number(text)) } : { ok: false, range };
    }
    case 'autoswitch.intervalSeconds': {
      const range = `${INTERVAL_MIN_SECONDS}–${INTERVAL_MAX_SECONDS}`;
      const value = Number(text);
      return /^\d+$/.test(text) && value >= INTERVAL_MIN_SECONDS && value <= INTERVAL_MAX_SECONDS
        ? { ok: true, value: String(value) }
        : { ok: false, range };
    }
    case 'autoswitch.hysteresisPct': {
      const range = `0–${HYSTERESIS_MAX_PCT}`;
      return /^\d+(\.\d+)?$/.test(text) && Number(text) <= HYSTERESIS_MAX_PCT ? { ok: true, value: String(Number(text)) } : { ok: false, range };
    }
    case 'autoswitch.unhealthyTicks': {
      const range = `${UNHEALTHY_TICKS_RANGE.min}–${UNHEALTHY_TICKS_RANGE.max}`;
      const value = Number(text);
      return /^\d+$/.test(text) && value >= UNHEALTHY_TICKS_RANGE.min && value <= UNHEALTHY_TICKS_RANGE.max
        ? { ok: true, value: String(value) }
        : { ok: false, range };
    }
    case 'autoswitch.strategy':
      return choice(text, AUTO_SWITCH_STRATEGIES);
    case 'ui.theme':
      return choice(text, CSWAP_THEMES);
    case 'ui.orgTag':
      return choice(text, ORG_TAG_MODES);
    case 'autoswitch.model':
      return validateModels(text);
    default:
      // Every other key is an on/off setting.
      return choice(text, ['true', 'false']);
  }
}

/** Builds `config set` arguments only for allow-listed keys with values that pass validation. */
export function autoSwitchRuleArgs(key: AutoSwitchRuleKey, value: string): readonly string[] | undefined {
  if (!(AUTO_SWITCH_RULE_KEYS as readonly string[]).includes(key)) {
    return undefined;
  }
  const validated = validateRuleInput(key, value);
  return validated.ok ? ['config', 'set', key, validated.value] : undefined;
}

/** Whether the settings read back from cswap hold the value the rules editor just wrote. */
export function ruleMatches(rules: AutoSwitchRules, key: AutoSwitchRuleKey, written: string): boolean {
  if (written === '') {
    return !rules.customized.includes(key);
  }
  const field = ruleField(key);
  const actual = field === undefined ? undefined : rules[field];
  switch (typeof actual) {
    case 'string':
      return actual === written;
    case 'boolean':
      return actual === (written === 'true');
    case 'number':
      return Math.abs(actual - Number(written)) < 1e-9;
    default:
      return false;
  }
}
