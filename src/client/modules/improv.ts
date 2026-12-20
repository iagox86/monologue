import { esc } from '../util.ts';
import type { ClientModule } from './types.ts';

interface Scenario {
  character: string; partner: string; location: string; relationship: string; want: string; setup: string; focus: string;
}
interface Msg { role: 'user' | 'assistant'; content: string }

// Live module: nothing is cached, scored, or logged for learning.
export const improv: ClientModule = {
  id: 'improv',
  name: 'Improv practice',
  offline: false,
  learns: false,
  mount(el, ctx) {
    let scenario: Scenario | null = null;
    let history: Msg[] = [];
    let busy = false;
    let gen = 0; // invalidates in-flight requests when a new scene starts

    el.innerHTML = `
      <div id="im-sc" class="card"></div>
      <div id="im-log" class="log"></div>
      <p id="im-err" class="err"></p>
      <form id="im-form" class="row">
        <input id="im-in" autocomplete="off" placeholder="Your line…" disabled>
        <button id="im-say" disabled>Say</button>
      </form>
      <button class="ghost" id="im-new" type="button">New scene</button>`;
    const $ = <T extends HTMLElement>(id: string) => el.querySelector('#' + id) as T;
    const input = $<HTMLInputElement>('im-in');

    const setBusy = (b: boolean) => {
      busy = b;
      input.disabled = b || !scenario;
      $<HTMLButtonElement>('im-say').disabled = b || !scenario;
      $<HTMLButtonElement>('im-new').disabled = b;
    };
    const err = (m: string) => ($('im-err').textContent = m);
    const log = () => {
      const box = $('im-log');
      box.innerHTML = history
        .map((m) => `<div class="msg ${m.role}">${esc(m.content)}</div>`)
        .join('');
      box.scrollTop = box.scrollHeight;
    };
    const showScenario = (s: Scenario) => {
      $('im-sc').innerHTML = `
        <div class="muted left">Focus: ${esc(s.focus)}</div>
        <p><b>You:</b> ${esc(s.character)}<br><b>Partner:</b> ${esc(s.partner)}<br>
        <b>Where:</b> ${esc(s.location)}<br><b>Relationship:</b> ${esc(s.relationship)}<br>
        <b>You want:</b> ${esc(s.want)}</p><p><i>${esc(s.setup)}</i></p>`;
    };

    async function partnerTurn(myGen: number) {
      const r = await ctx.api<{ reply: string }>('turn', { scenario, history });
      if (myGen !== gen) return;
      history.push({ role: 'assistant', content: r.reply });
      log();
    }

    async function newScene() {
      if (!ctx.online()) return err('Improv needs a connection to the server.');
      const myGen = ++gen;
      err('');
      history = [];
      scenario = null;
      log();
      $('im-sc').textContent = 'Setting the scene…';
      setBusy(true);
      try {
        const s = await ctx.api<Scenario>('scenario', {});
        if (myGen !== gen) return;
        scenario = s;
        showScenario(s);
        await partnerTurn(myGen);
      } catch (e) {
        if (myGen !== gen) return;
        $('im-sc').textContent = '';
        err((e as Error).message);
      } finally {
        if (myGen === gen) {
          setBusy(false);
          if (scenario) input.focus();
        }
      }
    }

    $('im-form').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const text = input.value.trim();
      if (!text || busy || !scenario) return;
      const myGen = gen;
      err('');
      history.push({ role: 'user', content: text });
      input.value = '';
      log();
      setBusy(true);
      try {
        await partnerTurn(myGen);
      } catch (e) {
        if (myGen !== gen) return;
        history.pop(); // let them resend
        input.value = text;
        log();
        err((e as Error).message);
      } finally {
        if (myGen === gen) {
          setBusy(false);
          input.focus();
        }
      }
    });
    $('im-new').addEventListener('click', () => void newScene());

    void newScene();
    return { cleanup: () => void gen++ };
  },
};
