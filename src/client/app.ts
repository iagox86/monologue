import { addPractice, emit, init, onChange, saveSettings, state, streakInfo, sync, today } from './state.ts';
import { kvGet, kvSet } from './idb.ts';
import { clearReminder, enablePush, pushSupported, sendTestPush } from './push.ts';
import { getModule, modules } from './modules/registry.ts';
import type { ClientModule, MountResult } from './modules/types.ts';
import type { LessonPayload, ScheduleMode } from '../shared/types.ts';
import { esc, mmss } from './util.ts';
import { mountPlanEditor } from './planedit.ts';

declare const __VERSION__: string;
const root = document.getElementById('app')!;
{
  // So it's easy to tell which build is running after an update.
  const v = document.createElement('div');
  v.id = 'ver';
  v.textContent = `v${__VERSION__}`;
  document.body.append(v);
}
type View = 'home' | 'session' | 'settings' | 'plan';
let view: View = 'home';
let message = '';
let loadingLesson = false; // a lesson is being fetched: don't redraw over the loading panel

// ---- lesson session ----
interface Session {
  module: ClientModule;
  ms: number;
  last: number;
  /** A module can pause the clock for screens that aren't practice (e.g. importing a book). */
  paused?: boolean;
  /** The user (or switching apps) put the session on hold: the clock stops and the lesson is greyed out. */
  held?: boolean;
  mounted?: MountResult;
}
let session: Session | null = null;
let tickTimer: number | undefined;
let wasMet = false;
let modDepth = 0; // screens the module has pushed on top of its first one
let backCb: ((depth: number) => void) | null = null;

function toast(text: string) {
  document.getElementById('toast')?.remove();
  const t = document.createElement('div');
  t.id = 'toast';
  t.textContent = text;
  document.body.appendChild(t);
  window.setTimeout(() => t.remove(), 6000);
}

function tick() {
  if (!session) return;
  const now = Date.now();
  // Only count time while the tab is visible and focused.
  if (!session.paused && !session.held && document.visibilityState === 'visible' && document.hasFocus()) {
    const dt = Math.min(now - session.last, 5000);
    session.ms += dt;
    void addPractice(dt, session.module.id);
  }
  session.last = now;
  const info = streakInfo();
  if (info.goalMetToday && !wasMet) {
    void clearReminder();
    toast('🎉 Daily goal complete!');
  }
  wasMet = info.goalMetToday;

  // Update the clock in place so the module UI is never re-rendered.
  const goal = state.settings.goalMinutes * 60;
  const t = document.getElementById('sess-timer');
  if (t) {
    t.textContent = mmss(session.ms / 1000);
    t.classList.toggle('paused', !!(session.paused || session.held));
  }
  const g = document.getElementById('sess-goal');
  if (g) g.textContent = `today ${mmss(info.todaySeconds)} / ${mmss(goal)}${info.goalMetToday ? ' ✓' : ''}`;
  const bar = document.getElementById('sess-bar');
  if (bar) bar.style.width = `${Math.min(100, (info.todaySeconds / goal) * 100)}%`;
}

async function fetchLesson(m: ClientModule): Promise<LessonPayload | null> {
  if (!m.offline) return null;
  // Prefer the cached plan (works offline); fall back to an on-demand lesson.
  const items = state.plan.flatMap((d) => d.items.map((it) => ({ day: d.day, ...it })));
  const any = items.find((it) => it.day === today() && it.module === m.id && it.lesson) ?? items.find((it) => it.module === m.id && it.lesson);
  if (any?.lesson) return any.lesson;
  const r = await fetch(`/api/lessons/${m.id}`);
  if (!r.ok) throw new Error('No cached lesson for this module and the server is unreachable.');
  return r.json();
}

