import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { autoSwitchRuleArgs, ruleUpdate, validateRuleInput } from '../../src/core/cli/autoSwitchRules';
import {
  CswapCli,
  DESKTOP_MIN_TIMEOUT_MS,
  desktopDeleteArgs,
  isPrefillEmail,
  parseDesktopDeleteOutput,
  parseDesktopList,
  signInArgs,
} from '../../src/core/cli/cswapCli';
import type { ProcessResult, ProcessRunOptions, ProcessRunner } from '../../src/core/cli/processRunner';
import { parseCliVersion, supportsTokenCounts } from '../../src/core/cli/version';
import { knowsSetting, parseAutoSwitchRules } from '../../src/core/model/autoSwitch';
import { parseListOutput } from '../../src/core/model/parsers';
import { buildSnapshot } from '../../src/core/model/reconcile';
import { parseTokenReport, shortModelName, shortTokenCount, tokensArgs, type TokenReport } from '../../src/core/model/tokens';
import type { Account } from '../../src/core/model/types';
import { usableAgainAt, type PresentationOptions, type Translate } from '../../src/core/presentation/accountTree';
import { availability, DEFAULT_THRESHOLDS, sortAccounts } from '../../src/core/presentation/format';
import { accountDialogLabel, cswapSettingValue, sessionsAfterSwitchText } from '../../src/core/presentation/quickSettings';
import { buildTokenView, tokenPeriodLabel } from '../../src/core/presentation/tokenView';
import { parseWebviewMessage } from '../../src/core/webview/messages';
import { fixture } from '../helpers/fixtures';

const t: Translate = (message, ...args) => message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
const NOW = Date.parse('2026-12-16T03:00:00Z');

class Runner implements ProcessRunner {
  readonly calls: Array<{ args: readonly string[]; options: ProcessRunOptions }> = [];
  constructor(private readonly stdout: string) {}
  run(_file: string, args: readonly string[], options: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push({ args, options });
    return Promise.resolve({ kind: 'exited', exitCode: 0, signal: null, stdout: this.stdout, stderr: '', durationMs: 3 });
  }
}

const cliWith = (stdout: string) => {
  const runner = new Runner(stdout);
  const cli = new CswapCli({
    runner,
    resolveExecutable: () => Promise.resolve({ ok: true, path: 'C:\\bin\\cswap.exe', source: 'path' }),
    settings: () => ({ timeoutMs: 10_000, maxOutputBytes: 64_000 }),
    workingDirectory: 'C:\\Users\\dev',
    baseEnv: {},
    homeDir: 'C:\\Users\\dev',
  });
  return { cli, runner };
};

describe('cswap login options (1.3)', () => {
  it('adds the way to sign in, and pre-fills an address only for a new account', () => {
    assert.deepEqual(signInArgs(undefined, { method: 'link' }), ['login']);
    assert.deepEqual(signInArgs(undefined, { method: 'browser' }), ['login', '--browser']);
    assert.deepEqual(signInArgs(3, { method: 'sso' }), ['login', '3', '--sso']);
    assert.deepEqual(signInArgs(undefined, { method: 'sso', email: 'bob@example.com' }), ['login', '--sso', '--email', 'bob@example.com']);
    // cswap refuses --email beside a slot: it uses the stored address itself.
    assert.deepEqual(signInArgs(3, { email: 'bob@example.com' }), ['login', '3']);
  });

  it('lets only a plain address through, never something read as a flag or a token placeholder', () => {
    assert.equal(isPrefillEmail('bob.smith+work@mail.example.co'), true);
    for (const bad of [undefined, '', '-x@example.com', '--help', 'bob@example', 'bob example@x.com', 'bob@ex ample.com', 'slot-3@token.local', `${'a'.repeat(250)}@x.com`]) {
      assert.equal(isPrefillEmail(bad), false, String(bad));
    }
    assert.deepEqual(signInArgs(undefined, { email: '--browser' }), ['login']);
  });
});

