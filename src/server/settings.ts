import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS, type Settings } from '../shared/types.ts';
import { moduleIds } from './modules/registry.ts';

export function getSettings(db: DatabaseSync): Settings {
  const rows = db.prepare('SELECT key, value FROM core_settings WHERE user_id = 1').all() as {
    key: string;
    value: string;
  }[];
  const out: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const r of rows) if (r.key in DEFAULT_SETTINGS) out[r.key] = JSON.parse(r.value);
  return out as unknown as Settings;
}

const int = (min: number, max: number) => (v: unknown) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

const validators: { [K in keyof Settings]: (v: unknown) => boolean } = {
  goalMinutes: int(1, 240),
  dayStartHour: int(0, 12),
  reminderHour: int(0, 23),
  reminderEnabled: (v) => typeof v === 'boolean',
  scheduleMode: (v) => v === 'single' || v === 'random' || v === 'rotate',
  singleModule: (v) => typeof v === 'string' && moduleIds.includes(v),
  enabledModules: (v) =>
    Array.isArray(v) && v.length > 0 && new Set(v).size === v.length && v.every((x) => moduleIds.includes(x)),
};

/** Applies valid keys from `patch`; throws on an invalid value. */
export function updateSettings(db: DatabaseSync, patch: Record<string, unknown>): Settings {
  const up = db.prepare(
    `INSERT INTO core_settings (user_id, key, value) VALUES (1, ?, ?)
     ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`,
  );
  for (const [k, v] of Object.entries(patch)) {
    const check = validators[k as keyof Settings];
    if (!check) continue;
    if (!check(v)) throw new Error(`invalid value for ${k}`);
    up.run(k, JSON.stringify(v));
  }
  return getSettings(db);
}
