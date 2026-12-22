import type * as vscode from 'vscode';
import { noticeShown, readNoticeRecords, rememberNotice, type NoticeRecord } from '../core/presentation/notifications';

/** Notices already shown (no emails: accounts are named by a short hash). */
const SHOWN_KEY = 'cswapManager.notifications.shown';

/**
 * Remembers shown notices in globalState, which every window shares and which survives reloads: a
 * window that comes to the front later does not say again what another one said.
 */
export class ShownNotices {
  constructor(private readonly state: vscode.Memento) {}

  /** True the first time a notice comes up (it is then remembered); false while it counts as shown. */
  once(notice: NoticeRecord, now: number): boolean {
    const records = this.records();
    if (noticeShown(records, notice, now)) {
      return false;
    }
    this.store(rememberNotice(records, notice, now));
    return true;
  }

  /** Lets the notices with this id come up again. */
  forget(id: string): void {
    const records = this.records();
    const kept = records.filter((record) => record.id !== id);
    if (kept.length !== records.length) {
      this.store(kept);
    }
  }

  private records(): NoticeRecord[] {
    return readNoticeRecords(this.state.get<unknown>(SHOWN_KEY));
  }

  private store(records: readonly NoticeRecord[]): void {
    void this.state.update(SHOWN_KEY, records).then(undefined, () => undefined);
  }
}
