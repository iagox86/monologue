import { addDays } from './day.ts';

/** Completed days needed to earn a freeze (and between freezes). */
export const FREEZE_EVERY = 30;

export interface StreakInfo {
  streak: number;
  best: number;
  freezeHeld: boolean;
  /** Completed days until the next freeze is earned (0 while one is held). */
  daysToFreeze: number;
  freezeUsedOn: string[];
  todaySeconds: number;
  goalMetToday: boolean;
}

/**
 * days: practice seconds per logical day (YYYY-MM-DD), already summed across devices.
 * A day counts when seconds >= goalSeconds. `today` is still in progress, so it can
 * extend the streak but never break it.
 *
 * Freeze: earned after FREEZE_EVERY completed days; at most one held. A missed day
 * consumes it (streak kept, not incremented). The next one is earned only after
 * FREEZE_EVERY more completed days.
 */
export function computeStreak(days: Record<string, number>, goalSeconds: number, today: string): StreakInfo {
  const met = Object.keys(days)
    .filter((d) => days[d] >= goalSeconds && d <= today)
    .sort();

  let streak = 0;
  let best = 0;
  let since = 0;
  let held = false;
  const used: string[] = [];

  const complete = () => {
    streak++;
    best = Math.max(best, streak);
    if (!held && ++since >= FREEZE_EVERY) {
      held = true;
      since = 0;
    }
  };
  const miss = (d: string) => {
    since = 0;
    if (held) {
      held = false;
      used.push(d);
    } else {
      streak = 0;
    }
  };

  if (met.length) {
    const metSet = new Set(met);
    for (let d = met[0]; d < today; d = addDays(d, 1)) {
      if (metSet.has(d)) complete();
      else miss(d);
    }
    if (metSet.has(today)) complete();
  }

  return {
    streak,
    best,
    freezeHeld: held,
    daysToFreeze: held ? 0 : FREEZE_EVERY - since,
    freezeUsedOn: used,
    todaySeconds: days[today] ?? 0,
    goalMetToday: (days[today] ?? 0) >= goalSeconds,
  };
}
