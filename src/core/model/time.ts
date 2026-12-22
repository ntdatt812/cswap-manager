/** An ISO time from cswap as epoch milliseconds; undefined when absent or unreadable. */
export function epochOf(iso: string | undefined): number | undefined {
  if (iso === undefined) {
    return undefined;
  }
  const value = Date.parse(iso);
  return Number.isNaN(value) ? undefined : value;
}
