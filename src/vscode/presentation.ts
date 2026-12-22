import type { PresentationOptions, Translate } from '../core/presentation/accountTree';
import type { ExtensionConfiguration } from './configuration';
import { currentLocale, localize } from './l10n';

export const t: Translate = (message, ...args) => localize(message, ...args);

export function formatDateTime(epoch: number): string {
  return new Date(epoch).toLocaleString(currentLocale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** A time of day for tight places: `15:00` today, `Wed 15:00` within a week, else the date as well. */
export function formatClock(epoch: number, now = Date.now()): string {
  const at = new Date(epoch);
  const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' };
  if (at.toDateString() === new Date(now).toDateString()) {
    return at.toLocaleTimeString(currentLocale(), time);
  }
  return epoch - now < 6 * 24 * 3_600_000 ? at.toLocaleString(currentLocale(), { weekday: 'short', ...time }) : formatDateTime(epoch);
}

export function presentationOptions(configuration: ExtensionConfiguration, now = Date.now()): PresentationOptions {
  return { now, thresholds: configuration.thresholds(), t, formatDateTime, barStyle: configuration.barStyle() };
}

/** Re-render relative times ("updated 3m ago", time to reset) without calling the CLI. */
export const CLOCK_TICK_MS = 30_000;