describe('Claude Desktop data (1.5)', () => {
  // `cswap desktop` with no account, as cswap 1.7 prints it (`cli._print_desktop_windows`).
  const LIST = [
    '\u001b[1mClaude Desktop windows:\u001b[0m',
    '  1: alice@example.com  \u001b[2mnever opened\u001b[0m',
    '  2: bob@example.com    closed     123 MB',
    '     \u001b[2mLast signed in as Account-3 (carol@example.com), not bob@example.com.\u001b[0m',
    '  3: carol@example.com  open         5 MB',
    '  4: dan@example.com    unknown     40 MB',
    '\u001b[33mWarning: this system cannot tell which windows are open, so open windows are not marked.\u001b[0m',
    'Open one with: cswap desktop <NUM|EMAIL>',
    '',
  ].join('\n');

  it('reads which folders exist, whether a window runs on them and their size, and not the emails', () => {
    const folders = parseDesktopList(LIST);
    assert.deepEqual(folders, {
      ok: true,
      value: [
        { slot: 1, used: false },
        { slot: 2, used: true, state: 'closed', sizeMb: 123 },
        { slot: 3, used: true, state: 'open', sizeMb: 5 },
        { slot: 4, used: true, state: 'unknown', sizeMb: 40 },
      ],
    });
    assert.equal(JSON.stringify(folders).includes('@'), false);
    assert.deepEqual(parseDesktopList('\u001b[2mNo accounts are managed yet.\u001b[0m\n'), { ok: true, value: [] });
    assert.equal(parseDesktopList('Usage: cswap ...').ok, false);
  });

  it('reads the deletion that follows the [y/N] question on the same line, and refuses a cancel', () => {
    const asked = "Delete the Claude Desktop folder of Account-2 (bob@example.com) (123 MB)? Its window's sign-in and its list of conversations go with it. [y/N] ";
    assert.deepEqual(parseDesktopDeleteOutput(`${asked}\u001b[36mDeleted\u001b[0m C:\\Users\\dev\\.claude-swap-backup\\desktop\\b0b\n`), { ok: true, value: 'deleted' });
    assert.deepEqual(parseDesktopDeleteOutput('\u001b[2mAccount-2 (bob@example.com) has no Claude Desktop folder\u001b[0m\n'), { ok: true, value: 'no-folder' });
    assert.equal(parseDesktopDeleteOutput(`${asked}\u001b[2mCancelled\u001b[0m\n`).ok, false);
  });

  it('deletes only a validated slot, answering the question on stdin', async () => {
    assert.deepEqual(desktopDeleteArgs(2), ['desktop', '2', '--delete']);
    assert.equal(desktopDeleteArgs(0), undefined);
    const { cli, runner } = cliWith('[y/N] Deleted C:\\x\n');
    const outcome = await cli.deleteDesktopFolder(2);
    assert.deepEqual(outcome.ok && outcome.value, 'deleted');
    assert.deepEqual(runner.calls[0]?.args, ['desktop', '2', '--delete']);
    assert.equal(runner.calls[0]?.options.input, 'y\n');
    const refused = await cli.deleteDesktopFolder(-1);
    assert.equal(refused.ok ? 'ok' : refused.error.kind, 'invalid-request');
    assert.equal(runner.calls.length, 1);
  });
});

