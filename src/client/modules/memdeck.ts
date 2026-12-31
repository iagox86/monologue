import {
  RANKS, RANK_NAME, SUITS, SUIT_SYMBOL, N,
  acaanBottom, acaanNumber, acaanQuestion, buildQuestions, cardAt, expected, fmtCard, halfContents, isRed, positionsOfRank, posOf, shuffle,
  type LessonKind, type Question,
} from '../../shared/memdeck.ts';
import { esc, mmss } from '../util.ts';
import type { ClientModule, ModuleCtx } from './types.ts';

interface Prefs { feedback: 'immediate' | 'end'; force: boolean; quick: boolean }
const DEFAULT_PREFS: Prefs = { feedback: 'immediate', force: true, quick: false };
/** Questions in a shortened run. */
const QUICK_N = 20;
const QUICK_LABEL: Partial<Record<LessonKind, string>> = { p2c: 'Position → card', c2p: 'Card → position', mixed: 'Mixed' };
const QUICK_KINDS = Object.keys(QUICK_LABEL) as LessonKind[];

/** One finished full run, kept for the progress graph. */
interface RunRecord { ts: number; kind: string; ms: number; n: number; correct: number }

interface MixData {
  questions: Question[];
  weak: { k: 'p2c' | 'c2p'; pos: number }[];
  summary: { seen: number; known: number; total: number };
}

interface Run {
  id: string;
  title: string;
  questions: Question[];
  flash?: boolean;
  /** Track a personal-best time (full-deck runs). */
  best?: boolean;
}

interface Result {
  q: Question;
  ok: boolean;
  ms: number | null;
  given: string;
  hints: number;
  /** A re-ask of a question missed earlier in this lesson (excluded from the score). */
  retry?: boolean;
}

// ---------- formatting ----------
const cardHtml = (card: string) => `<span class="${isRed(card) ? 'red' : ''}">${esc(fmtCard(card))}</span>`;

function promptText(q: Question): string {
  switch (q.t) {
    case 'p2c': return `Position ${q.pos}`;
    case 'c2p': return fmtCard(cardAt(q.pos));
    case 'next': return `After ${fmtCard(cardAt(q.pos))}`;
    case 'prev': return `Before ${fmtCard(cardAt(q.pos))}`;
    case 'quad': return `Four ${RANK_NAME[q.rank]}`;
    case 'acaan': return `${fmtCard(cardAt(q.pos))} at ${q.n} → bottom card`;
    case 'acaann': return `${fmtCard(cardAt(q.pos))}, bottom ${fmtCard(cardAt(q.bottom))} → number`;
    case 'half': return `Odd card out (${q.side} half)`;
  }
}

/** Questions answered with a card (the card pad) rather than a number. */
const isCardAnswer = (q: Question) => q.t === 'p2c' || q.t === 'acaan' || q.t === 'half' || q.t === 'next' || q.t === 'prev';

function answerText(q: Question): string {
  const e = expected(q);
  if (isCardAnswer(q)) return fmtCard(e as string);
  if (q.t === 'quad') return (e as number[]).join(', ');
  return String(e);
}

function promptHtml(q: Question): string {
  const big = (s: string) => `<div class="mdbig">${s}</div>`;
  const small = (s: string) => `<div class="mdq">${s}</div>`;
  switch (q.t) {
    case 'p2c': return small('Position') + big(String(q.pos));
    case 'c2p': return small('Where is') + big(cardHtml(cardAt(q.pos)));
    case 'next': return small('What goes here?') + big(cardHtml(cardAt(q.pos)) + ' <span class="gap">___</span>');
    case 'prev': return small('What goes here?') + big('<span class="gap">___</span> ' + cardHtml(cardAt(q.pos)));
    case 'quad': return small('Where are the four') + big(esc(RANK_NAME[q.rank]) + '?');
    case 'acaan':
      return small('Spectator names') + big(cardHtml(cardAt(q.pos))) + small('at number') + big(String(q.n)) +
        small('Which card goes on the <b>bottom</b>?');
    case 'acaann':
      return small('Bottom card is') + big(cardHtml(cardAt(q.bottom))) + small('Spectator names') +
        big(cardHtml(cardAt(q.pos))) + small('At what <b>number</b> does it land?');
    case 'half': return '';
  }
}

/** Progressive hints for ACAAN questions. */
function hintLines(q: Question): string[] {
  const x = (p: number) => fmtCard(cardAt(p));
  if (q.t === 'acaan') {
    const raw = q.pos - q.n;
    const b = acaanBottom(q.pos, q.n);
    return [
      `${x(q.pos)} is at stack position ${q.pos}.`,
      `Count back ${q.n}: ${q.pos} − ${q.n} = ${raw}${raw <= 0 ? ` → +52 = ${b}` : ''}.`,
      `Stack position ${b} is ${x(b)}.`,
    ];
  }
  if (q.t === 'acaann') {
    const raw = q.pos - q.bottom;
    return [
      `${x(q.pos)} is at ${q.pos}; the bottom card ${x(q.bottom)} is at ${q.bottom}.`,
      `${q.pos} − ${q.bottom} = ${raw}${raw <= 0 ? ` → +52 = ${acaanNumber(q.pos, q.bottom)}` : ''}.`,
    ];
  }
  return [];
}

