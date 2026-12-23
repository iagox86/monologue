import type { FastifyInstance } from 'fastify';
import { chat, LlmUnavailable, type ChatMessage } from '../llm.ts';
import { config } from '../config.ts';
import { sameFrench } from '../../shared/frtext.ts';
import { FLAVORS, pick } from './improv.ts';
import { parseTagged, plain } from './tagged.ts';
import type { ModuleCtx, ServerModule, StoredEvent } from './types.ts';

// Live, online-only: improv in French. The partner speaks French; instead of judging the improv, every
// learner line gets language feedback (corrected version + short English note). Corrections are logged
// (only when the learner left "learn from this lesson" on) for future French quizzes.

const LEVELS = ['A2', 'B1', 'B2'] as const;

export { parseTagged };

export interface Turn {
  reply: string;
  gloss: string;
  /** null when the learner's line was fine (or there was no learner line yet). */
  fix: { fixed: string; note: string; cats: string[] } | null;
  /** The learner seems to have misunderstood the partner's last line (never for invented facts). */
  misread: string | null;
}

export function parseTurn(text: string): Turn | null {
  const t = parseTagged(text);
  const reply = t.get('reply');
  if (!reply) return null;
  const fixed = t.get('fixed');
  const wantsFix = (t.get('verdict') ?? '').toLowerCase().startsWith('fix') || (!!fixed && !t.has('verdict'));
  const misread = (t.get('misread') ?? '').trim();
  return {
    reply,
    gloss: t.get('gloss') ?? '',
    misread: misread && !/^(none|no|n\/a|-)\.?$/i.test(misread) ? misread : null,
    fix: wantsFix && fixed
      ? { fixed, note: t.get('note') ?? '', cats: (t.get('cats') ?? '').split(/[,;]/).map((c) => c.trim().toLowerCase()).filter(Boolean).slice(0, 6) }
      : null,
  };
}

interface Scenario { character: string; partner: string; location: string; relationship: string; want: string; setup: string }
const SCENARIO_FIELDS = ['character', 'partner', 'location', 'relationship', 'want', 'setup'] as const;

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);

export const YES_AND =
  'YES, AND: improv works by accepting every offer. Anything the learner says about the scene, the characters, the place or the past is TRUE the moment they say it, even if it was never mentioned before: that the person has an accent, a limp, a secret, a brother, that it is raining. Never say or imply that something was not said, never correct or contradict their facts, never ask whether they are sure. Accept it as fact, react to it in character, and add one new specific detail of your own to build on it. ';

/** The one exception to accepting everything: a genuine comprehension mismatch gets a small, gentle note. */
export const MISREAD =
  'The one exception to "yes, and": if the learner\'s line shows they MISUNDERSTOOD what you just said (they answer a question you did not ask, ' +
  'or take a word or sentence of yours to mean something it does not; for example you asked "Que cachez-vous ?" and they reply about where they live), add a @misread line saying briefly, in English, what you actually meant, ' +
  'and in your @reply restate your point more simply in French, in character. This is only for misunderstanding your words, never for facts ' +
  'they invent (those are always accepted), and never for French mistakes (those go in the verdict). Flag only when their line is clearly an ANSWER or REACTION to something you did not say. If instead they introduce something new (an offer, a detail, a question of their own about the scene or about you, even if it ignores your question), that is a normal improv move: accept it, never flag it, and you may steer back to your point in character. If it is a clear answer, a joke, or an invented fact, omit @misread. ';

/** Don't rewrite French that is already fine. */
export const DONT_OVERCORRECT =
  'Only use "fix" for a clear error a French teacher would mark (grammar, agreement, conjugation, spelling, accents, a wrong word). ' +
  'If the line is correct and natural, even if you would phrase it differently or more formally, the verdict is ok and you write no @fixed line. ';

export const SYSTEM = (s: Scenario, level: string) =>
  `You are a native French speaker playing a character in a short improv scene with a French learner (CEFR ${level}). ` +
  `The learner plays: ${s.character}. You play: ${s.partner}. Location: ${s.location}. Relationship: ${s.relationship}. ` +
  `Setup: ${s.setup}\n\n` +
  'Each message is the learner\'s latest line. Answer ONLY with these lines, one tag per line, nothing else:\n' +
  '@verdict ok   (or)   @verdict fix\n' +
  '@fixed <the learner\'s line rewritten in correct French>   (only when verdict is fix)\n' +
  '@cats <comma-separated error types such as agreement, gender, tense, conjugation, spelling, accents, vocabulary, preposition, word order>   (only when fix)\n' +
  '@note <one or two short English sentences naming the main mistakes>   (only when fix)\n' +
  '@misread <one short English sentence>   (ONLY when the learner\'s line shows they misunderstood what you just said)\n' +
  `@reply <your in-character reply in French at CEFR ${level}: 1-2 short sentences>\n` +
  '@gloss <English translation of your reply>\n\n' +
  YES_AND +
  MISREAD +
  DONT_OVERCORRECT +
  'Judge ONLY the learner\'s French (grammar, spelling, accents, agreement, vocabulary a native would not use). ' +
  'Never judge the improv itself (creativity, choices, facts they invent, humour): the verdict is about their French only, so a made-up fact is never a mistake. Ignore capitalisation and punctuation slips. ' +
  'English words in the learner\'s line count as a fix: give the French word. Keep "fixed" as close to the learner\'s own wording as possible. ' +
  'If the scene is just beginning and there is no learner line, skip the verdict, fixed, cats and note lines and speak first.';

