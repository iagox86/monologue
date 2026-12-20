import type { ScheduleMode } from './types.ts';

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function dayNumber(day: string): number {
  const [y, m, d] = day.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

/** Which module is scheduled for `day`. Deterministic so every device agrees. */
export function pickModule(day: string, mode: ScheduleMode, enabled: string[], single: string): string | null {
  if (mode === 'single') return single || null;
  if (!enabled.length) return null;
  if (mode === 'rotate') return enabled[dayNumber(day) % enabled.length];
  return enabled[hash(day) % enabled.length];
}
