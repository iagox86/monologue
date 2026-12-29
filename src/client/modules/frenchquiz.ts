import { diffWords, sameFrench } from '../../shared/frtext.ts';
import type { QuizCard, QuizLesson } from '../../shared/quiz.ts';
import { esc } from '../util.ts';
import type { ClientModule } from './types.ts';

const KIND_LABEL: Record<string, string> = {
  word: 'a word you looked up', phrase: 'a phrase you looked up', qa: 'a question you asked',
  fix: 'a mistake you made', aside: 'an aside you asked',
};

// French review: cards built on the server from your own lookups, questions, corrections and asides.
export const frenchquiz: ClientModule = {
  id: 'frenchquiz',
  name: 'French review',
  offline: true,
  learns: true,
  mount(el, ctx) {
    const data = (ctx.lesson?.data ?? { cards: [], stats: { total: 0, due: 0, fresh: 0 } }) as QuizLesson;
    const queue = [...data.cards];
    const total = queue.length;
    const retried = new Set<string>();
    let done = 0;
    let right = 0;
    let wrongFirst: QuizCard[] = [];
    let cur: QuizCard | null = null;
    let shownAt = 0;

    if (!total) {
      ctx.setTimerPaused(true);
      el.innerHTML = `<p class="muted">${esc(data.empty ?? 'Nothing is due for review right now. Come back after more reading or practice.')}</p>`;
      return;
    }

    function record(card: QuizCard, ok: boolean) {
      const retry = retried.has(card.id);
      if (!retry) {
        done++;
        if (ok) right++;
        else wrongFirst.push(card);
      }
      // A first miss is asked once more at the end; only the first try counts for the schedule.
      if (!ok && !retry) {
        retried.add(card.id);
        queue.push(card);
      }
      if (!retry) void ctx.emit('answer', { id: card.id, ok, ms: Math.round(performance.now() - shownAt) });
    }

    function frontHtml(c: QuizCard, filled?: string) {
      const text = esc(c.front).replace(/\n/g, '<br>').replace(/\[\[(.+?)\]\]/g, '<b class="focus">$1</b>');
      return filled === undefined ? text.replace('____', '<span class="gap">&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;</span>') : text.replace('____', `<b>${esc(filled)}</b>`);
    }

    function header(c: QuizCard) {
      return `<div class="muted left">${Math.min(done + 1, total)}/${total} · ${esc(KIND_LABEL[c.kind])}${c.fresh ? ' · new' : ''}</div>
        <div class="bar"><div style="width:${Math.round((100 * done) / total)}%"></div></div>`;
    }

    function ask() {
      cur = queue.shift() ?? null;
      if (!cur) return summary();
      const c = cur;
      shownAt = performance.now();
      ctx.setTimerPaused(false);
      el.innerHTML = `${header(c)}
        <div class="card quizcard">
          <div class="muted left">${esc(c.task)}</div>
          <div class="quizfront">${frontHtml(c)}</div>
          ${c.hint ? `<div class="muted left">${esc(c.hint)}</div>` : ''}
          ${c.context ? `<div class="muted left">${esc(c.context)}</div>` : ''}
        </div>
        ${c.mode === 'choice'
          ? `<div class="choices">${c.options!.map((o, i) => `<button class="ghost choice" type="button" data-i="${i}">${esc(o)}</button>`).join('')}</div>
             <button class="ghost small" id="qz-idk" type="button">I don't know</button>`
          : c.mode === 'type'
          ? `<form id="qz-form" class="row"><input id="qz-in" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Ta réponse…"><button>OK</button></form>
             <button class="ghost small" id="qz-idk" type="button">I don't know</button>`
          : '<button id="qz-show" type="button">Show answer</button>'}`;
      if (c.mode === 'choice') {
        el.querySelector('.choices')!.addEventListener('click', (e) => {
          const b = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
          if (b) pick(c.options![Number(b.dataset.i)]);
        });
        el.querySelector('#qz-idk')!.addEventListener('click', () => pick(''));
      } else if (c.mode === 'type') {
        const input = el.querySelector('#qz-in') as HTMLInputElement;
        input.focus();
        el.querySelector('#qz-form')!.addEventListener('submit', (e) => {
          e.preventDefault();
          if (input.value.trim()) reveal(input.value.trim());
        });
        el.querySelector('#qz-idk')!.addEventListener('click', () => reveal(''));
      } else {
        el.querySelector('#qz-show')!.addEventListener('click', () => reveal(''));
      }
    }

    function pick(chosen: string) {
      const c = cur!;
      const ok = chosen === c.answer;
      record(c, ok);
      const extra = c.extra ? `<div class="muted left">${esc(c.extra)}</div>` : '';
      el.innerHTML = `${header(c)}
        <div class="card quizcard ${ok ? 'good' : 'bad'}">
          <div class="muted left">${esc(c.task)}</div>
          <div class="quizfront">${frontHtml(c, c.front.includes('____') ? c.answer : undefined)}</div>
          ${c.context ? `<div class="muted left">${esc(c.context)}</div>` : ''}
          ${extra}
        </div>
        <div class="choices">${c.options!.map((o) => `<div class="choice ${o === c.answer ? 'right' : o === chosen ? 'wrong' : 'dim'}">${esc(o)}</div>`).join('')}</div>
        <button id="qz-next">Next</button>`;
      el.querySelector('#qz-next')!.addEventListener('click', ask);
      (el.querySelector('#qz-next') as HTMLElement).focus();
    }

    function reveal(typed: string) {
      const c = cur!;
      const extra = c.extra ? `<div class="muted left">${esc(c.extra)}</div>` : '';
      if (c.mode === 'type') {
        const ok = !!typed && sameFrench(typed, c.answer);
        record(c, ok);
        const diff = !ok && typed ? diffWords(typed, c.answer) : null;
        el.innerHTML = `${header(c)}
          <div class="card quizcard ${ok ? 'good' : 'bad'}">
            <div class="muted left">${esc(c.task)}</div>
            <div class="quizfront">${frontHtml(c, c.kind === 'word' ? c.answer : undefined)}</div>
            ${ok ? '<div class="good">✓</div>' : `<div class="muted left">${typed ? 'You wrote' : 'Answer'}</div>
              ${typed ? `<div class="orig">${esc(typed)}</div>` : ''}
              <div class="target"><b>${esc(c.answer)}</b></div>
              ${diff && c.answer.includes(' ') ? `<div class="muted left">Words you missed are red:</div><div class="target">${diff.map((d) => `<span class="${d.ok ? 'ok' : 'bad'}">${esc(d.w)}</span>`).join(' ')}</div>` : ''}`}
            ${extra}
          </div>
          <button id="qz-next">Next</button>`;
        el.querySelector('#qz-next')!.addEventListener('click', ask);
        (el.querySelector('#qz-next') as HTMLElement).focus();
        return;
      }
      // Reveal cards: you say whether you knew it.
      el.innerHTML = `${header(c)}
        <div class="card quizcard">
          <div class="muted left">${esc(c.task)}</div>
          <div class="quizfront">${frontHtml(c)}</div>
          ${c.context ? `<div class="muted left">${esc(c.context)}</div>` : ''}
          <hr><div class="quizanswer">${esc(c.answer).replace(/\n/g, '<br>')}</div>
          ${extra}
        </div>
        <div class="row2"><button class="ghost" id="qz-no" type="button">Missed it</button><button id="qz-yes" type="button">Knew it</button></div>`;
      el.querySelector('#qz-no')!.addEventListener('click', () => (record(c, false), ask()));
      el.querySelector('#qz-yes')!.addEventListener('click', () => (record(c, true), ask()));
    }

    function summary() {
      ctx.setTimerPaused(true);
      cur = null;
      el.innerHTML = `<h2>Review done</h2>
        <div class="big">${right}/${done}</div>
        <p class="muted">${wrongFirst.length ? `${wrongFirst.length} to see again soon.` : 'Clean sweep 🎉'}</p>
        ${wrongFirst.length ? `<div class="mistakes">${wrongFirst.map((c) => `<div>${esc(c.front.replace('____', c.kind === 'word' ? c.answer : '____').replace(/\[\[(.+?)\]\]/g, '$1').split('\n')[0])} → <b>${esc(c.answer.length > 120 ? c.answer.slice(0, 117) + '…' : c.answer)}</b></div>`).join('')}</div>` : ''}
        <p class="muted">Finish to close the lesson.</p>`;
    }

    ask(); // answers are recorded as they're given, so leaving early loses nothing
  },
};