export const ASIDE_SYSTEM = (s: Scenario, level: string) =>
  `You are a friendly French tutor sitting beside a learner (CEFR ${level}) who is in the middle of an improv scene in French and has paused it to ask you something. ` +
  `Scene (English summary): the learner plays ${s.character}; the scene partner is ${s.partner}; ${s.setup} ` +
  'Answer the question briefly (under 80 words), in English unless they ask for French. If they ask how to say something, give the French phrase first, ' +
  'then a one-line note if useful. If they ask what the partner meant, explain the partner\'s last French line simply. Plain text, no markdown. ' +
  'This is out of the scene: do not play the character, do not continue the scene, and do not correct their question\'s wording.';

function createSchema(db: ModuleCtx['db']) {
  db.exec(`CREATE TABLE mod_frenchimprov_corrections (
    id TEXT PRIMARY KEY,
    ts INTEGER NOT NULL,
    original TEXT NOT NULL,
    fixed TEXT NOT NULL,
    note TEXT,
    cats TEXT
  )`);
}

function ingestEvents({ db }: ModuleCtx, events: StoredEvent[]) {
  const ins = db.prepare('INSERT OR IGNORE INTO mod_frenchimprov_corrections (id, ts, original, fixed, note, cats) VALUES (?,?,?,?,?,?)');
  for (const e of events) {
    const p = e.payload as { original?: unknown; fixed?: unknown; note?: unknown; cats?: unknown } | null;
    if (e.type === 'aside') continue; // kept in the event log; not a correction
    if (e.type !== 'correction' || !p || typeof p.original !== 'string' || typeof p.fixed !== 'string') continue;
    ins.run(e.id, e.ts, p.original.slice(0, 500), p.fixed.slice(0, 500), typeof p.note === 'string' ? p.note.slice(0, 500) : null,
      Array.isArray(p.cats) ? p.cats.filter((c) => typeof c === 'string').join(',').slice(0, 200) : null);
  }
}

