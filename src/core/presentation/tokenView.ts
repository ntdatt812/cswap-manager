import { cacheHitPct, shortModelName, shortTokenCount, TOKEN_PERIOD_HOURS, type TokenAccountTotals, type TokenReport } from '../model/tokens';
import type { AccountsSnapshot } from '../model/types';
import { accountAt } from '../model/reconcile';
import type { TokenPromptRow, TokenStrings, TokenTotalsRow, TokenView } from '../../shared/dashboardProtocol';
import { accountName, relativeAge, type PresentationOptions, type Translate } from './accountTree';
import { formatPercent } from './format';

/** What the dashboard knows about token counts: nothing asked yet, being read, read, or why not. */
export type TokenState =
  | { readonly kind: 'idle'; readonly hours: number }
  | { readonly kind: 'loading'; readonly hours: number; readonly previous?: { readonly report: TokenReport; readonly readAt: number } }
  | { readonly kind: 'ready'; readonly hours: number; readonly report: TokenReport; readonly readAt: number }
  | { readonly kind: 'error'; readonly hours: number; readonly message: string }
  | { readonly kind: 'unsupported'; readonly hours: number; readonly installed: string };

export const DEFAULT_TOKEN_HOURS = 24;

export function tokenPeriodLabel(hours: number, t: Translate): string {
  if (hours === 24) {
    return t('Last 24 hours');
  }
  return hours % 24 === 0 ? t('Last {0} days', hours / 24) : t('Last {0} hours', hours);
}

function tokenStrings(t: Translate): TokenStrings {
  return {
    heading: t('Tokens'),
    intro: t("Tokens Claude Code on this computer sent and received, per account, read by cswap from Claude Code's own logs. Prompt and reply text is never read out."),
    show: t('Show token counts'),
    reload: t('Read again'),
    loading: t('Reading Claude Code logs…'),
    updateCswap: t('Update cswap'),
    periodLabel: t('Period'),
    columnAccount: t('Account'),
    columnSent: t('Sent'),
    columnReceived: t('Received'),
    columnPrompts: t('Prompts'),
    columnCalls: t('Requests'),
    columnCacheHit: t('From cache'),
    promptsHeading: t('Recent prompts'),
    columnTime: t('Time'),
    columnProject: t('Project'),
    columnModel: t('Model'),
    columnPeak: t('Largest request'),
    empty: t('No Claude Code requests in this period.'),
  };
}

function cacheText(counts: { readonly sent: number; readonly cacheRead: number }): string {
  const pct = cacheHitPct(counts);
  // Whole percent, as `cswap tokens` prints it.
  return pct === undefined ? '–' : formatPercent(Math.round(pct));
}

function totalsRow(row: TokenAccountTotals, snapshot: AccountsSnapshot | undefined, t: Translate): TokenTotalsRow {
  const counts = {
    sent: shortTokenCount(row.sent),
    received: shortTokenCount(row.received),
    prompts: String(row.prompts),
    calls: String(row.calls),
    cacheHit: cacheText(row),
  };
  if (row.account === '?') {
    return { name: t('Account not known'), active: false, ...counts };
  }
  const slot = Number(row.account);
  const account = accountAt(snapshot, slot);
  return { slot, name: account === undefined ? t('slot {0}', slot) : accountName(account, t), active: snapshot?.active.slot === slot, ...counts };
}

function sumRow(totals: readonly TokenAccountTotals[], t: Translate): TokenTotalsRow {
  const sum = (field: 'sent' | 'received' | 'prompts' | 'calls' | 'cacheRead') => totals.reduce((total, row) => total + row[field], 0);
  // A prompt split by a switch counts once per account, so the prompts are not summed.
  return {
    name: t('Total'),
    active: false,
    total: true,
    sent: shortTokenCount(sum('sent')),
    received: shortTokenCount(sum('received')),
    prompts: '',
    calls: String(sum('calls')),
    cacheHit: cacheText({ sent: sum('sent'), cacheRead: sum('cacheRead') }),
  };
}

function promptRows(report: TokenReport, options: PresentationOptions): TokenPromptRow[] {
  const slotText = (key: string) => (key === '?' ? '?' : `#${key}`);
  return [...report.prompts].reverse().map((prompt) => ({
    when: options.formatDateTime(prompt.at),
    accounts: prompt.accounts.length === 0 ? '?' : prompt.accounts.map(slotText).join(' → '),
    project: prompt.project,
    models: prompt.models.map(shortModelName).join(', '),
    calls: String(prompt.calls),
    sent: shortTokenCount(prompt.sent),
    received: shortTokenCount(prompt.received),
    peak: shortTokenCount(prompt.peakContext),
  }));
}

function notes(report: TokenReport, t: Translate): string[] {
  const result = [t("Which account paid for a request is estimated from cswap's switch log; Anthropic's usage figures win where they disagree. Only this computer is counted, not claude.ai or other computers.")];
  const uncertainCalls = report.totals.reduce((total, row) => total + row.uncertainCalls, 0);
  if (uncertainCalls > 0) {
    const uncertainSent = report.totals.reduce((total, row) => total + row.uncertainSent, 0);
    result.push(t('{0} requests ({1} tokens sent) left within a minute after a switch and count for the new account, which may not be right.', uncertainCalls, shortTokenCount(uncertainSent)));
  }
  if (report.prompts.some((prompt) => prompt.accounts.length > 1)) {
    result.push(t('"#1 → #2": a switch came while that prompt was being answered; each request counts for the account it was sent on.'));
  }
  return result;
}

export function buildTokenView(state: TokenState, snapshot: AccountsSnapshot | undefined, options: PresentationOptions): TokenView {
  const { t } = options;
  const base = {
    hours: state.hours,
    periods: TOKEN_PERIOD_HOURS.map((hours) => ({ hours, label: tokenPeriodLabel(hours, t) })),
    strings: tokenStrings(t),
  };
  const shown = state.kind === 'ready' ? state : state.kind === 'loading' ? state.previous : undefined;
  const read =
    shown === undefined
      ? { totals: [], prompts: [], notes: [] }
      : {
          totals: [
            ...shown.report.totals.map((row) => totalsRow(row, snapshot, t)),
            ...(shown.report.totals.length > 1 ? [sumRow(shown.report.totals, t)] : []),
          ],
          prompts: promptRows(shown.report, options),
          notes: shown.report.totals.length === 0 ? [] : notes(shown.report, t),
          readText: t('read {0}', relativeAge(options.now - shown.readAt, t)),
        };
  switch (state.kind) {
    case 'idle':
    case 'loading':
    case 'ready':
      return { ...base, state: state.kind, ...read };
    case 'error':
      return { ...base, state: 'error', message: state.message, totals: [], prompts: [], notes: [] };
    case 'unsupported':
      return {
        ...base,
        state: 'unsupported',
        message: t('Token counts need cswap 1.6 or newer (installed: {0}).', state.installed),
        totals: [],
        prompts: [],
        notes: [],
      };
  }
}
