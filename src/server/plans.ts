import fs from 'node:fs';
import YAML from 'yaml';
import { dayNumber, pickModule } from '../shared/schedule.ts';
import type { ScheduleMode } from '../shared/types.ts';

// plans.yaml: what each day's lessons are, in order.
//
//   default:
//     - module: french        # always this one
//       minutes: 8            # optional target length
//     - pick: rotate          # then one chosen from a list: single | random | rotate
//       from: [memdeck, frenchimprov, improv]
//   weekdays:                 # optional per-weekday overrides (mon tue wed thu fri sat sun)
//     sat:
//       - module: memdeck

export type StepDef =
  | { module: string; minutes?: number }
  | { pick: ScheduleMode; from: string[]; minutes?: number };

export interface PlansFile {
  default: StepDef[];
  weekdays: Partial<Record<(typeof WEEKDAYS)[number], StepDef[]>>;
}

export interface Step {
  module: string;
  minutes?: number;
}

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const MODES = ['single', 'random', 'rotate'];

function parseSteps(v: unknown, where: string, known: string[], errs: string[]): StepDef[] {
  if (!Array.isArray(v) || !v.length) {
    errs.push(`${where}: expected a non-empty list of steps`);
    return [];
  }
  const out: StepDef[] = [];
  v.forEach((raw, i) => {
    const at = `${where}[${i + 1}]`;
    const o = raw as Record<string, unknown> | null;
    if (!o || typeof o !== 'object') return void errs.push(`${at}: expected a mapping like "module: french"`);
    let minutes: number | undefined;
    if (o.minutes !== undefined) {
      if (typeof o.minutes === 'number' && Number.isInteger(o.minutes) && o.minutes >= 1 && o.minutes <= 120) minutes = o.minutes;
      else errs.push(`${at}: minutes must be a whole number from 1 to 120`);
    }
    if (typeof o.module === 'string') {
      if (!known.includes(o.module)) errs.push(`${at}: unknown module "${o.module}" (known: ${known.join(', ')})`);
      else out.push({ module: o.module, minutes });
    } else if (o.pick !== undefined) {
      const from = o.from;
      if (!MODES.includes(o.pick as string)) errs.push(`${at}: pick must be one of ${MODES.join(', ')}`);
      else if (!Array.isArray(from) || !from.length || !from.every((m) => typeof m === 'string' && known.includes(m))) {
        errs.push(`${at}: "from" must list known modules (${known.join(', ')})`);
      } else out.push({ pick: o.pick as ScheduleMode, from: from as string[], minutes });
    } else errs.push(`${at}: each step needs "module" or "pick" + "from"`);
  });
  return out;
}

export function parsePlans(text: string, known: string[]): { plans?: PlansFile; error?: string } {
  let doc: unknown;
  try {
    doc = YAML.parse(text);
  } catch (e) {
    return { error: `YAML error: ${(e as Error).message.split('\n')[0]}` };
  }
  const o = doc as { default?: unknown; weekdays?: Record<string, unknown> } | null;
  if (!o || typeof o !== 'object' || o.default === undefined) return { error: 'plans file needs a "default:" list of steps' };
  const errs: string[] = [];
  const plans: PlansFile = { default: parseSteps(o.default, 'default', known, errs), weekdays: {} };
  for (const [k, v] of Object.entries(o.weekdays ?? {})) {
    if (!(WEEKDAYS as readonly string[]).includes(k)) errs.push(`weekdays.${k}: use ${WEEKDAYS.join(', ')}`);
    else plans.weekdays[k as (typeof WEEKDAYS)[number]] = parseSteps(v, `weekdays.${k}`, known, errs);
  }
  return errs.length ? { error: errs.join('; ') } : { plans };
}

/** The ordered lessons for `day`. A "pick" never repeats a module already used earlier that day. */
export function resolveSteps(plans: PlansFile, day: string): Step[] {
  const weekday = WEEKDAYS[(dayNumber(day) + 4) % 7]; // 1970-01-01 was a Thursday
  const defs = plans.weekdays[weekday] ?? plans.default;
  const used = new Set<string>();
  const out: Step[] = [];
  for (const d of defs) {
    let module: string | null;
    if ('module' in d) module = d.module;
    else {
      const pool = d.from.filter((m) => !used.has(m));
      module = pickModule(day, d.pick, pool.length ? pool : d.from, d.from[0]);
    }
    if (!module) continue;
    used.add(module);
    out.push({ module, minutes: d.minutes });
  }
  return out;
}

// ---- file loading, cached by mtime so edits are picked up without a restart ----
let cache: { path: string; mtime: number; result: { plans?: PlansFile; error?: string } } | null = null;

/** Returns undefined when there is no plans file at all. */
export function loadPlansFile(path: string, known: string[]): { plans?: PlansFile; error?: string } | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(path);
  } catch {
    cache = null;
    return undefined;
  }
  if (cache && cache.path === path && cache.mtime === st.mtimeMs) return cache.result;
  const result = parsePlans(fs.readFileSync(path, 'utf8'), known);
  cache = { path, mtime: st.mtimeMs, result };
  return result;
}
