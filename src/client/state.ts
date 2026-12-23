import { kvGet, kvSet, outboxAdd, outboxAll, outboxDelete } from './idb.ts';
import { logicalDay } from '../shared/day.ts';
import { computeStreak, type StreakInfo } from '../shared/streak.ts';
import {
  DEFAULT_SETTINGS,
  type PlanDay,
  type PlanResponse,
  type Settings,
  type SyncEvent,
  type SyncRequest,
  type SyncResponse,
} from '../shared/types.ts';

export const state = {
  deviceId: '',
  settings: { ...DEFAULT_SETTINGS } as Settings,
  /** This device's practice, ms per logical day. */
  local: {} as Record<string, number>,
  /** Practice from other devices, seconds per day (from the last sync). */
  others: {} as Record<string, number>,
  plan: [] as PlanDay[],
  planVersion: '',
  planSource: 'settings' as 'user' | 'file' | 'settings',
  planError: undefined as string | undefined,
  user: null as string | null,
  /** The proxy wants a fresh login. */
  signedOut: false,
  /** Practice ms per module today (decides which steps of the plan are done). */
  modToday: { day: '', ms: {} as Record<string, number> },
  /** "Learn from this lesson": stamped on every event emitted. Reset to true after each lesson. */
  feedback: true,
  pending: 0,
  lastSync: null as number | null,
  syncError: null as string | null,
};

let listeners: (() => void)[] = [];
export const onChange = (f: () => void) => listeners.push(f);
const notify = () => listeners.forEach((f) => f());

export async function init() {
  state.deviceId = (await kvGet<string>('deviceId')) ?? crypto.randomUUID();
  await kvSet('deviceId', state.deviceId);
  state.settings = (await kvGet<Settings>('settings')) ?? state.settings;
  state.local = (await kvGet<Record<string, number>>('local')) ?? {};
  state.others = (await kvGet<Record<string, number>>('others')) ?? {};
  state.lastSync = (await kvGet<number>('lastSync')) ?? null;
  const cachedPlan = (await kvGet<PlanDay[]>('plan')) ?? [];
  // A plan cached by an older version of the app has a different shape: drop it and refetch.
  const usable = cachedPlan.every((d) => Array.isArray((d as { items?: unknown }).items));
  state.plan = usable ? cachedPlan : [];
  state.planVersion = usable ? ((await kvGet<string>('planVersion')) ?? '') : '';
  state.planSource = (await kvGet<'user' | 'file' | 'settings'>('planSource')) ?? 'settings';
  state.planError = await kvGet<string>('planError');
  state.user = (await kvGet<string>('user')) ?? null;
  const mt = await kvGet<typeof state.modToday>('modToday');
  state.modToday = mt && mt.day === today() ? mt : { day: today(), ms: {} };
  state.pending = (await outboxAll()).length;
}

export const today = () => logicalDay(Date.now(), state.settings.dayStartHour);

export function streakInfo(): StreakInfo {
  const days: Record<string, number> = { ...state.others };
  for (const [d, ms] of Object.entries(state.local)) days[d] = (days[d] ?? 0) + ms / 1000;
  return computeStreak(days, state.settings.goalMinutes * 60, today());
}

/** Credit practice time to the logical day it happened in. */
export async function addPractice(ms: number, moduleId?: string) {
  const d = today();
  state.local[d] = (state.local[d] ?? 0) + ms;
  if (moduleId) {
    if (state.modToday.day !== d) state.modToday = { day: d, ms: {} };
    state.modToday.ms[moduleId] = (state.modToday.ms[moduleId] ?? 0) + ms;
    await kvSet('modToday', state.modToday);
  }
  await kvSet('local', state.local);
  notify();
}

export async function emit(type: string, module: string | null, payload: unknown, forceFeedback = false) {
  const e: SyncEvent = { id: crypto.randomUUID(), module, type, v: 1, ts: Date.now(), fb: forceFeedback ? true : state.feedback, payload };
  await outboxAdd(e);
  state.pending++;
  notify();
}

/**
 * The reverse proxy answers a request without a valid session with a redirect to its login page, which a
 * background fetch can't follow (CORS). With redirect:'manual' that shows up as an "opaqueredirect" response.
 */
export class SignedOut extends Error {}
export async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(url, { ...init, redirect: 'manual' });
  if (r.type === 'opaqueredirect') throw new SignedOut('Signed out');
  return r;
}

let syncing = false;
export async function sync() {
  if (syncing || !navigator.onLine) return;
  syncing = true;
  try {
    const dirty = await kvGet<Partial<Settings>>('settingsDirty');
    if (dirty && Object.keys(dirty).length) {
      const pr = await apiFetch('/api/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(dirty),
      });
      if (!pr.ok) throw new Error(`settings ${pr.status}`);
      await kvSet('settingsDirty', {});
    }
    const events = await outboxAll<SyncEvent>();
    const practice = Object.fromEntries(Object.entries(state.local).map(([d, ms]) => [d, Math.floor(ms / 1000)]));
    const body: SyncRequest = { deviceId: state.deviceId, events, practice };
    const r = await apiFetch('/api/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`sync ${r.status}`);
    const res: SyncResponse = await r.json();
    for (const e of events) await outboxDelete(e.id);
    state.pending = (await outboxAll()).length;
    state.settings = res.settings;
    state.others = res.others;
    state.user = res.user;
    state.lastSync = Date.now();
    state.syncError = null;
    state.signedOut = false;
    if (res.planVersion !== state.planVersion) {
      const pr = await apiFetch('/api/plan');
      if (pr.ok) {
        const plan: PlanResponse = await pr.json();
        state.plan = plan.days;
        state.planVersion = plan.version;
        state.planSource = plan.source;
        state.planError = plan.error;
        await Promise.all([kvSet('plan', plan.days), kvSet('planVersion', plan.version), kvSet('planSource', plan.source), kvSet('planError', plan.error ?? null)]);
      }
    }
    await Promise.all([kvSet('settings', res.settings), kvSet('others', res.others), kvSet('lastSync', state.lastSync), kvSet('user', res.user)]);
  } catch (e) {
    state.signedOut = e instanceof SignedOut;
    state.syncError = (e as Error).message;
  } finally {
    syncing = false;
    notify();
  }
}

/** Settings edits are queued so offline changes survive until the next successful sync. */
export async function saveSettings(patch: Partial<Settings>) {
  state.settings = { ...state.settings, ...patch };
  const dirty = { ...((await kvGet<Partial<Settings>>('settingsDirty')) ?? {}), ...patch };
  await Promise.all([kvSet('settings', state.settings), kvSet('settingsDirty', dirty)]);
  notify();
  await sync();
}
