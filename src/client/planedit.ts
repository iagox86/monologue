import { apiFetch } from './state.ts';
import { esc } from './util.ts';

// A small editor for the daily lesson plan: ordered steps, each a fixed module or "pick one from a list",
// with an optional per-weekday override. Saved per user on the server.

type Mode = 'single' | 'random' | 'rotate';
type Step = { module: string; minutes?: number } | { pick: Mode; from: string[]; minutes?: number };
interface Plans { default: Step[]; weekdays: Record<string, Step[]> }
interface Loaded { source: string; error?: string; plans: Plans | null; modules: { id: string; name: string }[] }

const DAYS: [string, string][] = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'], ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];
const MODES: [Mode, string][] = [['rotate', 'Rotate'], ['random', 'Random'], ['single', 'First available']];

export async function mountPlanEditor(el: HTMLElement, close: () => void) {
  let data: Loaded;
  try {
    const r = await apiFetch('/api/plans/edit');
    if (!r.ok) throw new Error(String(r.status));
    data = await r.json();
  } catch {
    el.innerHTML = `<h1>Lesson plan</h1><p class="muted">The plan editor needs a connection to the server.</p><button class="ghost" data-pe="close">Back</button>`;
    el.onclick = (e) => ((e.target as HTMLElement).closest('[data-pe="close"]') ? close() : undefined);
    return;
  }
  const names = new Map(data.modules.map((m) => [m.id, m.name]));
  const first = data.modules[0]?.id ?? 'freeform';
  const plans: Plans = JSON.parse(JSON.stringify(data.plans ?? { default: [{ module: first }], weekdays: {} }));
  plans.weekdays ??= {};
  let day = 'default';
  let note = data.error ? `The current plan has a problem: ${data.error}` : '';
  let saved = data.source === 'user';

  const steps = () => (day === 'default' ? plans.default : plans.weekdays[day]);
  const modOptions = (sel: string) => data.modules.map((m) => `<option value="${m.id}" ${m.id === sel ? 'selected' : ''}>${esc(m.name)}</option>`).join('');

  function stepHtml(s: Step, i: number, n: number) {
    const kind = 'module' in s ? 'module' : 'pick';
    return `<div class="card pstep" data-i="${i}">
      <div class="prow">
        <select data-pe-kind>${[['module', 'Always'], ['pick', 'Pick one of…']].map(([v, l]) => `<option value="${v}" ${v === kind ? 'selected' : ''}>${l}</option>`).join('')}</select>
        ${'module' in s ? `<select data-pe-mod>${modOptions(s.module)}</select>` : `<select data-pe-mode>${MODES.map(([v, l]) => `<option value="${v}" ${v === s.pick ? 'selected' : ''}>${l}</option>`).join('')}</select>`}
        <input type="number" min="1" max="120" placeholder="min" data-pe-min value="${s.minutes ?? ''}" title="Target minutes (optional)">
      </div>
      ${'pick' in s ? `<div class="pchecks">${data.modules.map((m) => `<label class="row"><input type="checkbox" data-pe-from="${m.id}" ${s.from.includes(m.id) ? 'checked' : ''}> ${esc(m.name)}</label>`).join('')}</div>` : ''}
      <div class="prow"><button class="small ghost" data-pe="up" ${i === 0 ? 'disabled' : ''}>↑</button><button class="small ghost" data-pe="down" ${i === n - 1 ? 'disabled' : ''}>↓</button><button class="small ghost" data-pe="del">Remove</button></div>
    </div>`;
  }

  function draw() {
    const cur = steps();
    el.innerHTML = `<h1>Lesson plan</h1>
      <p class="muted left">What each day's lessons are, in order. ${saved ? 'This is your own plan.' : data.source === 'file' ? 'Currently set by the server\'s plans file; saving makes it your own.' : 'Currently from the simple Settings schedule; saving makes this your plan.'}</p>
      <div class="seg">${[['default', 'Every day'], ...DAYS].map(([k, l]) => `<button class="small ${k === day ? '' : 'ghost'}" data-pe-day="${k}">${l}${k !== 'default' && plans.weekdays[k] ? ' •' : ''}</button>`).join('')}</div>
      ${day !== 'default' && !cur
        ? `<p class="muted left">${DAYS.find(([k]) => k === day)![1]} uses the every-day plan.</p><button data-pe="custom">Customize this day</button>`
        : `${cur!.map((s, i) => stepHtml(s, i, cur!.length)).join('')}
           <button class="ghost" data-pe="add">+ Add a step</button>
           ${day !== 'default' ? '<button class="ghost" data-pe="inherit">Use the every-day plan on this day</button>' : ''}`}
      ${note ? `<p class="${note.startsWith('Saved') ? 'good' : 'err'}">${esc(note)}</p>` : ''}
      <button data-pe="save">Save plan</button>
      ${saved ? '<button class="ghost" data-pe="reset">Go back to the server plan / Settings schedule</button>' : ''}
      <button class="ghost" data-pe="close">Back</button>`;
  }

  const stepAt = (t: HTMLElement) => steps()![Number(t.closest('[data-i]')!.getAttribute('data-i'))];

  el.onclick = async (e) => {
    const t = e.target as HTMLElement;
    const d = t.closest('[data-pe-day]')?.getAttribute('data-pe-day');
    if (d) return ((day = d), (note = ''), draw());
    const act = t.closest('[data-pe]')?.getAttribute('data-pe');
    if (!act) return;
    const cur = steps();
    const i = Number(t.closest('[data-i]')?.getAttribute('data-i'));
    if (act === 'close') return close();
    if (act === 'add') cur!.push({ module: first });
    else if (act === 'del') cur!.splice(i, 1);
    else if (act === 'up' && i > 0) [cur![i - 1], cur![i]] = [cur![i], cur![i - 1]];
    else if (act === 'down' && i < cur!.length - 1) [cur![i + 1], cur![i]] = [cur![i], cur![i + 1]];
    else if (act === 'custom') plans.weekdays[day] = JSON.parse(JSON.stringify(plans.default));
    else if (act === 'inherit') delete plans.weekdays[day];
    else if (act === 'save') {
      note = '';
      for (const s of [plans.default, ...Object.values(plans.weekdays)].flat()) if ('pick' in s && !s.from.length) note = 'A "pick one of" step needs at least one module ticked.';
      if (!plans.default.length || Object.values(plans.weekdays).some((w) => !w.length)) note = 'Every day needs at least one step (or use the every-day plan).';
      if (!note) {
        const r = await apiFetch('/api/plans/edit', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ plans }) });
        if (r.ok) ((saved = true), (note = 'Saved. Tomorrow\'s lessons follow this; today\'s change within a few seconds.'));
        else note = ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `Could not save (${r.status})`;
      }
    } else if (act === 'reset') {
      await apiFetch('/api/plans/edit', { method: 'DELETE' });
      return mountPlanEditor(el, close);
    }
    draw();
  };

  el.onchange = (e) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t.hasAttribute('data-pe-kind')) {
      const cur = steps()!;
      const i = Number(t.closest('[data-i]')!.getAttribute('data-i'));
      const m = cur[i].minutes;
      cur[i] = t.value === 'pick' ? { pick: 'rotate', from: data.modules.slice(0, 3).map((x) => x.id), minutes: m } : { module: first, minutes: m };
      return draw();
    }
    const s = stepAt(t);
    if (t.hasAttribute('data-pe-mod') && 'module' in s) s.module = t.value;
    else if (t.hasAttribute('data-pe-mode') && 'pick' in s) s.pick = t.value as Mode;
    else if (t.hasAttribute('data-pe-min')) s.minutes = t.value ? Math.max(1, Math.min(120, Math.round(Number(t.value)))) : undefined;
    else if (t.hasAttribute('data-pe-from') && 'pick' in s) {
      const id = t.getAttribute('data-pe-from')!;
      s.from = (t as HTMLInputElement).checked ? [...s.from, id] : s.from.filter((x) => x !== id);
    }
    note = '';
  };
  void names;
  draw();
}
