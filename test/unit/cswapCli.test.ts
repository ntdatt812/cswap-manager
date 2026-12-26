import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CswapCli, type CommandMeta } from '../../src/core/cli/cswapCli';
import type { CliError } from '../../src/core/cli/cliErrors';
import type { ExecutableResolution } from '../../src/core/cli/executableResolver';
import type { ProcessResult, ProcessRunOptions, ProcessRunner } from '../../src/core/cli/processRunner';
import { fixture } from '../helpers/fixtures';

interface Call {
  file: string;
  args: readonly string[];
  options: ProcessRunOptions;
}

class FakeRunner implements ProcessRunner {
  readonly calls: Call[] = [];
  constructor(private readonly respond: (args: readonly string[]) => ProcessResult) {}
  run(file: string, args: readonly string[], options: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push({ file, args, options });
    return Promise.resolve(this.respond(args));
  }
}

const exited = (stdout: string, exitCode = 0, stderr = ''): ProcessResult => ({
  kind: 'exited',
  exitCode,
  signal: null,
  stdout,
  stderr,
  durationMs: 12,
});

const EXE = 'C:\\Users\\dev\\.local\\bin\\cswap.exe';

function makeCli(runner: ProcessRunner, resolution: ExecutableResolution = { ok: true, path: EXE, source: 'path' }) {
  const finished: Array<{ meta: CommandMeta; error?: CliError }> = [];
  let missing = 0;
  const cli = new CswapCli({
    runner,
    resolveExecutable: () => Promise.resolve(resolution),
    onExecutableMissing: () => missing++,
    settings: () => ({ timeoutMs: 5000, maxOutputBytes: 4096 }),
    workingDirectory: 'C:\\Users\\dev',
    baseEnv: { PATH: 'C:\\Windows' },
    homeDir: 'C:\\Users\\dev',
    onCommandFinished: (meta, error) => finished.push(error === undefined ? { meta } : { meta, error }),
  });
  return { cli, finished, missingCount: () => missing };
}