describe('cswap tokens (1.6)', () => {
  // Shaped like cswap 1.7 `cli._tokens_json`.
  const REPORT = JSON.stringify({
    schemaVersion: 1,
    hours: 24,
    accountsEstimated: true,
    totals: {
      '?': { sent: 1000, received: 10, calls: 1, prompts: 1, cacheRead: 0, uncertainCalls: 0, uncertainSent: 0 },
      '10': { sent: 2_000_000, received: 45_200, calls: 12, prompts: 3, cacheRead: 1_500_000, uncertainCalls: 2, uncertainSent: 30_000 },
      '2': { sent: 50_000, received: 812, calls: 4, prompts: 2, cacheRead: 0, uncertainCalls: 0, uncertainSent: 0 },
      'not a slot': { sent: 1 },
    },
    prompts: [
      {
        ts: '2026-12-16T01:00:00Z',
        account: '2',
        accounts: { '2': { calls: 4, sent: 50_000, received: 812 } },
        project: 'CswapManager',
        calls: 4,
        sent: 50_000,
        received: 812,
        cacheRead: 0,
        peakContext: 30_000,
        models: { 'claude-opus-5-5': 4 },
      },
      {
        ts: '2026-12-16T02:00:00Z',
        account: '10',
        accounts: { '2': { calls: 1, sent: 1, received: 1 }, '10': { calls: 11, sent: 1, received: 1 } },
        project: 'C:\\Users\\dev\\work\\site\u0007',
        calls: 12,
        sent: 2_000_000,
        received: 45_200,
        cacheRead: 1_500_000,
        peakContext: 180_000,
        models: { 'claude-sonnet-5-5': 11, 'not a model id!': 1 },
      },
      { ts: 'yesterday', account: '2', accounts: {}, calls: 1 },
    ],
  });

  it('reads totals in slot order with the unknown account last, and prompts with their accounts in the order they paid', () => {
    const report = parseTokenReport(REPORT);
    assert.ok(report.ok);
    assert.equal(report.value.hours, 24);
    assert.deepEqual(
      report.value.totals.map((row) => row.account),
      ['2', '10', '?'],
    );
    assert.equal(report.value.totals[1]?.uncertainCalls, 2);
    assert.equal(report.value.prompts.length, 2, 'a prompt without a readable time is dropped');
    const [first, split] = report.value.prompts;
    assert.deepEqual(first?.accounts, ['2']);
    assert.equal(first?.at, Date.parse('2026-12-16T01:00:00Z'));
    assert.deepEqual(split?.accounts, ['10', '2'], 'the account that answered first stays first');
    assert.equal(split?.project, 'site', 'a folder name only, without control characters');
    assert.deepEqual(split?.models, ['claude-sonnet-5-5']);
  });

  it('refuses output that is not the report', () => {
    assert.equal(parseTokenReport('Usage: cswap tokens').ok, false);
    assert.equal(parseTokenReport('{"schemaVersion":1}').ok, false);
  });

  it('asks only for validated periods, and only from cswap 1.6 on', () => {
    assert.deepEqual(tokensArgs(24), ['tokens', '--json', '--hours', '24', '--limit', '50']);
    for (const bad of [0, -1, 193, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(tokensArgs(bad), undefined, String(bad));
    }
    assert.equal(tokensArgs(24, 501), undefined);
    assert.equal(supportsTokenCounts(parseCliVersion('cswap 1.5.0')), false);
    assert.equal(supportsTokenCounts(parseCliVersion('cswap 1.6.0')), true);
    assert.equal(supportsTokenCounts(undefined), false);
  });

  it('runs as a read with the longer time limit, and refuses a bad period without spawning', async () => {
    const { cli, runner } = cliWith(REPORT);
    const outcome = await cli.tokenCounts(72);
    assert.ok(outcome.ok);
    assert.deepEqual(runner.calls[0]?.args, ['tokens', '--json', '--hours', '72', '--limit', '50']);
    assert.ok((runner.calls[0]?.options.timeoutMs ?? 0) >= DESKTOP_MIN_TIMEOUT_MS);
    assert.equal(runner.calls[0]?.options.input, undefined);
    const refused = await cli.tokenCounts(500);
    assert.equal(refused.ok ? 'ok' : refused.error.kind, 'invalid-request');
    assert.equal(runner.calls.length, 1);
  });

  it('writes counts and model names the way cswap does', () => {
    assert.deepEqual([2_000_000, 45_200, 812, 0].map(shortTokenCount), ['2.0M', '45.2k', '812', '0']);
    assert.equal(shortModelName('claude-opus-5-5'), 'opus 5.5');
    assert.equal(shortModelName('claude-haiku-5'), 'haiku-5');
  });

  describe('dashboard view', () => {
    const list = parseListOutput(fixture('list-v1.json'));
    assert.ok(list.ok);
    const snapshot = buildSnapshot(list.value, undefined, NOW);
    const options: PresentationOptions = { now: NOW, thresholds: DEFAULT_THRESHOLDS, t, formatDateTime: (epoch) => new Date(epoch).toISOString().slice(11, 16) };
    const parsed = parseTokenReport(REPORT);
    assert.ok(parsed.ok);
    const report: TokenReport = parsed.value;

    it('shows nothing until asked, and the periods to choose from', () => {
      const view = buildTokenView({ kind: 'idle', hours: 24 }, snapshot, options);
      assert.equal(view.state, 'idle');
      assert.deepEqual(view.totals, []);
      assert.deepEqual(
        view.periods.map((period) => period.label),
        ['Last 24 hours', 'Last 3 days', 'Last 7 days'],
      );
      assert.equal(tokenPeriodLabel(12, t), 'Last 12 hours');
    });

    it('lists each account by name with a total that does not add up prompts, and prompts newest first', () => {
      const view = buildTokenView({ kind: 'ready', hours: 24, report, readAt: NOW - 120_000 }, snapshot, options);
      assert.deepEqual(
        view.totals.map((row) => [row.slot, row.name, row.active, row.sent, row.prompts]),
        [
          [2, 'bob@example.com', true, '50.0k', '2'],
          [10, 'slot 10', false, '2.0M', '3'],
          [undefined, 'Account not known', false, '1.0k', '1'],
          [undefined, 'Total', false, '2.1M', ''],
        ],
      );
      assert.equal(view.totals[1]?.cacheHit, '75%');
      assert.equal(view.totals[0]?.cacheHit, '0%');
      assert.deepEqual(
        view.prompts.map((row) => [row.when, row.accounts, row.models]),
        [
          ['02:00', '#10 → #2', 'sonnet 5.5'],
          ['01:00', '#2', 'opus 5.5'],
        ],
      );
      assert.equal(view.readText, 'read 2m ago');
      assert.equal(view.notes.length, 3, 'estimate, requests right after a switch, split prompts');
    });

    it('keeps the last report on screen while reading again', () => {
      const view = buildTokenView({ kind: 'loading', hours: 72, previous: { report, readAt: NOW } }, snapshot, options);
      assert.equal(view.state, 'loading');
      assert.equal(view.hours, 72);
      assert.equal(view.totals.length, 4);
    });

    it('says which cswap is needed, or what went wrong', () => {
      const old = buildTokenView({ kind: 'unsupported', hours: 24, installed: '1.5.0' }, snapshot, options);
      assert.equal(old.message, 'Token counts need cswap 1.6 or newer (installed: 1.5.0).');
      const failed = buildTokenView({ kind: 'error', hours: 24, message: 'cswap timed out.' }, snapshot, options);
      assert.deepEqual([failed.state, failed.message, failed.totals.length], ['error', 'cswap timed out.', 0]);
    });

    it('accepts only the offered periods from the webview', () => {
      assert.deepEqual(parseWebviewMessage({ type: 'loadTokens', hours: 168 }), { type: 'loadTokens', hours: 168 });
      for (const hours of [0, 5, 192, '24', undefined]) {
        assert.equal(parseWebviewMessage({ type: 'loadTokens', hours }), undefined, String(hours));
      }
      assert.deepEqual(parseWebviewMessage({ type: 'updateCswap', extra: 1 }), { type: 'updateCswap' });
    });
  });
});

describe('usable again and --usable-first (1.6)', () => {
  const at = (iso: string) => Date.parse(iso);
  const account = (slot: number, windows: Array<{ pct?: number; resetsAt?: string }>, extra: Partial<Account> = {}): Account => ({
    slot,
    usage: { windows: windows.map((window, index) => ({ key: index === 0 ? 'sevenDay' : 'fiveHour', ...window })), scoped: [] },
    ...extra,
  });

  it('reads usableAt from cswap list --json', () => {
    const list = parseListOutput(
      JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [{ number: 1, email: 'a@example.com', usableAt: '2026-12-18T00:00:00Z' }] }),
    );
    assert.ok(list.ok);
    assert.equal(list.value.accounts[0]?.usableAt, '2026-12-18T00:00:00.000Z');
  });

  it('takes cswap 1.6 usableAt first, and otherwise the latest reset of the full windows', () => {
    assert.deepEqual(availability(account(1, [{ pct: 40 }], { usableAt: '2026-12-18T00:00:00Z' }), NOW), { state: 'blocked', until: at('2026-12-18T00:00:00Z') });
    assert.deepEqual(availability(account(1, [{ pct: 100 }], { usableAt: '2026-12-16T00:00:00Z' }), NOW), { state: 'usable' }, 'a usableAt in the past');
    assert.deepEqual(
      availability(account(1, [{ pct: 100, resetsAt: '2026-12-17T00:00:00Z' }, { pct: 100, resetsAt: '2026-12-16T05:00:00Z' }]), NOW),
      { state: 'blocked', until: at('2026-12-17T00:00:00Z') },
    );
    assert.deepEqual(availability(account(1, [{ pct: 100, resetsAt: '2026-12-16T01:00:00Z' }]), NOW), { state: 'usable' }, 'the full window already reset');
    assert.deepEqual(availability(account(1, [{ pct: 100 }]), NOW), { state: 'blocked' }, 'no end known');
    assert.deepEqual(availability(account(1, [{ pct: 99.9 }]), NOW), { state: 'usable' });
    assert.deepEqual(availability({ slot: 1 }, NOW), { state: 'unknown' });
    assert.equal(usableAgainAt(account(1, [{ pct: 100, resetsAt: '2026-12-17T00:00:00Z' }]), NOW), at('2026-12-17T00:00:00Z'));
    assert.equal(usableAgainAt(account(1, [{ pct: 100 }]), NOW), undefined);
  });

  it('sorts usable now first, then by when each frees up, no known end and no reading last', () => {
    const accounts = [
      { slot: 1 },
      account(2, [{ pct: 100, resetsAt: '2026-12-19T00:00:00Z' }]),
      account(3, [{ pct: 100 }]),
      account(4, [{ pct: 90 }]),
      account(5, [{ pct: 10 }], { usableAt: '2026-12-17T00:00:00Z' }),
      account(6, [{ pct: 20 }]),
    ];
    assert.deepEqual(
      sortAccounts(accounts, 'usableFirst', NOW).map((row) => row.slot),
      [4, 6, 5, 2, 3, 1],
    );
  });
});

