import { esc } from '../util.ts';
import type { ClientModule } from './types.ts';

export const freeform: ClientModule = {
  id: 'freeform',
  name: 'Free practice',
  offline: true,
  learns: true,
  mount(el, ctx) {
    const d = (ctx.lesson?.data ?? {}) as { prompt?: string; recent?: string[] };
    el.innerHTML = `
      <p>${esc(d.prompt ?? 'Practice anything; the time counts.')}</p>
      ${d.recent?.length ? `<p class="muted">Recently: ${d.recent.map(esc).join(' · ')}</p>` : ''}
      <label class="col">What did you work on? (optional)
        <textarea id="ff-note" rows="3" maxlength="500"></textarea>
      </label>`;
    return {
      async onFinish() {
        const text = (el.querySelector('#ff-note') as HTMLTextAreaElement).value.trim();
        if (text) await ctx.emit('note', { text });
      },
    };
  },
};