const LESSONS: { kind: LessonKind; label: string; sub: string; best?: boolean }[] = [
  { kind: 'inorder', label: 'Deck in order, 1 → 52', sub: 'Recite the stack from the top', best: true },
  { kind: 'p2c', label: 'Position → card (all 52)', sub: 'Shuffled', best: true },
  { kind: 'c2p', label: 'Card → position (all 52)', sub: 'Shuffled', best: true },
  { kind: 'mixed', label: 'Mixed (104 questions)', sub: 'Both directions, shuffled', best: true },
  { kind: 'neighbours', label: 'Neighbours', sub: 'The card just before or after a given card' },
  { kind: 'quads', label: 'Four of a kind', sub: 'Find all four of 5 ranks' },
  { kind: 'swap', label: 'Odd card out', sub: 'A half of the stack, shuffled, with one intruder' },
  { kind: 'acaan', label: 'ACAAN trainer', sub: 'Which card goes on the bottom?' },
];

export const memdeck: ClientModule = {
  id: 'memdeck',
  name: 'Memdeck (Mnemonica)',
  offline: true,
  learns: true,
  mount(el, ctx: ModuleCtx) {
    const mix = (ctx.lesson?.data ?? null) as MixData | null;
    let prefs: Prefs = { ...DEFAULT_PREFS };
    let teardown: (() => void) | null = null; // for the active screen (timers, key handlers)
    let keyHandler: ((e: KeyboardEvent) => void) | null = null;

    /** Replace the screen. Leaving a screen runs its teardown, except for redraws within a run. */
    /** A clock that only advances while the tab is visible and focused. */
    let unfocusedMs = 0;
    let lostAt: number | null = null;
    const held = () => document.body.classList.contains('held');
    const focused = () => document.visibilityState === 'visible' && document.hasFocus() && !held();
    const syncFocus = () => {
      const t = performance.now();
      if (!focused() && lostAt === null) lostAt = t;
      else if (focused() && lostAt !== null) {
        unfocusedMs += t - lostAt;
        lostAt = null;
      }
    };
    if (!focused()) lostAt = performance.now();
    for (const ev of ['blur', 'focus', 'mono-hold']) window.addEventListener(ev, syncFocus);
    document.addEventListener('visibilitychange', syncFocus);
    const activeNow = () => performance.now() - unfocusedMs - (lostAt === null ? 0 : performance.now() - lostAt);

    /** Navigation: screens deeper than the menu are pushed on the browser history so Back works. */
    let depth = 0;
    let activeRun: { hasResults(): boolean; quit(): void } | null = null;
    const enter = () => {
      if (depth === 0) {
        ctx.pushScreen();
        depth = 1;
      }
    };
    const toMenu = () => (depth > 0 ? ctx.back() : void showMenu());
    ctx.onBack((d) => {
      depth = d;
      if (d !== 0) return;
      const r = activeRun;
      if (r?.hasResults()) {
        r.quit(); // Back out of a lesson shows what happened so far
        ctx.pushScreen();
        depth = 1;
      } else void showMenu();
    });

    const screen = (html: string, redraw = false) => {
      if (!redraw) {
        teardown?.();
        teardown = null;
      }
      keyHandler = null;
      el.innerHTML = html;
    };

    // ---------- delegated events ----------
    const clicks = new Map<string, () => void>();
    el.addEventListener('click', (e) => {
      const t = (e.target as HTMLElement).closest('[data-md]');
      if (t) clicks.get(t.getAttribute('data-md')!)?.();
    });
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) return;
      keyHandler?.(e);
    };
    document.addEventListener('keydown', onKeyDown);
    const reg = (id: string, f: () => void) => (clicks.set(id, f), `data-md="${id}"`);

    // ---------- menu ----------
    async function showMenu() {
      activeRun = null;
      clicks.clear();
      ctx.setTimerPaused(true); // browsing menus isn't practice
      const bests: Record<string, number | undefined> = {};
      for (const l of LESSONS) if (l.best) bests[l.kind] = await ctx.storage.get<number>(`best:${l.kind}`);
      const lessonBtn = (l: (typeof LESSONS)[number]) =>
        `<button class="ghost left lesson" ${reg('l:' + l.kind, () => startLesson(l))}>
           <b>${esc(quickOf(l) ? `${QUICK_LABEL[l.kind]} (${QUICK_N} random)` : l.label)}</b><span class="muted left">${esc(l.sub)}${!quickOf(l) && bests[l.kind] ? ` · best ${mmss(bests[l.kind]! / 1000)}` : ''}</span></button>`;
      screen(`
        ${mix
          ? `<div class="card"><div class="muted left">Today's mix · ${mix.questions.length} questions · ~${ctx.lesson!.estimateMinutes} min</div>
             <div class="muted left">${mix.summary.known}/${mix.summary.total} solid · ${mix.summary.seen} seen</div>
             <button ${reg('mix', () => startRun({ id: 'mix', title: "Today's mix", questions: mix.questions }))}>Start today's mix</button></div>`
          : ''}
        ${mix?.weak.length
          ? `<button class="ghost left lesson" ${reg('flash', () => startRun({ id: 'flash', title: 'Flashcards', flash: true, questions: mix.weak.map((w) => ({ t: w.k, pos: w.pos })) }))}>
               <b>Flashcards: weak cards</b><span class="muted left">${mix.weak.length} card${mix.weak.length === 1 ? '' : 's'} you've been missing</span></button>`
          : ''}
        <label class="row"><input type="checkbox" id="md-quick" ${prefs.quick ? 'checked' : ''}> Short runs: ${QUICK_N} random questions instead of the full deck</label>
        ${LESSONS.map(lessonBtn).join('')}
        <button class="ghost left lesson" ${reg('cards', () => (enter(), void showCardStats()))}><b>Card stats</b><span class="muted left">Which cards and ranks are solid, slow or shaky</span></button>
        <button class="ghost left lesson" ${reg('progress', () => (enter(), void showProgress()))}><b>Progress</b><span class="muted left">Full-run times over time</span></button>
        <button class="ghost left lesson" ${reg('explain', () => (enter(), showExplainer(toMenu)))}><b>How ACAAN works</b><span class="muted left">Explainer with a worked example</span></button>
        <h2>Settings</h2>
        <label>Show mistakes <select id="md-fb">
          <option value="immediate" ${prefs.feedback === 'immediate' ? 'selected' : ''}>Immediately</option>
          <option value="end" ${prefs.feedback === 'end' ? 'selected' : ''}>At the end</option></select></label>
        <label class="row"><input type="checkbox" id="md-force" ${prefs.force ? 'checked' : ''}> Re-ask missed questions later in the lesson</label>`);
      el.querySelector('#md-fb')!.addEventListener('change', (e) => savePrefs({ feedback: (e.target as HTMLSelectElement).value as Prefs['feedback'] }));
      el.querySelector('#md-quick')!.addEventListener('change', (e) => {
        savePrefs({ quick: (e.target as HTMLInputElement).checked });
        void showMenu();
      });
      el.querySelector('#md-force')!.addEventListener('change', (e) => savePrefs({ force: (e.target as HTMLInputElement).checked }));
    }
    function savePrefs(p: Partial<Prefs>) {
      prefs = { ...prefs, ...p };
      void ctx.storage.set('prefs', prefs);
    }

    const quickOf = (l: { kind: LessonKind }) => prefs.quick && QUICK_KINDS.includes(l.kind);

    async function startLesson(l: (typeof LESSONS)[number]) {
      const quick = quickOf(l);
      const run: Run = quick
        ? { id: l.kind, title: `${l.label} (${QUICK_N})`, questions: buildQuestions(l.kind).slice(0, QUICK_N) }
        : { id: l.kind, title: l.label, questions: buildQuestions(l.kind), best: l.best };
      if (l.kind === 'acaan' && !(await ctx.storage.get<boolean>('acaanSeen'))) {
        void ctx.storage.set('acaanSeen', true);
        enter();
        return showExplainer(() => startRun(run));
      }
      startRun(run);
    }

    // ---------- ACAAN explainer ----------
    function showExplainer(done: () => void) {
      clicks.clear();
      ctx.setTimerPaused(false); // reading the explainer counts
      let ex = acaanQuestion(() => Math.random());
      while (ex.t !== 'acaan') ex = acaanQuestion(() => Math.random());
      let step = 0;
      const draw = () => {
        const steps = hintLines(ex);
        const b = acaanBottom((ex as { pos: number }).pos, (ex as { n: number }).n);
        screen(`
          <h2>ACAAN: any card at any number</h2>
          <p>A spectator names a card <b>X</b> and a number <b>N</b>. You cut the deck (move the top <i>k</i> cards to the bottom, order unchanged) so that X ends up <b>N-th from the top</b>.</p>
          <p>The Mnemonica stack is a circle: a cut never changes the order, it only changes where the circle starts. After cutting <i>k</i> cards, the card that was at stack position <i>k</i> is on the <b>bottom</b>, and X has moved <i>k</i> places up.</p>
          <p class="rule"><b>The rule:</b> find X's stack position <i>p</i>. Count back <i>N</i> from it (wrapping 1 → 52) to get <i>k</i>. Cut so the card at stack position <i>k</i> is on the bottom.</p>
          <p class="muted left">Going the other way: if the card at stack position <i>b</i> is on the bottom, X lands at number <i>p − b</i> (add 52 if that's 0 or less).</p>
          <div class="card">
            <div class="muted left">Example: X = ${cardHtml(cardAt((ex as { pos: number }).pos))}, N = ${(ex as { n: number }).n}</div>
            ${steps.slice(0, step).map((s) => `<p>${esc(s)}</p>`).join('')}
            ${step >= steps.length ? `<p><b>Put ${cardHtml(cardAt(b))} on the bottom.</b></p>` : ''}
            ${step < steps.length ? `<button class="ghost" ${reg('step', () => (step++, draw()))}>Next step</button>` : `<button class="ghost" ${reg('another', () => {
              do ex = acaanQuestion(() => Math.random()); while (ex.t !== 'acaan');
              step = 0;
              draw();
            })}>Another example</button>`}
          </div>
          <button ${reg('go', done)}>Done</button>`);
      };
      draw();
    }

    // ---------- question runner ----------
    function startRun(run: Run) {
      clicks.clear();
      ctx.setTimerPaused(false);
      enter();
      if (run.flash) return startFlash(run);
      if (run.id === 'swap') return startSwap(run);

      const questions = [...run.questions]; // missed ones get re-inserted below
      const tries = new Map<Question, number>();
      const results: Result[] = [];
      let i = 0;
      const t0 = activeNow();
      let shownAt = 0;
      let hiddenDuring = false;
      let phase: 'ask' | 'next' = 'ask';
      let hints = 0;
      let wrong = 0; // wrong quad entries
      let found: number[] = []; // quad: accepted (immediate) or entered (end) positions
      let rank: string | null = null;
      let suit: string | null = null;
      let digits = '';
      let quitting = false;

      const onVis = () => (document.visibilityState === 'hidden' || document.body.classList.contains('held')) && (hiddenDuring = true);
      document.addEventListener('visibilitychange', onVis);
      window.addEventListener('mono-hold', onVis);
      const clock = window.setInterval(() => {
        const c = el.querySelector('#md-clock');
        if (c) c.textContent = mmss((activeNow() - t0) / 1000);
      }, 250);
      teardown = () => {
        clearInterval(clock);
        document.removeEventListener('visibilitychange', onVis);
        window.removeEventListener('mono-hold', onVis);
      };

      const cur = () => questions[i];
      const mistakes = () => results.filter((r) => !r.ok && !r.retry).length;
      activeRun = { hasResults: () => results.length > 0, quit: () => quit() };
      /** Put a missed question back a few places later, so it has to be answered again (up to 3 tries). */
      const reask = (q: Question) => {
        if (prefs.feedback !== 'immediate' || !prefs.force || (tries.get(q) ?? 0) >= 3) return false;
        questions.splice(Math.min(questions.length, i + 4 + Math.floor(Math.random() * 4)), 0, q);
        return true;
      };
      const padKind = (q: Question) => (q.t === 'p2c' || q.t === 'acaan' || q.t === 'next' || q.t === 'prev' ? 'card' : 'num');

      function draw(feedback = '', cls = '') {
        const q = cur();
        const hintsShown = hintLines(q).slice(0, hints);
        clicks.clear();
        screen(`
          <div class="mdhead"><span>${i + 1}/${questions.length}</span><span>✗ ${mistakes()}</span>
            <span id="md-clock">${mmss((activeNow() - t0) / 1000)}</span>
            <button class="small ghost" ${reg('quit', quit)}>Quit</button></div>
          <div class="mdprompt">${promptHtml(q)}</div>
          ${q.t === 'quad' ? `<div class="chips">${found.map((n) => `<span class="chip">${n}</span>`).join('')}${'<span class="chip empty">·</span>'.repeat(Math.max(0, 4 - found.length))}</div>` : ''}
          ${hintsShown.map((h) => `<p class="hint">${esc(h)}</p>`).join('')}
          <div class="fb ${cls}" id="md-fb">${feedback}</div>
          ${phase === 'next' ? `<button ${reg('next', next)}>Next</button>` : `<div class="entry" id="md-entry">${entryText()}</div>${padHtml(q)}`}
          <div class="row2">
            ${phase === 'ask' && hintLines(q).length > hints ? `<button class="ghost small" ${reg('hint', () => (hints++, draw()))}>Hint</button>` : ''}
            ${phase === 'ask' && q.t === 'quad' ? `<button class="ghost small" ${reg('show', giveUp)}>Show answer</button>` : ''}
          </div>`, true);
        keyHandler = onKey;
      }

      const entryText = () => {
        const q = cur();
        if (padKind(q) === 'card') return `${rank ?? '–'} ${suit ? SUIT_SYMBOL[suit] : '–'}`;
        return digits || '–';
      };
      const setEntry = () => {
        const e = el.querySelector('#md-entry');
        if (e) e.textContent = entryText();
        el.querySelectorAll('[data-md^="r:"],[data-md^="s:"]').forEach((b) => {
          const id = b.getAttribute('data-md')!;
          b.classList.toggle('sel', id === 'r:' + rank || id === 's:' + suit);
        });
      };

      function padHtml(q: Question): string {
        if (padKind(q) === 'card') {
          const rk = RANKS.map((r) => `<button class="key" type="button" ${reg('r:' + r, () => pickRank(r))}>${r}</button>`).join('');
          const st = SUITS.map((s) => `<button class="key suit ${s === 'D' || s === 'H' ? 'red' : ''}" type="button" ${reg('s:' + s, () => pickSuit(s))}>${SUIT_SYMBOL[s]}</button>`).join('');
          return `<div class="pad ranks">${rk}<button class="key" type="button" ${reg('clr', clearEntry)}>⌫</button></div><div class="pad suits">${st}</div>`;
        }
        const d = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button class="key" type="button" ${reg('d:' + n, () => pickDigit(String(n)))}>${n}</button>`).join('');
        return `<div class="pad nums">${d}<button class="key" type="button" ${reg('clr', clearEntry)}>⌫</button>
          <button class="key" type="button" ${reg('d:0', () => pickDigit('0'))}>0</button>
          <button class="key ok" type="button" ${reg('enter', commitDigits)}>✓</button></div>`;
      }

      function clearEntry() {
        rank = suit = null;
        digits = '';
        setEntry();
      }
      function pickRank(r: string) {
        rank = r;
        setEntry();
        if (suit) submit(rank + suit);
      }
      function pickSuit(s: string) {
        suit = s;
        setEntry();
        if (rank) submit(rank + suit);
      }
      function pickDigit(d: string) {
        if (!digits && d === '0') return;
        if (digits.length >= 2) return;
        digits += d; // always confirmed with Enter / ✓, for one or two digits
        setEntry();
      }
      function commitDigits() {
        if (!digits) return;
        const n = Number(digits);
        digits = '';
        submit(n);
      }

      function onKey(e: KeyboardEvent) {
        if (phase === 'next') {
          if (e.key === 'Enter' || e.key === ' ') (e.preventDefault(), next());
          return;
        }
        if (e.key === 'Backspace') return clearEntry();
        const k = e.key.toLowerCase();
        if (padKind(cur()) === 'num') {
          if (/^[0-9]$/.test(k)) pickDigit(k);
          else if (e.key === 'Enter') commitDigits();
          return;
        }
        if (k === 'a' || /^[2-9]$/.test(k) || k === 'j' || k === 'q' || k === 'k') pickRank(k.toUpperCase());
        else if (k === '0' || k === 't') pickRank('10');
        else if (k === 'c' || k === 'd' || k === 'h' || k === 's') pickSuit(k.toUpperCase());
      }

      const elapsed = () => (hiddenDuring ? null : Math.round(activeNow() - shownAt));

      function record(ok: boolean, given: string, ms: number | null) {
        const q = cur();
        const n = tries.get(q) ?? 0;
        tries.set(q, n + 1);
        results.push({ q, ok, ms, given, hints, retry: n > 0 });
        const base = { ok, ms, hints };
        let payload: Record<string, unknown>;
        switch (q.t) {
          case 'p2c': payload = { q: 'p2c', pos: q.pos, ...base, given: posOf(given) || null }; break;
          case 'c2p': payload = { q: 'c2p', pos: q.pos, ...base, given: Number(given) || null }; break;
          case 'next': case 'prev': payload = { q: q.t, pos: q.pos, ...base }; break;
          case 'quad': payload = { q: 'quad', rank: q.rank, ...base, wrong }; break;
          case 'acaan': payload = { q: 'acaan', pos: q.pos, n: q.n, ...base }; break;
          case 'acaann': payload = { q: 'acaann', pos: q.pos, bottom: q.bottom, ...base }; break;
          case 'half': payload = { q: 'half', pos: q.pos, ...base }; break;
        }
        void ctx.emit('answer', payload);
      }

      function submit(ans: string | number) {
        rank = suit = null;
        digits = '';
        const q = cur();
        if (q.t === 'quad') return submitQuad(ans as number);
        const ok = ans === expected(q);
        record(ok, String(ans), elapsed());
        if (ok) return next();
        if (prefs.feedback === 'end') return next();
        const again = reask(q);
        phase = 'next';
        draw(
          `✗ ${esc(promptText(q))} = <b>${esc(answerText(q))}</b>` +
            (typeof ans === 'string' ? ` (you said ${esc(fmtCard(ans))})` : ` (you said ${ans})`) +
            (again ? '<div class="muted">You\'ll get this one again shortly.</div>' : ''),
          'bad',
        );
      }

      function submitQuad(n: number) {
        const q = cur() as Extract<Question, { t: 'quad' }>;
        const exp = positionsOfRank(q.rank);
        if (n < 1 || n > N || found.includes(n)) return draw(n < 1 || n > N ? '' : 'Already entered', 'bad');
        if (prefs.feedback === 'immediate') {
          if (!exp.includes(n)) {
            wrong++;
            return draw(`✗ ${n} is ${esc(fmtCard(cardAt(n)))}`, 'bad');
          }
          found.push(n);
          if (found.length < 4) return draw(`✓ ${esc(fmtCard(cardAt(n)))}`, 'good');
          const ok = wrong === 0;
          record(ok, found.join(', '), elapsed());
          if (!ok) reask(q);
          phase = 'next';
          return draw(ok ? '✓ All four!' : `Found all four (${wrong} wrong ${wrong === 1 ? 'try' : 'tries'})`, ok ? 'good' : 'bad');
        }
        found.push(n);
        if (found.length < 4) return draw();
        const ok = exp.every((p) => found.includes(p));
        wrong = found.filter((p) => !exp.includes(p)).length;
        record(ok, found.join(', '), elapsed());
        next();
      }

      function giveUp() {
        const q = cur();
        wrong++;
        record(false, found.join(', '), elapsed());
        reask(q);
        phase = 'next';
        draw(`${esc(promptText(q))}: <b>${esc(answerText(q))}</b>`, 'bad');
      }

      function next() {
        i++;
        phase = 'ask';
        hints = 0;
        wrong = 0;
        found = [];
        rank = suit = null;
        digits = '';
        if (i >= questions.length) return finish();
        shownAt = activeNow();
        hiddenDuring = document.visibilityState === 'hidden';
        draw();
      }

      /** Quit / Back / Finish: show the summary of what's been answered so far (or just leave if nothing was). */
      function quit() {
        if (quitting) return;
        if (!results.length) return toMenu();
        quitting = true;
        void finish(true);
      }

      async function finish(partial = false) {
        const total = Math.round(activeNow() - t0);
        const first = results.filter((r) => !r.retry);
        const correct = first.filter((r) => r.ok).length;
        void ctx.emit('run', { kind: run.id, n: first.length, correct, ms: total, partial });
        let newBest = false;
        let best: number | undefined;
        if (run.best && !partial) {
          best = await ctx.storage.get<number>(`best:${run.id}`);
          if (correct === first.length && (best === undefined || total < best)) {
            newBest = true;
            best = total;
            await ctx.storage.set(`best:${run.id}`, total);
          }
          const hist = (await ctx.storage.get<RunRecord[]>('history')) ?? [];
          hist.push({ ts: Date.now(), kind: run.id, ms: total, n: first.length, correct });
          await ctx.storage.set('history', hist.slice(-500));
        }
        showSummary(run, results, total, newBest, best, partial);
      }

      shownAt = activeNow();
      draw();
    }

    // ---------- flashcards (self-graded) ----------
    function startFlash(run: Run) {
      const items = run.questions.length ? shuffle(run.questions) : shuffle(buildQuestions('mixed')).slice(0, 10);
      const results: Result[] = [];
      let i = 0;
      const t0 = activeNow();
      let shownAt = activeNow();
      let revealMs = 0;
      let revealed = false;
      function quitFlash() {
        if (!results.length) return toMenu();
        const total = Math.round(activeNow() - t0);
        void ctx.emit('run', { kind: 'flash', n: results.length, correct: results.filter((r) => r.ok).length, ms: total, partial: true });
        showSummary(run, results, total, false, undefined, true);
      }
      activeRun = { hasResults: () => results.length > 0, quit: quitFlash };

      function draw() {
        const q = items[i];
        clicks.clear();
        screen(`
          <div class="mdhead"><span>${i + 1}/${items.length}</span><span>✗ ${results.filter((r) => !r.ok).length}</span><span></span>
            <button class="small ghost" ${reg('quit', quitFlash)}>Quit</button></div>
          <div class="mdprompt">${promptHtml(q)}</div>
          ${revealed
            ? `<div class="mdbig answer">${q.t === 'p2c' ? cardHtml(expected(q) as string) : esc(answerText(q))}</div>
               <div class="row2"><button class="ghost" ${reg('miss', () => grade(false))}>Missed</button><button ${reg('got', () => grade(true))}>Got it</button></div>`
            : `<button ${reg('reveal', () => ((revealMs = Math.round(activeNow() - shownAt)), (revealed = true), draw()))}>Reveal</button>`}`);
        keyHandler = (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          if (!revealed) (revealMs = Math.round(activeNow() - shownAt), (revealed = true), draw());
        };
      }
      function grade(ok: boolean) {
        const q = items[i];
        results.push({ q, ok, ms: revealMs, given: '', hints: 0 });
        if (q.t === 'p2c' || q.t === 'c2p') void ctx.emit('answer', { q: q.t, pos: q.pos, ok, ms: revealMs, hints: 0, given: null, src: 'flash' });
        i++;
        revealed = false;
        if (i >= items.length) {
          const total = Math.round(activeNow() - t0);
          void ctx.emit('run', { kind: 'flash', n: results.length, correct: results.filter((r) => r.ok).length, ms: total });
          return showSummary(run, results, total, false, undefined);
        }
        shownAt = activeNow();
        draw();
      }
      draw();
    }

    // ---------- odd card out ----------
    function startSwap(run: Run) {
      const qs = run.questions.filter((q): q is Extract<Question, { t: 'half' }> => q.t === 'half');
      const results: Result[] = [];
      let i = 0;
      let mistakes = 0;
      let tapped = new Set<number>(); // wrong taps on the current question
      const t0 = activeNow();
      let shownAt = activeNow();
      let hiddenDuring = false;
      let cards: number[] = [];
      let cardsFor = -1;
      const onVis = () => (document.visibilityState === 'hidden' || !document.hasFocus() || document.body.classList.contains('held')) && (hiddenDuring = true);
      document.addEventListener('visibilitychange', onVis);
      window.addEventListener('mono-hold', onVis);
      window.addEventListener('blur', onVis);
      const clock = window.setInterval(() => {
        const c = el.querySelector('#md-clock');
        if (c) c.textContent = mmss((activeNow() - t0) / 1000);
      }, 250);
      teardown = () => {
        clearInterval(clock);
        document.removeEventListener('visibilitychange', onVis);
        window.removeEventListener('mono-hold', onVis);
        window.removeEventListener('blur', onVis);
      };
      activeRun = { hasResults: () => results.length > 0, quit: quitSwap };

      function quitSwap() {
        if (!results.length) return toMenu();
        end(true);
      }
      function end(partial: boolean) {
        const total = Math.round(activeNow() - t0);
        void ctx.emit('run', { kind: 'swap', n: results.length, correct: results.filter((r) => r.ok).length, ms: total, partial });
        showSummary(run, results, total, false, undefined, partial);
      }

      function draw(feedback = '') {
        const q = qs[i];
        if (cardsFor !== i) {
          cards = halfContents(q); // stable order while you hunt
          cardsFor = i;
        }
        clicks.clear();
        screen(
          `<div class="mdhead"><span>${i + 1}/${qs.length}</span><span>✗ ${mistakes}</span>
            <span id="md-clock">${mmss((activeNow() - t0) / 1000)}</span>
            <button class="small ghost" ${reg('quit', quitSwap)}>Quit</button></div>
          <div class="mdprompt"><div class="mdq">Which card doesn't belong in the</div>
            <div class="mdbig">${q.side === 'top' ? 'TOP' : 'BOTTOM'} half?</div>
            <div class="mdq">positions ${q.side === 'top' ? '1–26' : '27–52'}</div></div>
          <div class="fb bad">${feedback}</div>
          <div class="chips-grid">${cards
            .map((p) => {
              const c = cardAt(p);
              return `<button type="button" class="cardchip${isRed(c) ? ' red' : ''}${tapped.has(p) ? ' bad' : ''}" ${reg('c:' + p, () => pick(p))}>${esc(fmtCard(c))}</button>`;
            })
            .join('')}</div>`,
          true,
        );
      }

      function pick(p: number) {
        const q = qs[i];
        if (tapped.has(p)) return;
        const hit = p === q.pos;
        if (!hit && prefs.feedback === 'immediate') {
          tapped.add(p);
          if (tapped.size === 1) mistakes++;
          return draw(`✗ ${esc(fmtCard(cardAt(p)))} belongs in this half`);
        }
        const ms = hiddenDuring ? null : Math.round(activeNow() - shownAt);
        const ok = hit && tapped.size === 0;
        results.push({ q, ok, ms, given: hit ? '' : fmtCard(cardAt(p)), hints: 0 });
        if (!ok && prefs.feedback === 'end') mistakes++;
        void ctx.emit('answer', { q: 'half', pos: q.pos, ok, ms, hints: 0, wrong: tapped.size + (hit ? 0 : 1) });
        i++;
        tapped = new Set();
        if (i >= qs.length) return end(false);
        shownAt = activeNow();
        hiddenDuring = document.visibilityState === 'hidden' || !document.hasFocus();
        draw();
      }
      draw();
    }

    // ---------- summary ----------
    function showSummary(run: Run, results: Result[], total: number, newBest: boolean, best: number | undefined, partial = false) {
      activeRun = null;
      clicks.clear();
      ctx.setTimerPaused(true);
      const first = results.filter((r) => !r.retry);
      const bad = first.filter((r) => !r.ok);
      const retries = results.length - first.length;
      const timed = first.filter((r) => r.ms != null).map((r) => r.ms!);
      const avg = timed.length ? timed.reduce((a, b) => a + b, 0) / timed.length : 0;
      const slow = [...first].filter((r) => r.ms != null).sort((a, b) => b.ms! - a.ms!).slice(0, 3);
      screen(`
        <h2>${esc(run.title)}: ${partial ? 'stopped early' : 'done'}</h2>
        <div class="big">${first.length - bad.length}/${first.length}</div>
        <p class="muted">${mmss(total / 1000)} total${avg ? ` · ${(avg / 1000).toFixed(1)}s average per answer` : ''}${retries ? ` · ${retries} re-ask${retries === 1 ? '' : 's'}` : ''}</p>
        ${newBest ? `<p class="good center">🏆 New best: ${mmss(total / 1000)}</p>` : best ? `<p class="muted">Best: ${mmss(best / 1000)}${bad.length ? ' (clean runs only)' : ''}</p>` : ''}
        ${slow.length && !run.flash ? `<p class="muted left">Slowest: ${slow.map((r) => `${esc(promptText(r.q))} (${(r.ms! / 1000).toFixed(1)}s)`).join(' · ')}</p>` : ''}
        ${bad.length
          ? `<h2>Mistakes (${bad.length})</h2><div class="mistakes">${bad
              .map((r) => `<div>${esc(promptText(r.q))} → <b>${esc(answerText(r.q))}</b>${r.given && !run.flash ? ` <span class="muted">(you: ${esc(isCardAnswer(r.q) ? fmtCard(r.given) : r.given)})</span>` : ''}</div>`)
              .join('')}</div>
             <button ${reg('redo', () => startRun({ id: 'redo', title: 'Redo mistakes', questions: bad.map((r) => r.q) }))}>Redo mistakes</button>`
          : '<p class="good center">No mistakes 🎉</p>'}
        <button class="ghost" ${reg('menu', toMenu)}>Back to menu</button>`);
    }

    // ---------- progress graph ----------
    async function showProgress() {
      clicks.clear();
      ctx.setTimerPaused(true);
      const hist = (await ctx.storage.get<RunRecord[]>('history')) ?? [];
      const kinds = LESSONS.filter((l) => l.best && hist.some((h) => h.kind === l.kind));
      const chart = (l: (typeof LESSONS)[number]) => {
        const rs = hist.filter((h) => h.kind === l.kind).slice(-40);
        const W = 320, H = 130, L = 34, B = 18, T = 8, R = 8;
        const max = Math.max(...rs.map((r) => r.ms)), min = Math.min(...rs.map((r) => r.ms));
        const lo = Math.max(0, min * 0.9), hi = max * 1.05 || 1;
        const x = (i: number) => (rs.length === 1 ? (L + W - R) / 2 : L + (i * (W - L - R)) / (rs.length - 1));
        const y = (ms: number) => T + (1 - (ms - lo) / (hi - lo || 1)) * (H - T - B);
        const line = rs.map((r, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(r.ms).toFixed(1)}`).join('');
        const dots = rs.map((r, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(r.ms).toFixed(1)}" r="3.5" fill="${r.correct === r.n ? '#4caf7a' : '#e0645c'}"><title>${new Date(r.ts).toLocaleDateString()}: ${mmss(r.ms / 1000)}, ${r.correct}/${r.n}</title></circle>`).join('');
        const d = (t: number) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        const bestMs = Math.min(...rs.filter((r) => r.correct === r.n).map((r) => r.ms));
        return `<div class="card"><b>${esc(l.label)}</b>
          <div class="muted left">${rs.length} run${rs.length === 1 ? '' : 's'} · last ${mmss(rs[rs.length - 1].ms / 1000)} (${rs[rs.length - 1].correct}/${rs[rs.length - 1].n})${isFinite(bestMs) ? ` · best clean ${mmss(bestMs / 1000)}` : ''}</div>
          <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Run time over time" style="color:var(--muted,#8a93a6)">
            <g stroke="currentColor" stroke-opacity=".25"><path d="M${L} ${T}H${W - R}M${L} ${H - B}H${W - R}"/></g>
            <g fill="currentColor" font-size="10"><text x="${L - 4}" y="${T + 4}" text-anchor="end">${mmss(hi / 1000)}</text><text x="${L - 4}" y="${H - B}" text-anchor="end">${mmss(lo / 1000)}</text>
              <text x="${L}" y="${H - 4}">${d(rs[0].ts)}</text><text x="${W - R}" y="${H - 4}" text-anchor="end">${d(rs[rs.length - 1].ts)}</text></g>
            <path d="${line}" fill="none" stroke="#7aa2f7" stroke-width="2" stroke-linejoin="round"/>${dots}
          </svg></div>`;
      };
      screen(`<h2>Progress</h2>
        ${kinds.length ? `<p class="muted left">Time per full run. <span class="good">●</span> clean · <span style="color:#e0645c">●</span> with mistakes. Lower is better.</p>${kinds.map(chart).join('')}` : '<p class="muted">Finish a full run (all 52 or 104) and it will show up here.</p>'}
        <button class="ghost" ${reg('menu', toMenu)}>Back to menu</button>`);
    }

    // ---------- per-card stats ----------
    interface CardStat { kind: string; key: number; box: number; attempts: number; errors: number; totalMs: number; timed: number }
    async function showCardStats(kind: 'p2c' | 'c2p' | 'next' | 'prev' = 'p2c') {
      clicks.clear();
      ctx.setTimerPaused(true);
      let rows: CardStat[] = [];
      try {
        rows = (await ctx.api<{ stats: CardStat[] }>('stats')).stats;
      } catch {
        return screen(`<h2>Card stats</h2><p class="muted">Needs a connection to the server.</p><button class="ghost" ${reg('menu', toMenu)}>Back to menu</button>`);
      }
      const by = new Map(rows.map((r) => [`${r.kind}:${r.key}`, r]));
      const avg = (r?: CardStat) => (r && r.timed ? r.totalMs / r.timed / 1000 : null);
      // Colour: grey unseen, red shaky (misses), amber slow, green solid.
      const tone = (r?: CardStat) => {
        if (!r || !r.attempts) return 'unseen';
        const a = avg(r);
        if (r.errors / r.attempts >= 0.25 || r.box === 0) return 'bad';
        if ((a ?? 0) > 8 || r.box < 3) return 'slow';
        return 'good';
      };
      const names: Record<string, string> = { p2c: 'Position → card', c2p: 'Card → position', next: 'After', prev: 'Before' };
      const cell = (pos: number) => {
        const r = by.get(`${kind}:${pos}`);
        const a = avg(r);
        return `<button class="statcell ${tone(r)}" type="button" ${reg('c:' + pos, () => showDetail(pos))}><span>${pos}</span><i class="${isRed(cardAt(pos)) ? 'red' : ''}">${esc(fmtCard(cardAt(pos)))}</i><small>${a ? a.toFixed(1) + 's' : '·'}</small></button>`;
      };
      const ranks = RANKS.map((rk) => {
        const rs = positionsOfRank(rk).flatMap((p) => ['p2c', 'c2p'].map((k) => by.get(`${k}:${p}`))).filter((r): r is CardStat => !!r);
        const att = rs.reduce((n, r) => n + r.attempts, 0), err = rs.reduce((n, r) => n + r.errors, 0);
        const tm = rs.reduce((n, r) => n + r.totalMs, 0), td = rs.reduce((n, r) => n + r.timed, 0);
        return `<tr><td>${rk}</td><td>${att ? `${Math.round((100 * (att - err)) / att)}%` : '·'}</td><td>${td ? (tm / td / 1000).toFixed(1) + 's' : '·'}</td><td class="muted">${att}</td></tr>`;
      }).join('');
      const draw = () => screen(`<h2>Card stats</h2>
        <div class="seg">${(['p2c', 'c2p', 'next', 'prev'] as const).map((k) => `<button class="small ${k === kind ? '' : 'ghost'}" type="button" ${reg('k:' + k, () => void showCardStats(k))}>${names[k]}</button>`).join('')}</div>
        <p class="muted left">Number = stack position, then the card, then average answer time. <span class="good">■</span> solid · <span class="slowc">■</span> slow or learning · <span class="badc">■</span> shaky · grey unseen.</p>
        <div class="statgrid">${Array.from({ length: N }, (_, i) => cell(i + 1)).join('')}</div>
        <div id="md-detail" class="muted left"></div>
        <h2>By rank</h2>
        <table class="ranktable"><tr><th>Rank</th><th>Correct</th><th>Avg time</th><th>Tries</th></tr>${ranks}</table>
        <button class="ghost" ${reg('menu', toMenu)}>Back to menu</button>`);
      const showDetail = (pos: number) => {
        const r = by.get(`${kind}:${pos}`);
        const d = el.querySelector('#md-detail');
        if (d) d.textContent = `${pos} = ${fmtCard(cardAt(pos))}: ${r ? `${r.attempts} tries, ${r.errors} missed, ${avg(r) ? avg(r)!.toFixed(1) + 's average' : 'no timing yet'}, box ${r.box}/6` : 'not practised yet'}`;
      };
      draw();
    }

    // ---------- boot ----------
    void (async () => {
      prefs = { ...DEFAULT_PREFS, ...((await ctx.storage.get<Prefs>('prefs')) ?? {}) };
      await showMenu();
    })();

    return {
      onFinish() {
        // Finishing mid-lesson shows the summary first; tapping Finish again leaves.
        if (activeRun?.hasResults()) {
          activeRun.quit();
          return false;
        }
      },
      cleanup() {
        teardown?.();
        document.removeEventListener('keydown', onKeyDown);
        for (const ev of ['blur', 'focus', 'mono-hold']) window.removeEventListener(ev, syncFocus);
        document.removeEventListener('visibilitychange', syncFocus);
      },
    };
  },
};
