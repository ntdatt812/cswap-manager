import * as vscode from 'vscode';

/**
 * Every terminal the extension starts goes through here. On Windows a program name is otherwise
 * looked up in the current folder first (cmd.exe, and Python's `shutil.which` inside cswap), so a
 * `claude.cmd` or `uv.bat` placed in a project could run instead of the real tool; this keeps the
 * current folder out of that search.
 */
export function createGuardedTerminal(options: vscode.TerminalOptions): vscode.Terminal {
  return vscode.window.createTerminal({ ...options, env: { ...options.env, ...GUARDED_ENV } });
}

/** What every program the extension starts in a terminal or a task gets added to its environment. */
export const GUARDED_ENV: Readonly<Record<string, string>> = process.platform === 'win32' ? { NoDefaultCurrentDirectoryInExePath: '1' } : {};
