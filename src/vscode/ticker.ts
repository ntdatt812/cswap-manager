import type * as vscode from 'vscode';

/** A clock that runs only while something needs it. */
export class Ticker implements vscode.Disposable {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly tick: () => void,
    private readonly everyMs: number,
  ) {}

  setRunning(running: boolean): void {
    if (running) {
      this.timer ??= setInterval(this.tick, this.everyMs);
    } else {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  dispose(): void {
    this.setRunning(false);
  }
}
