import { diffWords, sameFrench } from '../../shared/frtext.ts';
import { esc } from '../util.ts';
import type { ClientModule } from './types.ts';

interface Scenario { character: string; partner: string; location: string; relationship: string; want: string; setup: string }
interface Msg { role: 'user' | 'assistant'; content: string; gloss?: string; hint?: string; aside?: boolean }
interface Turn { reply: string; gloss: string; misread?: string | null; fix: { fixed: string; note: string; cats: string[] } | null }
interface Pending { idx: number; original: string; fix: NonNullable<Turn['fix']>; turn: Turn; tries: number; last: string }

const LEVELS = ['A2', 'B1', 'B2'];
const SKIP_AFTER = 3;

// Live module: improv in French. The partner speaks French; each line you write gets language feedback,
// and you must type the corrected line before the scene continues.
export const frenchimprov: ClientModule = {
  id: 'frenchimprov',
  name: 'French improv',
  offline: false,
  learns: true,
  mount(el, ctx) {
    let scenario: Scenario | null = null;
    let history: Msg[] = [];
    let pending: Pending | null = null;
    let level = 'B1';
    let busy = false;
    let gen = 0;
    let corrections = 0;
    let sceneFixes: { original: string; fixed: string; cats: string[] }[] = []; // this scene only
    let asideMode = false; // the next line is an out-of-scene question (typing (…) does the same)

    el.innerHTML = `
      <div class="row2"><label class="row">Level <select id="fi-level">${LEVELS.map((l) => `<option>${l}</option>`).join('')}</select></label>
        <span><button class="ghost small" id="fi-end" type="button">End scene</button> <button class="ghost small" id="fi-new" type="button">New scene</button></span></div>
      <div id="fi-sc" class="card"></div>
      <div id="fi-log" class="log"></div>
      <div id="fi-fix"></div>
      <div id="fi-reflect"></div>
      <p id="fi-err" class="err"></p>
      <form id="fi-form" class="row"><button type="button" id="fi-aside" class="ghost small" title="Ask a question outside the scene (or type it in parentheses)">( )</button>
        <input id="fi-in" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Ta réplique…" disabled><button id="fi-go" disabled>OK</button></form>`;
    const $ = <T extends HTMLElement>(id: string) => el.querySelector('#' + id) as T;
    const input = $<HTMLInputElement>('fi-in');

    void ctx.storage.get<string>('level').then((l) => {
      if (l && LEVELS.includes(l)) level = l;
      $<HTMLSelectElement>('fi-level').value = level;
    });
    $<HTMLSelectElement>('fi-level').addEventListener('change', (e) => {
      level = (e.target as HTMLSelectElement).value;
      void ctx.storage.set('level', level);
    });

    const err = (m: string) => ($('fi-err').textContent = m);
    const scenePlaceholder = () => (pending ? 'Tape la phrase corrigée…' : 'Ta réplique…');
    function setAside(on: boolean) {
      asideMode = on;
      $('fi-aside').classList.toggle('on', on);
      input.placeholder = on ? '(Ask anything — English is fine)' : scenePlaceholder();
    }
    $('fi-aside').addEventListener('click', () => {
      setAside(!asideMode);
      input.focus();
    });
    const setBusy = (b: boolean) => {
      busy = b;
      input.disabled = b || !scenario;
      $<HTMLButtonElement>('fi-go').disabled = b || !scenario;
      $<HTMLButtonElement>('fi-new').disabled = b;
      $<HTMLButtonElement>('fi-end').disabled = b;
    };

    function log() {
      const box = $('fi-log');
      box.innerHTML = history
        .map((m, i) =>
          m.aside
            ? `<div class="msg aside ${m.role}">${m.role === 'user' ? '( ' : ''}${esc(m.content)}${m.role === 'user' ? ' )' : ''}</div>`
            : m.role === 'user'
            ? `<div class="msg user">${esc(m.content)}</div>`
            : `${m.hint ? `<div class="hint-note">💡 ${esc(m.hint)}</div>` : ''}<div class="msg assistant">${esc(m.content)}${m.gloss ? `<div class="gloss muted" hidden>${esc(m.gloss)}</div><button type="button" class="en" data-gloss="${i}">EN</button>` : ''}</div>`,
        )
        .join('');
      box.scrollTop = box.scrollHeight;
    }
    $('fi-log').addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('[data-gloss]');
      const g = b?.parentElement?.querySelector('.gloss') as HTMLElement | null;
      if (g) g.hidden = !g.hidden;
    });

    function renderFix() {
      const box = $('fi-fix');
      if (!pending) {
        box.innerHTML = '';
        input.placeholder = asideMode ? input.placeholder : scenePlaceholder();
        return;
      }
      const p = pending;
      const diff = p.tries ? diffWords(p.last, p.fix.fixed) : null;
      box.innerHTML = `
        <div class="card fix">
          <div class="muted left">You wrote</div><div class="orig">${esc(p.original)}</div>
          ${p.fix.note ? `<div class="note">${esc(p.fix.note)}</div>` : ''}
          <div class="muted left">Correct version — type it below</div>
          <div class="target">${diff ? diff.map((d) => `<span class="${d.ok ? 'ok' : 'bad'}">${esc(d.w)}</span>`).join(' ') : esc(p.fix.fixed)}</div>
          ${p.tries ? `<div class="muted left">Not quite — fix the highlighted words (accents count).</div>` : ''}
          ${p.tries >= SKIP_AFTER ? '<button type="button" class="ghost small" id="fi-skip">Skip this one</button>' : ''}
        </div>`;
      input.placeholder = 'Tape la phrase corrigée…';
      $('fi-skip')?.addEventListener('click', () => resolveFix(true));
    }

    function resolveFix(skipped: boolean) {
      if (!pending) return;
      const p = pending;
      pending = null;
      void ctx.emit('correction.done', { tries: p.tries + (skipped ? 0 : 1), skipped });
      history[p.idx] = { role: 'user', content: p.fix.fixed }; // the scene continues with the corrected line
      history.push({ role: 'assistant', content: p.turn.reply, gloss: p.turn.gloss, hint: p.turn.misread ?? undefined });
      input.value = '';
      renderFix();
      log();
      input.focus();
    }

    async function start() {
      if (!ctx.online()) return err('French improv needs a connection to the server.');
      const my = ++gen;
      err('');
      history = [];
      pending = null;
      scenario = null;
      sceneFixes = [];
      $('fi-reflect').innerHTML = '';
      renderFix();
      log();
      $('fi-sc').textContent = 'Setting the scene…';
      setBusy(true);
      try {
        const s = await ctx.api<Scenario>('scenario', {});
        if (my !== gen) return;
        scenario = s;
        $('fi-sc').innerHTML = `<p><b>You:</b> ${esc(s.character)}<br><b>Partner:</b> ${esc(s.partner)}<br><b>Where:</b> ${esc(s.location)}<br>
          <b>Relationship:</b> ${esc(s.relationship)}<br><b>You want:</b> ${esc(s.want)}</p><p><i>${esc(s.setup)}</i></p>
          <div class="muted left">The scene is in French. Your lines get language feedback, not a score.</div>`;
        const t = await ctx.api<Turn>('turn', { scenario, level, history: [], line: null });
        if (my !== gen) return;
        history.push({ role: 'assistant', content: t.reply, gloss: t.gloss });
        log();
      } catch (e) {
        if (my !== gen) return;
        $('fi-sc').textContent = '';
        err((e as Error).message);
      } finally {
        if (my === gen) {
          setBusy(false);
          if (scenario) input.focus();
        }
      }
    }

    $('fi-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const text = input.value.trim();
      if (!text || busy || !scenario) return;
      err('');

      // Out-of-scene question: "(…)" or the ( ) toggle. Never corrected, never part of the scene.
      const paren = text.startsWith('(');
      if (paren || asideMode) {
        const question = (paren ? text.replace(/^\(\s*/, '').replace(/\s*\)\s*$/, '') : text).trim();
        if (!question) return;
        const my = gen;
        history.push({ role: 'user', content: question, aside: true });
        input.value = '';
        setAside(false);
        log();
        setBusy(true);
        try {
          const scene = history.filter((m) => !m.aside).map((m) => ({ role: m.role, content: m.content }));
          const r = await ctx.api<{ answer: string }>('aside', { scenario, level, history: scene, question });
          if (my !== gen) return;
          history.push({ role: 'assistant', content: r.answer, aside: true });
          void ctx.emit('aside', { question, answer: r.answer });
          log();
        } catch (e) {
          if (my !== gen) return;
          history.pop();
          input.value = `(${question})`;
          log();
          err((e as Error).message);
        } finally {
          if (my === gen) {
            setBusy(false);
            input.focus();
          }
        }
        return;
      }

      // Typing the correction.
      if (pending) {
        pending.last = text;
        if (sameFrench(text, pending.fix.fixed)) {
          pending.tries++;
          return resolveFix(false);
        }
        pending.tries++;
        input.value = '';
        return renderFix();
      }

      const my = gen;
      const prior = history.filter((m) => !m.aside).map((m) => ({ role: m.role, content: m.content }));
      history.push({ role: 'user', content: text });
      input.value = '';
      log();
      setBusy(true);
      try {
        const t = await ctx.api<Turn>('turn', { scenario, level, history: prior, line: text });
        if (my !== gen) return;
        if (!t.fix) {
          void ctx.emit('line', { ok: true, misread: !!t.misread });
          history.push({ role: 'assistant', content: t.reply, gloss: t.gloss, hint: t.misread ?? undefined });
          log();
        } else {
          corrections++;
          sceneFixes.push({ original: text, fixed: t.fix.fixed, cats: t.fix.cats });
          void ctx.emit('correction', { original: text, fixed: t.fix.fixed, note: t.fix.note, cats: t.fix.cats });
          pending = { idx: history.length - 1, original: text, fix: t.fix, turn: t, tries: 0, last: '' };
          renderFix();
        }
      } catch (e) {
        if (my !== gen) return;
        history.pop(); // let them resend
        input.value = text;
        log();
        err((e as Error).message);
      } finally {
        if (my === gen) {
          setBusy(false);
          input.focus();
        }
      }
    });
    $('fi-new').addEventListener('click', () => void start());
    $('fi-end').addEventListener('click', async () => {
      if (!scenario || busy) return;
      const lines = history.filter((m) => m.role === 'user' && !m.aside).length;
      if (!lines) return err('Write a line or two first.');
      err('');
      pending = null;
      renderFix();
      const my = ++gen;
      input.disabled = true;
      $<HTMLButtonElement>('fi-go').disabled = true;
      // What happened, straight from the scene.
      const cats = new Map<string, number>();
      for (const f of sceneFixes) for (const c of f.cats) cats.set(c, (cats.get(c) ?? 0) + 1);
      const top = [...cats].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([c, n]) => `${esc(c)} ×${n}`).join(', ');
      const box = $('fi-reflect');
      const base = `<div class="card reflect"><p><b>${lines} line${lines === 1 ? '' : 's'}</b>, ${sceneFixes.length} needed a fix${top ? ` (${top})` : ''}.</p>
        ${sceneFixes.map((f) => `<div class="mistakes"><div class="muted">${esc(f.original)}</div><div><b>${esc(f.fixed)}</b></div></div>`).join('')}`;
      box.innerHTML = base + '<p class="muted" id="fi-tip">Thinking about the scene…</p></div>';
      try {
        if (!ctx.online()) throw new Error('offline');
        const r = await ctx.api<{ good: string; focus: string; phrase: string }>('reflect', { history: history.filter((m) => !m.aside).map((m) => ({ role: m.role, content: m.content })), level, corrections: sceneFixes });
        if (my !== gen) return;
        box.innerHTML = base +
          `${r.good ? `<p><b>Good.</b> ${esc(r.good)}</p>` : ''}${r.focus ? `<p><b>Work on.</b> ${esc(r.focus)}</p>` : ''}${r.phrase ? `<p><b>Keep.</b> ${esc(r.phrase)}</p>` : ''}</div>`;
      } catch {
        if (my === gen) box.innerHTML = base + '</div>';
      }
    });

    void start();
    return { cleanup: () => void gen++ };
  },
};
