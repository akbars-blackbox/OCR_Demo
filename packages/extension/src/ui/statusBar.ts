/**
 * Status bar item. PHASE-1-SENSING.md §1.10: idle / capturing / N incidents
 * today.
 *
 * The "capturing" state is shown for a moment after a capture rather than
 * during one, because capture is fast enough that a spinner during it would
 * only ever flicker. What the developer actually needs to see is that
 * *something was recorded* while their attention was on the error.
 */

import * as vscode from 'vscode';
import type { OmniController } from '../controller.js';

const FLASH_MS = 2500;

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private flashTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly controller: OmniController) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.command = 'omni.showIncidents';
    this.item.show();
    this.render();
  }

  flashCaptured(): void {
    if (this.disposed) return;
    this.item.text = '$(record) Omni: captured';
    this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.item.tooltip = 'Omni just captured an incident. Click to open the list.';

    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      this.flashTimer = undefined;
      this.render();
    }, FLASH_MS);
  }

  render(): void {
    if (this.disposed || this.flashTimer) return;

    const store = this.controller.getStore();
    if (!store) {
      this.item.text = '$(bug) Omni: no store';
      this.item.tooltip = 'Incident history is unavailable — capture still runs, see the Omni log.';
      this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      return;
    }

    const today = startOfToday();
    let count = 0;
    try {
      count = store.countIncidentsSince(today);
    } catch {
      /* a broken read should not break the status bar */
    }

    this.item.backgroundColor = undefined;
    this.item.text = count === 0 ? '$(bug) Omni' : `$(bug) Omni: ${count}`;
    this.item.tooltip =
      count === 0
        ? 'Omni is watching. No incidents captured today.'
        : `${count} incident${count === 1 ? '' : 's'} captured today. Click to open the list.`;
  }

  dispose(): void {
    this.disposed = true;
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.item.dispose();
  }
}

export function startOfToday(now: Date = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}
