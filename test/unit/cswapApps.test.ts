import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { desktopArgs, parseDesktopOutput, remoteControlArgs } from '../../src/core/cli/cswapCli';
import { parseCliVersion, supportsDesktopAndRemoteControl } from '../../src/core/cli/version';

describe('cswap desktop and rc (1.5)', () => {
  it('are offered from cswap 1.5 on', () => {
    const version = (text: string) => parseCliVersion(`cswap ${text}`);
    assert.equal(supportsDesktopAndRemoteControl(version('1.4.0')), false);
    assert.equal(supportsDesktopAndRemoteControl(version('1.5.0')), true);
    assert.equal(supportsDesktopAndRemoteControl(version('2.0.0')), true);
    assert.equal(supportsDesktopAndRemoteControl(undefined), false);
  });

  it('name a validated slot, nothing else', () => {
    assert.deepEqual(desktopArgs(2), ['desktop', '2']);
    assert.deepEqual(remoteControlArgs(2), ['rc', '2']);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.equal(desktopArgs(bad), undefined, String(bad));
      assert.equal(remoteControlArgs(bad), undefined, String(bad));
    }
  });

  // The lines below are cswap 1.5's own (`cli._desktop_command`).
  it('reads a first window, which the person still signs in to', () => {
    const stdout = [
      'Opened a Claude Desktop window for Account-2 (bob@example.com).',
      'Sign in there as bob@example.com. cswap does not check which account a window is signed in to.',
      'If the browser offers to open the app after the sign-in link, cancel and choose "Log in with code": the code signs in the window you typed your email in.',
    ].join('\n');
    assert.deepEqual(parseDesktopOutput(stdout), { ok: true, value: { kind: 'opened', firstUse: true, otherAccount: false } });
  });

  it('reads a window opened again, also one last signed in to another account, and colours make no difference', () => {
    assert.deepEqual(parseDesktopOutput('\u001b[36mOpened\u001b[0m the Claude Desktop window of Account-2 (bob@example.com).\n'), {
      ok: true,
      value: { kind: 'opened', firstUse: false, otherAccount: false },
    });
    const other = 'Opened the Claude Desktop window of Account-2 (bob@example.com).\nLast signed in as Account-3 (carol@example.com), not bob@example.com. Sign out in that window and sign in again to change it.\n';
    assert.deepEqual(parseDesktopOutput(other), { ok: true, value: { kind: 'opened', firstUse: false, otherAccount: true } });
  });

  it('reads a window that was open already, and refuses anything else', () => {
    assert.deepEqual(parseDesktopOutput('The Claude Desktop window of Account-2 (bob@example.com) is already open.\n'), { ok: true, value: { kind: 'already-open' } });
    assert.equal(parseDesktopOutput('something else').ok, false);
  });
});