describe('CswapCli', () => {
  it('invokes fixed argument arrays with bounded, shell-free options', async () => {
    const runner = new FakeRunner((args) =>
      args[0] === '--version' ? exited('cswap 1.1.0\n') : args[0] === 'list' ? exited(fixture('list-v1.json')) : exited(fixture('status-v1.json')),
    );
    const { cli } = makeCli(runner);
    assert.ok((await cli.version()).ok);
    assert.ok((await cli.list()).ok);
    assert.ok((await cli.status()).ok);

    assert.deepEqual(
      runner.calls.map((call) => call.args),
      [['--version'], ['list', '--json'], ['status', '--json']],
    );
    for (const call of runner.calls) {
      assert.equal(call.file, EXE);
      assert.equal(call.options.timeoutMs, 5000);
      assert.equal(call.options.maxOutputBytes, 4096);
      assert.equal(call.options.cwd, 'C:\\Users\\dev');
      assert.equal(call.options.env?.NO_COLOR, '1');
      assert.equal(call.options.env?.PYTHONIOENCODING, 'utf-8');
      assert.equal(call.options.env?.PATH, 'C:\\Windows');
    }
  });

  it('parses the version', async () => {
    const { cli } = makeCli(new FakeRunner(() => exited('cswap 1.1.0\n')));
    const outcome = await cli.version();
    assert.ok(outcome.ok);
    assert.equal(outcome.value.text, '1.1.0');
  });

  it('surfaces a stderr notice on success, redacted', async () => {
    const { cli } = makeCli(new FakeRunner(() => exited(fixture('list-v1.json'), 0, '\u001b[38;5;250mA newer version (1.2.0) for bob@example.com\u001b[0m\n')));
    const outcome = await cli.list();
    assert.ok(outcome.ok);
    assert.equal(outcome.meta.stderrNotice, 'A newer version (1.2.0) for <email>');
  });

  it('maps non-zero exit codes with a redacted last stderr line', async () => {
    const { cli, finished } = makeCli(
      new FakeRunner(() => exited('', 2, 'usage: cswap <command>\ncswap: error: unknown bob@example.com at C:\\Users\\dev\\x\n')),
    );
    const outcome = await cli.list();
    assert.ok(!outcome.ok);
    assert.equal(outcome.error.kind, 'non-zero-exit');
    assert.equal(outcome.error.exitCode, 2);
    assert.equal(outcome.error.detail, 'cswap: error: unknown <email> at ~\\x');
    assert.equal(finished[0]?.error?.kind, 'non-zero-exit');
  });

  it('keeps the reason of a cswap 1.8 failure and the running sessions it names apart', async () => {
    // As `switcher._ensure_no_live_session` and `printer.describe_session` of 1.8.0 write it.
    const stderr = [
      'Error: Account-3 (bob@example.com) has a live session-mode Claude instance (PID 4242, 4243). Exit it first, then retry --remove-account.',
      '  PID 4242  "Fix bob@example.com\'s build"  C:\\Users\\dev\\app  (cli, busy, started 2h ago)',
      '  PID 4243',
      '',
    ].join('\n');
    const { cli, finished } = makeCli(new FakeRunner(() => exited('', 1, stderr)));
    const outcome = await cli.manage({ kind: 'remove', slot: 3 });
    assert.ok(!outcome.ok);
    assert.equal(outcome.error.detail, 'Error: Account-3 (<email>) has a live session-mode Claude instance (PID 4242, 4243). Exit it first, then retry --remove-account.');
    assert.deepEqual(outcome.error.sessions, ['PID 4242  "Fix <email>\'s build"  ~\\app  (cli, busy, started 2h ago)', 'PID 4243']);
    // The log line is made from `detail`: no session title or folder in it.
    assert.doesNotMatch(finished[0]?.error?.detail ?? '', /build|app/);

    const json = JSON.stringify({ schemaVersion: 1, error: { type: 'SwitchError', message: 'Account-2 (bob@example.com) is in use.\n  PID 7  "Title"  ~/x  (cli)' } });
    const switched = await makeCli(new FakeRunner(() => exited(json, 1))).cli.switch({ kind: 'slot', slot: 2 });
    assert.ok(!switched.ok);
    assert.equal(switched.error.detail, 'SwitchError: Account-2 (<email>) is in use.');
    assert.deepEqual(switched.error.sessions, ['PID 7  "Title"  ~/x  (cli)']);
  });

  it('keeps session titles out of the log when a command is stopped, too', async () => {
    const stderr = 'Warning: bob@example.com (slot 2) has a live session-mode instance (PID 7).\n  PID 7  "Secret plan"  ~/x  (cli)\n';
    const { cli, finished } = makeCli(new FakeRunner(() => ({ kind: 'failed', failure: 'timeout', stderr, durationMs: 5 })));
    assert.ok(!(await cli.importAccounts('C:\\Users\\dev\\a.json', false)).ok);
    assert.equal(finished[0]?.error?.detail, 'Warning: <email> (slot 2) has a live session-mode instance (PID 7).');
  });

  it('maps malformed JSON and unexpected shapes', async () => {
    const malformed = makeCli(new FakeRunner(() => exited('{oops')));
    const outcome = await malformed.cli.list();
    assert.equal(outcome.ok ? 'ok' : outcome.error.kind, 'invalid-output');

    const shape = makeCli(new FakeRunner(() => exited('{"schemaVersion":1}')));
    const shaped = await shape.cli.list();
    assert.equal(shaped.ok ? 'ok' : shaped.error.kind, 'unexpected-shape');
  });

  it('maps an unrecognized version string', async () => {
    const { cli } = makeCli(new FakeRunner(() => exited('cswap dev-build')));
    const outcome = await cli.version();
    assert.equal(outcome.ok ? 'ok' : outcome.error.kind, 'invalid-output');
  });

  it('maps process failures and invalidates the executable on not-found', async () => {
    const cases: Array<[ProcessResult, string]> = [
      [{ kind: 'failed', failure: 'timeout', stderr: '', durationMs: 5000 }, 'timeout'],
      [{ kind: 'failed', failure: 'cancelled', stderr: '', durationMs: 1 }, 'cancelled'],
      [{ kind: 'failed', failure: 'output-limit', stderr: '', durationMs: 1 }, 'output-limit'],
      [{ kind: 'failed', failure: 'unsupported-executable', errorCode: 'EINVAL', stderr: '', durationMs: 1 }, 'unsupported-executable'],
      [{ kind: 'failed', failure: 'not-found', errorCode: 'ENOENT', stderr: '', durationMs: 1 }, 'executable-not-found'],
    ];
    for (const [result, expected] of cases) {
      const { cli, missingCount } = makeCli(new FakeRunner(() => result));
      const outcome = await cli.status();
      assert.equal(outcome.ok ? 'ok' : outcome.error.kind, expected);
      assert.equal(missingCount(), expected === 'executable-not-found' ? 1 : 0);
    }
  });

  it('does not spawn anything when the executable cannot be resolved', async () => {
    const runner = new FakeRunner(() => exited(''));
    const { cli } = makeCli(runner, { ok: false, reason: 'unsupported-shim', path: 'C:\\x\\cswap.cmd' });
    const outcome = await cli.list();
    assert.equal(outcome.ok ? 'ok' : outcome.error.kind, 'unsupported-executable');
    assert.equal(runner.calls.length, 0);
  });

  it('never exposes raw stdout in errors', async () => {
    const { cli } = makeCli(new FakeRunner(() => exited('secret bob@example.com sk-ant-abc not json', 1, '')));
    const outcome = await cli.list();
    assert.ok(!outcome.ok);
    assert.equal(JSON.stringify(outcome).includes('bob@example.com'), false);
    assert.equal(JSON.stringify(outcome).includes('sk-ant'), false);
  });
});
