import type { FrAlt, FrClause, FrLessonData, FrPara } from '../../shared/french.ts';
import { esc } from '../util.ts';
import type { ClientModule, ModuleCtx } from './types.ts';

interface Selection {
  p: number; // index into the shown paragraph list (data.paras / data.before)
  before: boolean;
  s: number;
  c: number;
  key: string; // glossary key of the tapped word
  surface: string;
  level: 1 | 2 | 3;
}

interface BookStatus {
  id: number; title: string; author: string; paras: number; words: number; start: number; end: number; prepared: number; furthest: number;
}
interface Status {
  books: BookStatus[];
  job: { step: string; detail: string; error?: string; downloadedBytes?: number };
  warm: { running: boolean; done: number; total: number; failed: number; lastError: string };
  llm: boolean;
}

const LEVEL_LABEL = ['', 'word', 'clause', 'sentence'];

export const french: ClientModule = {
  id: 'french',
  name: 'French reading',
  offline: true,
  learns: true,
  mount(el, ctx: ModuleCtx) {
    const data = (ctx.lesson?.data ?? null) as FrLessonData | null;
    let sel: Selection | null = null;
    let shown = 0; // paragraphs of data.paras revealed so far
    const logged = new Set<string>(); // lookups already recorded this session
    const fetching = new Set<number>(); // paragraphs whose translation we're fetching
    let poll: number | undefined;
    // Ask-the-tutor panel (online only), opened from a highlighted passage or from the word sheet.
    let ask: { para: number; sentence: string; selection: string; q: string; asked: string; answer: string | null; busy: boolean; error: string } | null = null;
    type SelCtx = { text: string; para: number; sentence: string };
    let pendingSel: SelCtx | null = null;
    let grabbedSel: SelCtx | null = null;
    const QUICK = ['Why is it in this form?', 'Explain the grammar here', 'What does this mean here?'];

    el.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const act = t.closest('[data-fr]')?.getAttribute('data-fr');
      if (act) return void actions[act]?.();
      const w = t.closest('.w') as HTMLElement | null;
      if (w) return onWord(w);
      if (t.closest('.sheet')) return;
      if (sel) closeSheet(); // tapped plain text / empty space
    });

    const actions: Record<string, () => void> = {
      more: () => setLevel(sel ? Math.min(3, sel.level + 1) : 1),
      less: () => setLevel(sel ? Math.max(1, sel.level - 1) : 1),
      close: () => closeSheet(),
      next: () => reveal(),
      library: () => void showLibrary(),
      reader: () => showReader(),
      reload: () => location.reload(),
      ask: () => openAskFromSel(),
      askbar: () => {
        const g = grabbedSel ?? pendingSel;
        if (g) openAsk(g.para, g.sentence, g.text);
        window.getSelection()?.removeAllRanges();
      },
      quick0: () => quick(0),
      quick1: () => quick(1),
      quick2: () => quick(2),
      pick: () => (el.querySelector('#fr-file') as HTMLInputElement | null)?.click(),
    };

    // ------------------------------------------------------------ rendering
    function paraHtml(p: FrPara, pi: number, before: boolean): string {
      const sents = p.s
        .map((s, si) => {
          const cls = s.cl
            .map((c, ci) => {
              const toks = c.tk
                .map((t) => (t.k ? `<span class="w" data-k="${esc(t.k)}">${esc(t.t)}</span>` : esc(t.t)))
                .join('');
              return `<span class="cl" data-c="${ci}">${toks}</span>`;
            })
            .join('');
          return `<span class="st" data-s="${si}">${cls}</span>`;
        })
        .join(' ');
      return `<p class="fr-p${p.h ? ' fr-h' : ''}${before ? ' dim' : ''}" data-p="${pi}" data-i="${p.i}" data-b="${before ? 1 : 0}">${sents}</p>`;
    }

    function showReader() {
      ctx.setTimerPaused(false);
      stopPoll();
      if (!data || data.empty) return void showLibrary();
      const done = shown >= data.paras.length;
      const parts: string[] = [];
      data.before.forEach((p, i) => parts.push(paraHtml(p, i, true)));
      if (data.before.length) parts.push('<div class="fr-sep">— where you left off —</div>');
      data.paras.slice(0, shown).forEach((p, i) => {
        if (i === data.target) parts.push('<div class="fr-sep">— today\'s goal reached; keep going if you have time —</div>');
        parts.push(paraHtml(p, i, false));
      });
      el.innerHTML = `
        <div class="fr-top"><span class="muted left">${esc(data.book?.title ?? '')} · ${Math.min(shown, data.target)}/${data.target}${shown > data.target ? ` (+${shown - data.target})` : ''}</span>
          <button class="small ghost" data-fr="library">Library</button></div>
        <div id="fr-text">${parts.join('')}</div>
        <button data-fr="next">${done ? 'Finished the lesson text ✓' : 'Done with this paragraph ▸'}</button>
        <div id="fr-pad"></div>
        <div class="sheet" id="fr-sheet" hidden></div>
        <div class="askbar" id="fr-askbar" hidden></div>`;
      if (done) (el.querySelector('[data-fr="next"]') as HTMLButtonElement).disabled = shown >= data.paras.length && finished;
      applySelection(false);
    }

    let finished = false;

    function reveal() {
      if (!data) return;
      // Moving on from a paragraph marks everything before the newly shown one as read.
      const lastShown = data.paras[Math.min(shown, data.paras.length) - 1];
      if (shown < data.paras.length) {
        shown++;
        if (lastShown) void progress(lastShown.i);
        closeSheet(false);
        showReader();
        const paras = el.querySelectorAll('.fr-p:not(.dim)');
        paras[paras.length - 1]?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      } else if (lastShown) {
        finished = true;
        void progress(lastShown.i);
        (el.querySelector('[data-fr="next"]') as HTMLButtonElement | null)?.setAttribute('disabled', '');
      }
    }

    const progress = (para: number) => {
      void ctx.storage.get<number>(`furthest:${data!.book!.id}`).then((cur) => {
        if (para > (cur ?? -1)) void ctx.storage.set(`furthest:${data!.book!.id}`, para);
      });
      return ctx.emit('progress', { book: data!.book!.id, para }, { state: true });
    };

    // ------------------------------------------------------------ lookups
    function paraOf(s: Selection): FrPara {
      return s.before ? data!.before[s.p] : data!.paras[s.p];
    }

    function onWord(w: HTMLElement) {
      if (!data) return;
      const pEl = w.closest('.fr-p') as HTMLElement;
      const p = Number(pEl.dataset.p);
      const before = pEl.dataset.b === '1';
      const s = Number((w.closest('.st') as HTMLElement).dataset.s);
      const c = Number((w.closest('.cl') as HTMLElement).dataset.c);
      const key = w.dataset.k!;
      // Tapping the highlighted word again widens the selection; after the sentence it closes.
      if (sel && sel.p === p && sel.before === before && sel.s === s && sel.c === c && sel.key === key && sel.surface === w.textContent) {
        if (sel.level === 3) return closeSheet();
        return setLevel((sel.level + 1) as 2 | 3);
      }
      sel = { p, before, s, c, key, surface: w.textContent ?? key, level: 1 };
      record();
      applySelection(true);
      void ensureTranslation();
    }

    function setLevel(level: number) {
      if (!sel) return;
      sel.level = level as 1 | 2 | 3;
      record();
      applySelection(false);
      void ensureTranslation();
    }

    function closeSheet(redraw = true) {
      sel = null;
      ask = null;
      if (redraw) applySelection(false);
    }

    function record() {
      if (!sel || !data?.book) return;
      const para = paraOf(sel);
      const id = `${para.i}:${sel.s}:${sel.c}:${sel.key}:${sel.level}`;
      if (logged.has(id)) return;
      logged.add(id);
      const alts = data.gloss[sel.key];
      void ctx.emit('lookup', { book: data.book.id, para: para.i, form: sel.key, lemma: alts?.[0]?.lemma ?? null, level: sel.level });
    }

    /** A translation that wasn't ready when the lesson was built: fetch it if we're online. */
    async function ensureTranslation() {
      if (!sel || sel.level < 2 || !data?.book || !ctx.online()) return;
      const para = paraOf(sel);
      const missing = para.s.some((s) => s.en === null);
      if (!missing || fetching.has(para.i)) return;
      fetching.add(para.i);
      try {
        const r = await ctx.api<{ sents: { en: string; clauses: string[] | null }[] }>('translate', { book: data.book.id, para: para.i });
        para.s.forEach((s, si) => {
          const t = r.sents[si];
          if (!t) return;
          s.en = t.en;
          s.cl.forEach((c, ci) => (c.en = t.clauses?.[ci] ?? c.en));
        });
        applySelection(false);
      } catch {
        /* stays "not available" */
      } finally {
        fetching.delete(para.i);
      }
    }

    const altHtml = (a: FrAlt) =>
      `<div class="alt"><b>${esc(a.lemma)}</b> <i>${esc(a.pos)}</i> — ${esc(a.en)}${a.form ? ` <span class="muted">· ${esc(a.form)}</span>` : ''}</div>`;
    const en = (t: string | null) => (t ? esc(t) : '<span class="muted">Translation not available yet.</span>');
    const clauseText = (c: FrClause) => c.tk.map((t) => t.t).join('').trim();

    function applySelection(scroll: boolean) {
      el.querySelectorAll('.sel1,.sel2,.sel3').forEach((n) => n.classList.remove('sel1', 'sel2', 'sel3'));
      const sheet = el.querySelector('#fr-sheet') as HTMLElement | null;
      const pad = el.querySelector('#fr-pad') as HTMLElement | null;
      if (!sheet || !pad) return;
      if (ask) return renderAsk(sheet, pad);
      if (!sel || !data) {
        sheet.hidden = true;
        pad.style.height = '0';
        return;
      }
      const pEl = el.querySelector(`.fr-p[data-p="${sel.p}"][data-b="${sel.before ? 1 : 0}"]`);
      const sEl = pEl?.querySelector(`.st[data-s="${sel.s}"]`);
      const cEl = sEl?.querySelector(`.cl[data-c="${sel.c}"]`);
      const wEl = Array.from(cEl?.querySelectorAll('.w') ?? []).find((n) => (n as HTMLElement).dataset.k === sel!.key && n.textContent === sel!.surface);
      if (sel.level === 3) sEl?.classList.add('sel3');
      if (sel.level >= 2) cEl?.classList.add('sel2');
      wEl?.classList.add('sel1');

      const para = paraOf(sel);
      const sent = para.s[sel.s];
      const clause = sent.cl[sel.c];
      let body: string;
      if (sel.level === 1) {
        const alts = data.gloss[sel.key];
        body = alts?.length ? alts.map(altHtml).join('') : '<div class="muted">No dictionary entry (a name, or an unusual spelling).</div>';
      } else if (sel.level === 2) {
        body = `<div class="fr-q">${esc(clauseText(clause))}</div><div>${en(clause.en)}</div>`;
      } else {
        body = `<div class="fr-q">${esc(sent.cl.map(clauseText).join(' '))}</div><div>${en(sent.en)}</div>`;
      }
      sheet.hidden = false;
      sheet.innerHTML = `
        <div class="sheet-head"><b>${esc(sel.surface)}</b><span class="muted">${LEVEL_LABEL[sel.level]}</span></div>
        ${body}
        <div class="sheet-btns">
          <button class="small ghost" data-fr="less" ${sel.level === 1 ? 'disabled' : ''}>◂ Less</button>
          <button class="small" data-fr="more" ${sel.level === 3 ? 'disabled' : ''}>More ▸</button>
          <button class="small ghost" data-fr="ask">Ask</button>
          <button class="small ghost" data-fr="close">✕</button>
        </div>`;
      pad.style.height = Math.round(sheet.getBoundingClientRect().height) + 'px';
      if (scroll && wEl) {
        const r = wEl.getBoundingClientRect();
        if (r.bottom > window.innerHeight - sheet.getBoundingClientRect().height - 20) {
          window.scrollBy({ top: r.bottom - (window.innerHeight - sheet.getBoundingClientRect().height - 40), behavior: 'smooth' });
        }
      }
    }

    // ------------------------------------------------------------ ask the tutor
    const sentenceText = (p: FrPara, si: number) => p.s[si].cl.map(clauseText).join(' ');

    function openAsk(para: number, sentence: string, selection: string) {
      ask = {
        para, sentence, selection, q: '', asked: '', answer: null, busy: false,
        error: ctx.online() ? '' : 'Asking needs a connection to the server.',
      };
      sel = null;
      applySelection(false);
    }

    function openAskFromSel() {
      if (!sel || !data) return;
      const para = paraOf(sel);
      const selection = sel.level === 1 ? sel.surface : sel.level === 2 ? clauseText(para.s[sel.s].cl[sel.c]) : sentenceText(para, sel.s);
      openAsk(para.i, sentenceText(para, sel.s), selection);
    }

    function quick(i: number) {
      if (!ask || ask.busy) return;
      ask.q = QUICK[i];
      void sendAsk();
    }

    async function sendAsk() {
      const cur = ask;
      if (!cur || cur.busy || !data?.book) return;
      const question = cur.q.trim();
      if (!question) return;
      cur.busy = true;
      cur.error = '';
      cur.answer = null;
      cur.asked = question;
      cur.q = ''; // the field is cleared; the question stays visible above the answer
      applySelection(false);
      try {
        const r = await ctx.api<{ answer: string }>('ask', { book: data.book.id, para: cur.para, selection: cur.selection, sentence: cur.sentence, question });
        cur.answer = r.answer;
        // Logged for later quizzes (and skipped if "learn from this lesson" is off).
        void ctx.emit('question', { book: data.book.id, para: cur.para, selection: cur.selection, question, answer: r.answer });
      } catch (e) {
        cur.error = (e as Error).message;
      } finally {
        cur.busy = false;
        if (ask === cur) applySelection(false);
      }
    }

    function renderAsk(sheet: HTMLElement, pad: HTMLElement) {
      const a = ask!;
      const short = a.selection.length > 60 ? a.selection.slice(0, 60) + '…' : a.selection;
      const offline = !ctx.online();
      sheet.hidden = false;
      sheet.innerHTML = `
        <div class="sheet-head"><b>Ask about “${esc(short)}”</b><span class="muted">tutor</span></div>
        <div class="fr-q">${esc(a.sentence)}</div>
        ${a.asked ? `<div class="muted left">Q: ${esc(a.asked)}</div>` : ''}
        ${a.answer ? `<div class="answer">${a.answer.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('')}</div>` : ''}
        ${a.error ? `<p class="err">${esc(a.error)}</p>` : ''}
        ${a.busy ? '<p class="muted">Thinking…</p>' : ''}
        <div class="quick">${QUICK.map((t, i) => `<button class="small ghost" data-fr="quick${i}" ${a.busy || offline ? 'disabled' : ''}>${esc(t)}</button>`).join('')}</div>
        <form id="fr-askform" class="row"><input id="fr-q" autocomplete="off" placeholder="Your question…" value="${esc(a.q)}" ${a.busy || offline ? 'disabled' : ''}>
          <button ${a.busy || offline ? 'disabled' : ''}>Ask</button></form>
        <div class="sheet-btns"><button class="small ghost" data-fr="close">✕ Close</button></div>`;
      (sheet.querySelector('#fr-q') as HTMLInputElement).addEventListener('input', (e) => (a.q = (e.target as HTMLInputElement).value));
      sheet.querySelector('#fr-askform')!.addEventListener('submit', (e) => {
        e.preventDefault();
        void sendAsk();
      });
      pad.style.height = Math.round(sheet.getBoundingClientRect().height) + 'px';
    }

    // Highlighting text offers "Ask about …".
    const onSelChange = () => {
      const bar = el.querySelector('#fr-askbar') as HTMLElement | null;
      if (!bar) return;
      const s = window.getSelection();
      const text = s?.toString().replace(/\s+/g, ' ').trim() ?? '';
      const node = s?.anchorNode;
      const anchor = node && (node.nodeType === 1 ? (node as Element) : node.parentElement);
      const pEl = anchor?.closest('.fr-p') as HTMLElement | null | undefined;
      if (!text || text.length < 2 || text.length > 300 || !pEl || !el.contains(pEl)) {
        bar.hidden = true;
        pendingSel = null;
        return;
      }
      pendingSel = { text, para: Number(pEl.dataset.i), sentence: (anchor!.closest('.st')?.textContent ?? pEl.textContent ?? '').replace(/\s+/g, ' ').trim() };
      bar.hidden = false;
      bar.innerHTML = `<button data-fr="askbar">Ask about “${esc(text.length > 40 ? text.slice(0, 40) + '…' : text)}”</button>`;
    };
    document.addEventListener('selectionchange', onSelChange);
    // Tapping the bar must not collapse the selection first.
    el.addEventListener('mousedown', (e) => {
      if ((e.target as HTMLElement).closest('#fr-askbar')) e.preventDefault();
    });
    el.addEventListener('pointerdown', (e) => {
      grabbedSel = (e.target as HTMLElement).closest('#fr-askbar') ? pendingSel : null;
    });

    // ------------------------------------------------------------ library
    function stopPoll() {
      if (poll) clearInterval(poll);
      poll = undefined;
    }

    async function showLibrary() {
      ctx.setTimerPaused(true); // importing/managing books isn't reading practice
      sel = null;
      el.innerHTML = `
        <div class="fr-top"><h2>French library</h2>${data && !data.empty ? '<button class="small ghost" data-fr="reader">Back to reading</button>' : ''}</div>
        ${data?.empty ? `<p class="${data.empty === 'preparing' ? 'muted' : ''}">${{ 'caught-up': 'You are caught up on this lesson\'s text. A fresh lesson appears after your next sync.', 'no-book': 'Import a book (.epub or .mobi) to start reading.', preparing: 'Your book is being prepared. This lesson will refresh when it is ready (reload the app to pick it up).', finished: 'You finished this book! Import another.' }[data.empty]}</p>` : ''}
        <div id="fr-status" class="muted">Loading…</div>
        <input type="file" id="fr-file" accept=".epub,.mobi,application/epub+zip,application/x-mobipocket-ebook" hidden>
        <button data-fr="pick">Import a book (.epub / .mobi)</button>
        <p id="fr-msg" class="muted"></p>
        <button class="ghost" data-fr="reload">Reload the app (picks up new lessons)</button>`;
      el.querySelector('#fr-file')!.addEventListener('change', async (e) => {
        const f = (e.target as HTMLInputElement).files?.[0];
        if (!f) return;
        const msg = el.querySelector('#fr-msg')!;
        msg.textContent = `Uploading ${f.name}…`;
        try {
          const r = await fetch('/api/m/french/import', { method: 'POST', headers: { 'content-type': 'application/epub+zip' }, body: f });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
          msg.textContent = j.existed ? `"${j.title}" was already imported.` : `Imported "${j.title}": ${j.paras} paragraphs, ${j.words} words. Preparing…`;
          void refreshStatus();
        } catch (err) {
          msg.textContent = `Import failed: ${(err as Error).message}`;
        }
      });
      await refreshStatus();
      poll = window.setInterval(() => void refreshStatus(), 3000);
    }

    async function refreshStatus() {
      const box = el.querySelector('#fr-status');
      if (!box) return stopPoll();
      try {
        const r = await fetch('/api/m/french/status');
        const s: Status = await r.json();
        const books = s.books.length
          ? s.books.map((b) => {
              const read = Math.max(0, b.furthest - b.start + 1);
              const total = b.end - b.start;
              return `<div class="card"><b>${esc(b.title)}</b><div class="muted left">${esc(b.author)} · ${b.words.toLocaleString()} words · ${read}/${total} paragraphs read${b.prepared ? '' : ' · preparing'}</div></div>`;
            }).join('')
          : '<p class="muted">No books yet.</p>';
        const j = s.job;
        const mb = j.downloadedBytes ? ` (${Math.round(j.downloadedBytes / 1e6)} MB / ~590 MB)` : '';
        const job =
          j.step === 'error' ? `<p class="err">Preparation failed: ${esc(j.error ?? '')}</p>`
          : j.step === 'dict' ? `<p class="muted">Dictionary: ${esc(j.detail)}${mb}</p>`
          : j.step === 'translate' ? `<p class="muted">Translating ahead: ${s.warm.done}/${s.warm.total}${s.warm.failed ? ` (${s.warm.failed} failed)` : ''}</p>`
          : '';
        const llm = s.llm ? '' : '<p class="err">No LLM configured on the server (LLM_BASE_URL / LLM_MODEL): clause and sentence translations will be missing.</p>';
        box.innerHTML = books + job + llm + (s.warm.lastError && s.warm.failed ? `<p class="muted left">Last translation error: ${esc(s.warm.lastError)}</p>` : '');
        if (j.step === 'done' || j.step === 'idle' || j.step === 'error') stopPoll();
      } catch {
        box.textContent = 'Could not reach the server (you can still read cached lessons).';
        stopPoll();
      }
    }

    // ------------------------------------------------------------ boot
    async function boot() {
      if (!data || data.empty) return void showLibrary();
      // The cached lesson may predate what you've since read (same day, another device, or offline):
      // skip paragraphs this device already completed.
      const done = (await ctx.storage.get<number>(`furthest:${data.book!.id}`)) ?? -1;
      const skip = data.paras.filter((p) => p.i <= done).length;
      if (skip) {
        data.before = [...data.before, ...data.paras.slice(0, skip)].filter((p) => !p.h).slice(-2);
        data.paras = data.paras.slice(skip);
        data.target = Math.max(data.paras.length ? 1 : 0, data.target - skip);
      }
      if (!data.paras.length) {
        data.empty = 'caught-up';
        return void showLibrary();
      }
      shown = Math.min(3, data.paras.length);
      // Headings alone make a poor first screen: always show at least one real paragraph with them.
      while (shown < data.paras.length && data.paras.slice(0, shown).every((p) => p.h)) shown++;
      showReader();
    }
    void boot();

    return {
      cleanup() {
        stopPoll();
        document.removeEventListener('selectionchange', onSelChange);
      },
    };
  },
};