async function startSession(m: ClientModule) {
  let lesson: LessonPayload | null;
  loadingLesson = true;
  // A lesson that isn't cached is built on the server (translations, glossary), which can take several seconds.
  const slow = window.setTimeout(() => {
    root.innerHTML = `<div class="loading"><div class="spinner"></div><p>Getting your ${esc(m.name)} lesson ready…</p>
      <p class="muted">The server is preparing it (translations, word glosses); this can take a few seconds, or longer the first time.</p></div>`;
  }, 250);
  try {
    lesson = await fetchLesson(m);
  } catch (e) {
    clearTimeout(slow);
    loadingLesson = false;
    message = (e as Error).message;
    return render();
  }
  clearTimeout(slow);
  loadingLesson = false;
  session = { module: m, ms: 0, last: Date.now() };
  wasMet = streakInfo().goalMetToday;
  view = 'session';
  modDepth = 0;
  backCb = null;
  history.pushState({ v: 'session', d: 0 }, '');
  renderSession();
  void emit('session.start', m.id, {});
  tickTimer = window.setInterval(tick, 1000);

  try {
    session.mounted =
      m.mount(document.getElementById('module-root')!, {
        lesson,
        emit: (type, payload, opts) => emit(type, m.id, payload, opts?.state === true),
        api: async <T>(path: string, body?: unknown) => {
          let r: Response;
          try {
            r = await fetch(`/api/m/${m.id}/${path}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body ?? {}),
            });
          } catch {
            throw new Error('Could not reach the server.');
          }
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error((j as { error?: string }).error ?? `Server error ${r.status}`);
          return j as T;
        },
        online: () => navigator.onLine,
        pushScreen: () => history.pushState({ v: 'session', d: ++modDepth }, ''),
        back: () => history.back(),
        setTimerPaused: (paused) => {
          if (session) {
            tick(); // settle time up to now under the old state
            session.paused = paused;
            tick(); // refresh the clock's look right away
          }
        },
        onBack: (cb) => (backCb = cb),
        storage: {
          get: <T>(k: string) => kvGet<T>(`mod:${m.id}:${k}`),
          set: (k, v) => kvSet(`mod:${m.id}:${k}`, v).then(() => undefined),
        },
      }) ?? undefined;
  } catch (e) {
    message = `Module failed to start: ${(e as Error).message}`;
  }
}

/** Ends the lesson. Returns false if the module asked to hold (e.g. it is showing a summary first). */
async function stopSession(fromPop = false): Promise<boolean> {
  if (!session) return true;
  try {
    if ((await session.mounted?.onFinish?.()) === false) return false;
  } catch (e) {
    console.warn('onFinish failed', e);
  }
  tick();
  clearInterval(tickTimer);
  session.mounted?.cleanup?.();
  await emit('session.end', session.module.id, { seconds: Math.round(session.ms / 1000) });
  session = null;
  document.body.classList.remove('held');
  state.feedback = true; // the opt-out applies to one lesson only
  view = 'home';
  render();
  void sync();
  // Drop the history entries the lesson pushed (unless the user's own Back did it already).
  if (!fromPop) history.go(-(modDepth + 1));
  modDepth = 0;
  backCb = null;
  return true;
}

// ---- browser back/forward ----
history.replaceState({ v: 'home', d: 0 }, '');
window.addEventListener('popstate', async (e) => {
  const st = e.state as { v?: string; d?: number } | null;
  if (session) {
    if (st?.v === 'session' && (st.d ?? 0) < modDepth) {
      modDepth = st.d ?? 0;
      backCb?.(modDepth);
      return;
    }
    if (st?.v === 'session') {
      // Forward into a screen that no longer exists: step back to where we are.
      if ((st.d ?? 0) > modDepth) history.back();
      return;
    }
    // Back out of the lesson entirely.
    const depth = modDepth;
    if (!(await stopSession(true))) {
      // The module held the exit (showing a summary); put the lesson's entry back.
      modDepth = Math.max(depth, 0);
      history.pushState({ v: 'session', d: 0 }, '');
      modDepth = 0;
    }
    return;
  }
  if (st?.v === 'session') {
    history.replaceState({ v: 'home', d: 0 }, ''); // a forward entry for a lesson that is over
    view = 'home';
    render();
    return;
  }
  view = st?.v === 'settings' || st?.v === 'plan' ? (st.v as View) : 'home';
  message = '';
  render();
});

// ---- hold (pause) ----
function setHold(on: boolean) {
  if (!session || !!session.held === on) return;
  tick(); // settle time up to now under the old state
  session.held = on;
  document.body.classList.toggle('held', on);
  document.getElementById('hold')?.toggleAttribute('hidden', !on);
  window.dispatchEvent(new Event('mono-hold'));
  tick();
}
// Switching apps or tabs holds the session; coming back shows Resume.
document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && setHold(true));
window.addEventListener('blur', () => setHold(true));

// ---- rendering ----
const feedbackLabel = () => (state.feedback ? '🧠 Learning from this lesson' : '🌙 Not learning from this lesson');

function renderSession() {
  const m = session!.module;
  root.innerHTML = `
    <div class="sesshead"><button class="timer" id="sess-timer" data-act="hold" title="Pause">0:00</button><span class="muted" id="sess-goal"></span>
      <button class="small" data-act="stop">Finish</button></div>
    <div class="bar"><div id="sess-bar"></div></div>
    ${m.learns ? `<button class="ghost small" data-act="feedback" id="fb-btn">${feedbackLabel()}</button>
      <p class="muted" id="fb-note">${state.feedback ? '' : "Lookups and mistakes from here on won't shape future lessons."}</p>` : ''}
    <div id="module-root"></div>
    <div id="hold" hidden><div><p>Paused</p><button data-act="resume">Resume</button></div></div>`;
  tick();
}

function render() {
  if (view === 'session' || loadingLesson) return; // the session view is updated in place
  if (view !== 'plan') root.onclick = root.onchange = null; // the plan editor's handlers
  const info = streakInfo();
  const goal = state.settings.goalMinutes * 60;
  const pct = Math.min(100, (info.todaySeconds / goal) * 100);

  if (view === 'plan') {
    void mountPlanEditor(root, () => history.back());
    return;
  }
  if (view === 'settings') {
    const s = state.settings;
    root.innerHTML = `
      <h1>Settings</h1>
      ${state.user ? `<p class="muted">Signed in as <b>${esc(state.user)}</b></p>` : ''}
      <label>Daily goal (minutes) <input type="number" min="1" max="240" data-set="goalMinutes" value="${s.goalMinutes}"></label>
      <label>Day starts at (hour, 0–12) <input type="number" min="0" max="12" data-set="dayStartHour" value="${s.dayStartHour}"></label>
      <label>Reminder hour (0–23) <input type="number" min="0" max="23" data-set="reminderHour" value="${s.reminderHour}"></label>
      <label class="row"><input type="checkbox" data-set="reminderEnabled" ${s.reminderEnabled ? 'checked' : ''}> Evening reminder</label>
      <h2>Daily lessons</h2>
      ${
        state.planSource === 'file' || state.planSource === 'user'
          ? `<p class="muted left">${state.planSource === 'user' ? 'Your lessons follow the plan you built.' : 'Your lessons are set by <code>plans.yaml</code> on the server.'}</p>`
          : `${state.planError ? `<p class="err">plans.yaml has a problem, so these settings are used instead: ${esc(state.planError)}</p>` : ''}
      <label>Mode <select data-set="scheduleMode">
        ${(['single', 'random', 'rotate'] as ScheduleMode[])
          .map((v) => `<option value="${v}" ${s.scheduleMode === v ? 'selected' : ''}>${{ single: 'Single module', random: 'Random', rotate: 'Rotate' }[v]}</option>`)
          .join('')}</select></label>
      ${
        s.scheduleMode === 'single'
          ? `<label>Module <select data-set="singleModule">${modules
              .map((m) => `<option value="${m.id}" ${s.singleModule === m.id ? 'selected' : ''}>${esc(m.name)}</option>`)
              .join('')}</select></label>`
          : `<p class="muted left">Enabled modules (rotation follows this order)</p>${modules
              .map((m) => `<label class="row"><input type="checkbox" data-mod="${m.id}" ${s.enabledModules.includes(m.id) ? 'checked' : ''}> ${esc(m.name)}${m.offline ? '' : ' <span class="muted">(online only)</span>'}</label>`)
              .join('')}`
      }
`
      }
      <button class="ghost" data-act="planedit">Edit lesson plan…</button>
      <h2>Notifications</h2>
      ${pushSupported() ? `<button data-act="push">Enable notifications on this device</button><button class="ghost" data-act="pushtest">Send test notification</button>` : '<p class="muted">Notifications unavailable in this browser.</p>'}
      <p class="muted">${esc(message)}</p>
      <button class="ghost" data-act="home">Back</button>`;
    return;
  }

  const freeze = info.freezeHeld ? '🧊 Freeze ready' : `Next freeze in ${info.daysToFreeze} day${info.daysToFreeze === 1 ? '' : 's'}`;
  const sync_ = state.signedOut
    ? '<a href="/api/login">Signed out — tap to sign in</a>'
    : state.syncError
    ? `Sync error: ${esc(state.syncError)}`
    : state.lastSync
      ? `Synced ${new Date(state.lastSync).toLocaleTimeString()}`
      : 'Not synced yet';

  const items = state.plan.find((d) => d.day === today())?.items ?? [];
  const blocked = (m: ClientModule) => !m.offline && !navigator.onLine;
  const spent = (module: string) => (state.modToday.day === today() ? state.modToday.ms[module] ?? 0 : 0);
  const isDone = (it: { module: string; minutes?: number }) => spent(it.module) >= (it.minutes ?? 5) * 60_000 * 0.8;
  const firstTodo = items.findIndex((it) => !isDone(it));
  const todayCard = items.length
    ? `<div class="card"><div class="muted left">Today's plan</div>${items
        .map((it, i) => {
          const m = getModule(it.module);
          if (!m) return '';
          const done = isDone(it);
          const mins = it.minutes ?? it.lesson?.estimateMinutes;
          return `<div class="step${done ? ' done' : ''}"><span class="n">${done ? '✓' : i + 1}</span>
            <div class="grow"><b>${esc(m.name)}</b><div class="muted left">${mins ? `~${mins} min` : ''}${!m.offline ? `${mins ? ' · ' : ''}live, needs a connection` : ''}</div></div>
            <button class="small${i === firstTodo ? '' : ' ghost'}" data-start="${m.id}" ${blocked(m) ? 'disabled' : ''}>${blocked(m) ? 'Offline' : done ? 'Again' : 'Start'}</button></div>`;
        })
        .join('')}</div>`
    : `<div class="card"><p class="muted">No lesson planned yet — it appears after the first sync.</p></div>`;
  const inPlan = new Set(items.map((it) => it.module));
  const others = modules
    .filter((m) => !inPlan.has(m.id) && (state.planSource === 'file' || state.settings.enabledModules.includes(m.id)))
    .map((m) => `<button class="ghost" data-start="${m.id}" ${blocked(m) ? 'disabled' : ''}>${esc(m.name)}</button>`)
    .join('');

  root.innerHTML = `
    <h1 class="brand"><img src="/icon.svg" alt="" width="36" height="36"> Monologue${state.user ? `<span class="who">${esc(state.user)}</span>` : ''}</h1>
    <div class="big">🔥 ${info.streak}</div>
    <p class="muted">day streak · best ${info.best} · ${freeze}</p>
    <div class="bar"><div style="width:${pct}%"></div></div>
    <p>Today ${mmss(info.todaySeconds)} / ${mmss(goal)}${info.goalMetToday ? ' ✓ goal met' : ''}</p>
    ${message ? `<p class="err">${esc(message)}</p>` : ''}
    ${todayCard}
    <label class="row"><input type="checkbox" data-act="feedback" ${state.feedback ? 'checked' : ''}> Learn from my next lesson
      <span class="muted">(off: lookups &amp; mistakes won't shape future lessons)</span></label>
    ${others ? `<p class="muted left">Or practice something else</p>${others}` : ''}
    <button class="ghost" data-act="settings">Settings</button>
    <p class="muted">${navigator.onLine ? 'Online' : 'Offline'} · ${state.pending} pending · ${sync_}</p>`;
}

root.addEventListener('click', async (e) => {
  const t = e.target as HTMLElement;
  const start = t.closest('[data-start]')?.getAttribute('data-start');
  if (start) {
    const m = getModule(start);
    message = '';
    if (m) await startSession(m);
    return;
  }
  const el = t.closest('[data-act]');
  const act = el?.getAttribute('data-act');
  if (!act) return;
  if (act === 'stop') await stopSession();
  else if (act === 'hold') setHold(!session?.held);
  else if (act === 'resume') setHold(false);
  else if (act === 'feedback') {
    // Checkbox on the home screen; button inside a lesson.
    state.feedback = el instanceof HTMLInputElement ? el.checked : !state.feedback;
    const b = document.getElementById('fb-btn');
    if (b) b.textContent = feedbackLabel();
    const n = document.getElementById('fb-note');
    if (n) n.textContent = state.feedback ? '' : "Lookups and mistakes from here on won't shape future lessons.";
  } else if (act === 'settings') {
    view = 'settings';
    history.pushState({ v: 'settings', d: 0 }, '');
    render();
  } else if (act === 'planedit') {
    view = 'plan';
    history.pushState({ v: 'plan', d: 0 }, '');
    render();
  } else if (act === 'home') history.back();
  else if (act === 'push') ((message = await enablePush()), render());
  else if (act === 'pushtest') ((message = await sendTestPush()), render());
});

root.addEventListener('change', async (e) => {
  const el = e.target as HTMLInputElement | HTMLSelectElement;
  const mod = el.getAttribute('data-mod');
  if (mod) {
    // Keep registry order so the rotation order is stable and predictable.
    const on = new Set(state.settings.enabledModules);
    (el as HTMLInputElement).checked ? on.add(mod) : on.delete(mod);
    const list = modules.map((m) => m.id).filter((id) => on.has(id));
    if (!list.length) {
      message = 'Keep at least one module enabled.';
      return render();
    }
    message = '';
    await saveSettings({ enabledModules: list });
    return render();
  }
  const key = el.getAttribute('data-set');
  if (!key) return;
  const value =
    el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
  await saveSettings({ [key]: value });
  if (key === 'scheduleMode') render();
});

onChange(() => {
  if (view === 'home') render();
});

window.addEventListener('online', () => void sync().then(() => view === 'home' && render()));
window.addEventListener('offline', () => view === 'home' && render());
/** Expired proxy session: go through the login page, but only from the home screen (never mid-lesson) and not in a loop. */
function maybeSignIn() {
  if (!state.signedOut || view !== 'home') return;
  const last = Number(sessionStorage.getItem('signInAt') ?? 0);
  if (Date.now() - last < 120_000) return;
  sessionStorage.setItem('signInAt', String(Date.now()));
  location.href = '/api/login';
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void sync().then(maybeSignIn);
});
setInterval(() => void sync(), 60_000);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('SW registration failed', e));
}

await init();
render();
void sync().then(maybeSignIn);