function routes(app: FastifyInstance) {
  const model = config.french.model;

  app.post('/scenario', async (_req, reply) => {
    try {
      const text = await chat(
        [
          {
            role: 'system',
            content:
              'You invent short improv scene setups. Answer ONLY with these lines, one tag per line, each a short third-person English phrase (never "I" or "you"): ' +
              '@character <who the learner plays, one specific trait> @partner <who the scene partner plays, one specific trait> @location @relationship <between them> ' +
              '@want <what the learner\'s character wants right now> @setup <one sentence of what is happening>. Be specific and surprising, not cliché. One tag per line.',
          },
          { role: 'user', content: `Flavor: ${pick(FLAVORS)}. Seed: ${Math.random().toString(36).slice(2)}` },
        ],
        { temperature: 1.0, maxTokens: 400, model },
      );
      const t = parseTagged(text);
      const sc = {} as Scenario;
      for (const f of SCENARIO_FIELDS) {
        const v = t.get(f);
        if (!v) return reply.code(502).send({ error: 'Could not parse a scenario from the model; try again.' });
        sc[f] = v;
      }
      return sc;
    } catch (e) {
      if (e instanceof LlmUnavailable) return reply.code(503).send({ error: e.message });
      throw e;
    }
  });

  /** A parenthetical aside: out-of-scene help in English. The scene itself is untouched. */
  app.post('/aside', async (req, reply) => {
    const b = req.body as { scenario?: Record<string, unknown>; level?: unknown; history?: { role?: unknown; content?: unknown }[]; question?: unknown } | undefined;
    const scenario = {} as Scenario;
    for (const f of SCENARIO_FIELDS) {
      const v = str(b?.scenario?.[f], 500);
      if (!v) return reply.code(400).send({ error: `scenario.${f} required` });
      scenario[f] = v;
    }
    const question = str(b?.question, 600);
    if (!question) return reply.code(400).send({ error: 'question required' });
    const level = LEVELS.includes(b?.level as never) ? (b!.level as string) : 'B1';
    // The last few lines of the scene, so "what did she mean by that?" can be answered.
    const recent = (Array.isArray(b?.history) ? b.history : []).slice(-6).flatMap((m) => {
      const c = str(m?.content, 800);
      return c && (m.role === 'user' || m.role === 'assistant') ? [`${m.role === 'user' ? 'Learner' : 'Partner'}: ${c}`] : [];
    });
    try {
      const answer = await chat(
        [
          { role: 'system', content: ASIDE_SYSTEM(scenario, level) },
          { role: 'user', content: `${recent.length ? `Recent scene:\n${recent.join('\n')}\n\n` : ''}Learner's question: ${question}` },
        ],
        { temperature: 0.3, maxTokens: 400, model },
      );
      return { answer };
    } catch (e) {
      if (e instanceof LlmUnavailable) return reply.code(503).send({ error: e.message });
      throw e;
    }
  });

  /** End-of-scene feedback on the French (not on the improv): one thing done well, one pattern to work on, one phrase to keep. */
  app.post('/reflect', async (req, reply) => {
    const b = req.body as { history?: { role?: unknown; content?: unknown }[]; level?: unknown; corrections?: { original?: unknown; fixed?: unknown; cats?: unknown }[] } | undefined;
    const lines = (Array.isArray(b?.history) ? b.history : []).slice(-40).flatMap((m) => {
      const c = str(m?.content, 800);
      return c && (m.role === 'user' || m.role === 'assistant') ? [`${m.role === 'user' ? 'Learner' : 'Partner'}: ${c}`] : [];
    });
    if (lines.filter((l) => l.startsWith('Learner')).length < 1) return reply.code(400).send({ error: 'nothing to review yet' });
    const fixes = (Array.isArray(b?.corrections) ? b.corrections : []).slice(0, 12).flatMap((c) => {
      const o = str(c?.original, 400), f = str(c?.fixed, 400);
      return o && f ? [`"${o}" -> "${f}"`] : [];
    });
    const level = LEVELS.includes(b?.level as never) ? (b!.level as string) : 'B1';
    try {
      const text = await chat(
        [
          {
            role: 'system',
            content:
              `You are a warm, concise French tutor reviewing a short improv scene a learner (CEFR ${level}) just played in French. Judge ONLY their French, never the improv. ` +
              'Answer ONLY with these lines, in English except the French quoted: ' +
              '@good <one specific thing they did well in French, 1 sentence> ' +
              '@focus <the one pattern or mistake type most worth practising next, 1-2 sentences, with a tiny example> ' +
              '@phrase <one useful French phrase or construction from this scene worth remembering, with its English meaning>. One tag per line.',
          },
          { role: 'user', content: `Scene:\n${lines.join('\n')}\n\nCorrections made during the scene:\n${fixes.length ? fixes.join('\n') : '(none)'}` },
        ],
        { temperature: 0.4, maxTokens: 500, model },
      );
      const t = parseTagged(text);
      return { good: plain(t.get('good')), focus: plain(t.get('focus')), phrase: plain(t.get('phrase')) };
    } catch (e) {
      if (e instanceof LlmUnavailable) return reply.code(503).send({ error: e.message });
      throw e;
    }
  });

  /** One exchange: correct the learner's line (if any) and give the partner's French reply. */
  app.post('/turn', async (req, reply) => {
    const b = req.body as { scenario?: Record<string, unknown>; level?: unknown; history?: { role?: unknown; content?: unknown }[]; line?: unknown } | undefined;
    const scenario = {} as Scenario;
    for (const f of SCENARIO_FIELDS) {
      const v = str(b?.scenario?.[f], 500);
      if (!v) return reply.code(400).send({ error: `scenario.${f} required` });
      scenario[f] = v;
    }
    const level = LEVELS.includes(b?.level as never) ? (b!.level as string) : 'B1';
    const line = b?.line === undefined || b.line === null ? null : str(b.line, 600);
    if (b?.line != null && !line) return reply.code(400).send({ error: 'bad line' });

    const msgs: ChatMessage[] = [{ role: 'system', content: SYSTEM(scenario, level) }];
    for (const m of (Array.isArray(b?.history) ? b.history : []).slice(-30)) {
      const content = str(m?.content, 800);
      if (!content || (m.role !== 'user' && m.role !== 'assistant')) return reply.code(400).send({ error: 'bad history' });
      msgs.push(m.role === 'user' ? { role: 'user', content } : { role: 'assistant', content: `@reply ${content}` });
    }
    msgs.push({ role: 'user', content: line ?? '(The scene begins. You speak first.)' });

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const text = await chat(msgs, { temperature: 0.8, maxTokens: 500, model });
        const turn = parseTurn(text);
        // A learner line must come back with a verdict; otherwise ask once more.
        if (turn && (line === null || /@verdict/i.test(text))) {
          if (line === null) return { ...turn, fix: null, misread: null };
          // A "correction" identical to what they wrote (up to case/spacing/punctuation) is not a correction.
          return turn.fix && sameFrench(turn.fix.fixed, line) ? { ...turn, fix: null } : turn;
        }
      }
      return reply.code(502).send({ error: 'The model answered in an unexpected format; try again.' });
    } catch (e) {
      if (e instanceof LlmUnavailable) return reply.code(503).send({ error: e.message });
      throw e;
    }
  });
}

export const frenchimprov: ServerModule = {
  id: 'frenchimprov',
  name: 'French improv',
  offline: false,
  schemaVersion: 1,
  createSchema,
  ingestEvents,
  routes,
};