describe('cswap settings added since 1.2', () => {
  it('accepts only the documented values of each new key', () => {
    assert.deepEqual(validateRuleInput('ui.theme', 'light'), { ok: true, value: 'light' });
    assert.equal(validateRuleInput('ui.theme', 'solarized').ok, false);
    assert.deepEqual(validateRuleInput('ui.orgTag', ' off '), { ok: true, value: 'off' });
    assert.equal(validateRuleInput('ui.orgTag', 'yes').ok, false);
    for (const key of ['claude.disableAccountDialog', 'usage.requestLog', 'updates.check', 'autoswitch.includeApiKeyAccounts'] as const) {
      assert.deepEqual(validateRuleInput(key, 'true'), { ok: true, value: 'true' }, key);
      assert.equal(validateRuleInput(key, '1; rm -rf ~').ok, false, key);
    }
    assert.deepEqual(ruleUpdate('claude.disableAccountDialog', 'true'), { key: 'claude.disableAccountDialog', value: true });
    assert.deepEqual(autoSwitchRuleArgs({ key: 'ui.orgTag', value: 'on' }), ['config', 'set', 'ui.orgTag', 'on']);
    assert.deepEqual(autoSwitchRuleArgs({ key: 'claude.disableAccountDialog', value: false }), ['config', 'set', 'claude.disableAccountDialog', 'false']);
  });

  it('reads the new settings and which keys the installed cswap has', () => {
    const rules = parseAutoSwitchRules(
      JSON.stringify({
        settings: [
          { key: 'claude.disableAccountDialog', value: true, isSet: true },
          { key: 'usage.requestLog', value: false, isSet: false },
          { key: 'updates.check', value: true, isSet: false },
          { key: 'ui.theme', value: 'auto', isSet: false },
          { key: 'ui.orgTag', value: 'on', isSet: true },
        ],
      }),
    );
    assert.ok(rules);
    assert.deepEqual(
      [rules.disableAccountDialog, rules.requestLog, rules.updatesCheck, rules.theme, rules.orgTag],
      [true, false, true, 'auto', 'on'],
    );
    assert.deepEqual(rules.customized, ['claude.disableAccountDialog', 'ui.orgTag']);
    assert.equal(knowsSetting(rules, 'ui.theme'), true);
    assert.equal(knowsSetting(rules, 'autoswitch.threshold'), false, 'not listed by this cswap');
    assert.equal(knowsSetting(undefined, 'autoswitch.threshold'), true, 'assumed while not known');
  });

  it('marks a setting the installed cswap lacks, and says what open sessions do after a switch', () => {
    const cswap15 = { known: ['autoswitch.threshold', 'usage.requestLog'] };
    assert.equal(cswapSettingValue(cswap15, 'claude.disableAccountDialog', false), null);
    assert.equal(cswapSettingValue(cswap15, 'usage.requestLog', true), true);
    assert.equal(cswapSettingValue(undefined, 'usage.requestLog', true), undefined);
    assert.equal(accountDialogLabel(null, t), 'needs cswap 1.6');
    assert.equal(accountDialogLabel(undefined, t), 'rules not loaded');
    assert.deepEqual([accountDialogLabel(true, t), accountDialogLabel(false, t)], ['Carry on', 'Ask first']);
    assert.equal(sessionsAfterSwitchText(true, t), 'Open Claude Code sessions carry on with the new account.');
    assert.match(sessionsAfterSwitchText(undefined, t), /may stop and ask/);
    assert.match(sessionsAfterSwitchText(false, t), /"Open sessions after a switch" in Cswap Settings/);
  });
});
