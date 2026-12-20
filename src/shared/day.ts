// A "logical day" runs from dayStartHour (default 03:00) to the next dayStartHour
// in the given time zone (default: the runtime's local zone).

export function logicalDay(ms: number, dayStartHour: number, tz?: string): string {
  const shifted = ms - dayStartHour * 3_600_000;
  // en-CA formats as YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(shifted);
}

export function localHour(ms: number, tz?: string): number {
  const h = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(ms);
  return Number(h) % 24;
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
