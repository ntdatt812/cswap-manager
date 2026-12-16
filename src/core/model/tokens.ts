import { isRecord, parseJsonDocument } from './json';
import type { ParseResult } from './parsers';

/**
 * `cswap tokens --json` (cswap 1.6, schema 1): how many tokens Claude Code on this computer sent and
 * received, read by cswap from Claude Code's own session logs. Totals are per account; each request
 * is credited to the account that was active when it was sent, which cswap estimates from its switch
 * log. Only numbers, model ids, times and project folder names come back, never prompt or reply text.
 */
export interface TokenCounts {
  /** Input + cache-read + cache-write tokens: everything the requests carried to the model. */
  readonly sent: number;
  /** Output tokens. */
  readonly received: number;
  readonly calls: number;
}

export interface TokenAccountTotals extends TokenCounts {
  /** The slot as cswap writes it (`"3"`), or `"?"` when the account could not be told. */
  readonly account: string;
  readonly prompts: number;
  readonly cacheRead: number;
  /** Requests sent within a minute after a switch: credited to the new account, which may be wrong. */
  readonly uncertainCalls: number;
  readonly uncertainSent: number;
}

export interface TokenPrompt extends TokenCounts {
  /** When the prompt was sent (epoch ms). */
  readonly at: number;
  /** Every account that paid for the prompt's requests, the one that answered first first. */
  readonly accounts: readonly string[];
  /** The working directory's folder name (`~` for the home folder); empty when unknown. */
  readonly project: string;
  readonly cacheRead: number;
  /** The largest single request: how big the conversation got while answering. */
  readonly peakContext: number;
  readonly models: readonly string[];
}

export interface TokenReport {
  readonly hours: number;
  /** Slot order, the unknown account last. */
  readonly totals: readonly TokenAccountTotals[];
  /** Oldest first, as cswap lists them. */
  readonly prompts: readonly TokenPrompt[];
}

/** Look-back periods offered, in hours; cswap clamps to 0.1–192. */
export const TOKEN_PERIOD_HOURS: readonly number[] = [24, 72, 168];
export const TOKEN_MAX_HOURS = 192;
/** Prompts asked for: enough for a useful list, small enough for the output limit. */
export const TOKEN_PROMPT_LIMIT = 50;

const ACCOUNT_KEY = /^(\d{1,6}|\?)$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,79}$/;

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** A slot key: digits, or `?`; anything else (which cswap does not write) is dropped. */
function accountKey(value: unknown): string | undefined {
  return typeof value === 'string' && ACCOUNT_KEY.test(value) ? value : undefined;
}

function accountOrder(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (a === '?' || b === '?') {
    return a === '?' ? 1 : -1;
  }
  return Number(a) - Number(b);
}

function readTotals(raw: unknown): TokenAccountTotals[] {
  if (!isRecord(raw)) {
    return [];
  }
  return Object.entries(raw)
    .flatMap(([key, row]) => {
      const account = accountKey(key);
      if (account === undefined || !isRecord(row)) {
        return [];
      }
      return [
        {
          account,
          sent: count(row['sent']),
          received: count(row['received']),
          calls: count(row['calls']),
          prompts: count(row['prompts']),
          cacheRead: count(row['cacheRead']),
          uncertainCalls: count(row['uncertainCalls']),
          uncertainSent: count(row['uncertainSent']),
        },
      ];
    })
    .sort((a, b) => accountOrder(a.account, b.account));
}

/**
 * The prompt's accounts. JSON objects with number-like keys come back in numeric order, so the order
 * cswap wrote is lost; the account that answered first (`account`) is put first again.
 */
function promptAccounts(first: unknown, shares: unknown): string[] {
  const head = accountKey(first);
  const rest = isRecord(shares)
    ? Object.keys(shares)
        .map(accountKey)
        .filter((key): key is string => key !== undefined && key !== head)
        .sort(accountOrder)
    : [];
  return head === undefined ? rest : [head, ...rest];
}

/** A folder name only: path separators and control characters cannot come through. */
function projectName(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const name = value.split(/[\\/]/).pop() ?? '';
  return name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80);
}

/** `{model id: requests}` in the order the models were first used; only plain ids come through. */
function modelIds(raw: unknown): string[] {
  return isRecord(raw) ? Object.keys(raw).filter((model) => MODEL_ID.test(model)) : [];
}

function readPrompt(raw: unknown): TokenPrompt | undefined {
  if (!isRecord(raw) || typeof raw['ts'] !== 'string') {
    return undefined;
  }
  const at = Date.parse(raw['ts']);
  if (!Number.isFinite(at)) {
    return undefined;
  }
  return {
    at,
    accounts: promptAccounts(raw['account'], raw['accounts']),
    project: projectName(raw['project']),
    calls: count(raw['calls']),
    sent: count(raw['sent']),
    received: count(raw['received']),
    cacheRead: count(raw['cacheRead']),
    peakContext: count(raw['peakContext']),
    models: modelIds(raw['models']),
  };
}

export function parseTokenReport(stdout: string): ParseResult<TokenReport> {
  const document = parseJsonDocument(stdout);
  if (!document.ok) {
    return { ok: false, reason: 'invalid-json', message: 'cswap tokens did not print JSON.' };
  }
  const root = document.value;
  if (!isRecord(root) || !isRecord(root['totals']) || !Array.isArray(root['prompts'])) {
    return { ok: false, reason: 'unexpected-shape', message: 'Unrecognized cswap tokens output.' };
  }
  const hours = typeof root['hours'] === 'number' && Number.isFinite(root['hours']) ? root['hours'] : 0;
  return {
    ok: true,
    value: {
      hours,
      totals: readTotals(root['totals']),
      prompts: root['prompts'].map(readPrompt).filter((prompt): prompt is TokenPrompt => prompt !== undefined),
    },
  };
}

/** `cswap tokens --json --hours N --limit N` from validated numbers only. */
export function tokensArgs(hours: number, limit: number = TOKEN_PROMPT_LIMIT): readonly string[] | undefined {
  if (!Number.isFinite(hours) || hours <= 0 || hours > TOKEN_MAX_HOURS || !Number.isSafeInteger(limit) || limit < 0 || limit > 500) {
    return undefined;
  }
  return ['tokens', '--json', '--hours', String(hours), '--limit', String(limit)];
}

/** "1.2M", "45.2k", "812": cswap's own short form (`tokens.human`). */
export function shortTokenCount(value: number): string {
  if (value >= 1e6) {
    return `${(value / 1e6).toFixed(1)}M`;
  }
  if (value >= 1e3) {
    return `${(value / 1e3).toFixed(1)}k`;
  }
  return value.toFixed(0);
}

/** "claude-opus-5-5" → "opus 5.5" (cswap's `tokens.short_model`). */
export function shortModelName(model: string): string {
  return model.replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2');
}

/** Share of sent tokens that came from the prompt cache, in percent; undefined when nothing was sent. */
export function cacheHitPct(counts: { readonly sent: number; readonly cacheRead: number }): number | undefined {
  return counts.sent > 0 ? (counts.cacheRead / counts.sent) * 100 : undefined;
}
