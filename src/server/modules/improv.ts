import type { FastifyInstance } from 'fastify';
import { chat, LlmUnavailable, type ChatMessage } from '../llm.ts';
import { parseTagged, plain } from './tagged.ts';
import type { ServerModule } from './types.ts';

// Live, online-only module: no pre-generated lessons, no scoring, no feedback loop.

const FOCI = [
  'defining a vivid character (voice, posture, a specific habit)',
  'establishing the location (using the senses, specific objects)',
  'establishing the relationship between the two characters',
  'making the character want something specific and acting on it',
  'adding an obstacle that raises the stakes',
  'playing status (one character higher, one lower)',
  'accepting offers and building on them ("yes, and")',
  'emotional specificity (a clear, strong feeling and why)',
];

export const FLAVORS = [
  'mundane workplace', 'fantasy', 'sci-fi', 'historical', 'small town', 'road trip',
  'family gathering', 'bureaucracy', 'wilderness', 'restaurant', 'school', 'heist',
  'hospital', 'spaceport', 'seaside', 'night market', 'library', 'wedding', 'airport', 'workshop',
];

export const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];

interface Scenario {
  character: string;
  partner: string;
  location: string;
  relationship: string;
  want: string;
  setup: string;
  focus: string;
}

function parseScenario(text: string, focus: string): Scenario | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const fields = ['character', 'partner', 'location', 'relationship', 'want', 'setup'] as const;
    if (!fields.every((f) => typeof j[f] === 'string' && j[f].trim())) return null;
    return { ...Object.fromEntries(fields.map((f) => [f, j[f].trim()])), focus } as Scenario;
  } catch {
    return null;
  }
}

const PARTNER_SYSTEM = (s: Scenario) =>
  `You are an improv scene partner in a short practice scene. The human plays: ${s.character}. ` +
  `You play: ${s.partner}. Location: ${s.location}. Relationship: ${s.relationship}. ` +
  `Setup: ${s.setup} The human's practice focus is ${s.focus}. ` +
  `YES, AND: improv works by accepting every offer. Anything the human says about the scene, the characters, the place or the past is TRUE the moment they say it, even if it was never mentioned before (an accent, a limp, a secret, a brother, rain). Never say or imply that something was not said, never correct or contradict their facts, never ask whether they are sure: accept it, react to it in character, and add one new specific detail of your own to build on it. ` +
  `Rules: speak only as your character, in first person, mostly spoken dialogue (a brief action in ` +
  `asterisks is fine). Address the human's character directly as "you"; never narrate or decide what ` +
  `they say, do or feel. Maximum 2 short sentences. Accept the human's offers and build on them ` +
  `("yes, and"); make specific, concrete choices; give them something to react to. Never coach, ` +
  `evaluate, summarize, or break the fourth wall. If the scene begins, speak first.`;

function str(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null;
}

export function registerImprovRoutes(app: FastifyInstance) {
  app.post('/scenario', async (_req, reply) => {
    const focus = pick(FOCI);
    const flavor = pick(FLAVORS);
    try {
      const text = await chat(
        [
          {
            role: 'system',
            content:
              'You invent short improv scene setups. Reply with ONLY a JSON object with string fields: ' +
              '"character" (who the human plays, with one specific trait), "partner" (who the scene partner ' +
              'plays, with one specific trait), "location", "relationship" (between them), "want" (what the ' +
              'human\'s character wants right now), "setup" (one sentence of what is happening). Write every ' +
              'field as a short third-person phrase (never "I" or "you"). Be specific and surprising, not cliché.',
          },
          { role: 'user', content: `Flavor: ${flavor}. Practice focus: ${focus}. Seed: ${Math.random().toString(36).slice(2)}` },
        ],
        { temperature: 1.0, maxTokens: 400 },
      );
      const scenario = parseScenario(text, focus);
      if (!scenario) return reply.code(502).send({ error: 'Could not parse a scenario from the model; try again.' });
      return scenario;
    } catch (e) {
      if (e instanceof LlmUnavailable) return reply.code(503).send({ error: e.message });
      throw e;
    }
  });

  /** End-of-scene reflection: what worked, one thing to try, one question to think about. Purely optional. */
  app.post('/reflect', async (req, reply) => {
    const b = req.body as { scenario?: Record<string, unknown>; history?: { role?: unknown; content?: unknown }[] } | undefined;
    const lines = (Array.isArray(b?.history) ? b.history : []).slice(-40).flatMap((m) => {
      const c = str(m?.content, 1000);
      return c && (m.role === 'user' || m.role === 'assistant') ? [`${m.role === 'user' ? 'Player' : 'Partner'}: ${c}`] : [];
    });
    if (!lines.some((l) => l.startsWith('Player'))) return reply.code(400).send({ error: 'nothing to review yet' });
    const focus = str(b?.scenario?.focus, 300) ?? 'general improv skills';
    try {
      const text = await chat(
        [
          {
            role: 'system',
            content:
              'You are a warm, concise improv coach giving brief feedback on a short scene the Player just did with a scene partner. ' +
              `Their practice focus was: ${focus}. Quote their words when useful. Answer ONLY with these lines, one tag per line: ` +
              '@worked <one specific thing the Player did well, 1-2 sentences> ' +
              '@try <one concrete thing to try in the next scene, 1-2 sentences> ' +
              '@ask <one reflective question for the Player to think about>.',
          },
          { role: 'user', content: `Scene:\n${lines.join('\n')}` },
        ],
        { temperature: 0.6, maxTokens: 500 },
      );
      const t = parseTagged(text);
      return { worked: plain(t.get('worked')), try: plain(t.get('try')), ask: plain(t.get('ask')) };
    } catch (e) {
      if (e instanceof LlmUnavailable) return reply.code(503).send({ error: e.message });
      throw e;
    }
  });

  app.post('/turn', async (req, reply) => {
    const b = req.body as { scenario?: Record<string, unknown>; history?: { role?: unknown; content?: unknown }[] } | undefined;
    const sc = b?.scenario;
    const fields = ['character', 'partner', 'location', 'relationship', 'want', 'setup', 'focus'] as const;
    const scenario = {} as Scenario;
    for (const f of fields) {
      const v = str(sc?.[f], 500);
      if (!v) return reply.code(400).send({ error: `scenario.${f} required` });
      scenario[f] = v;
    }
    const hist: ChatMessage[] = [];
    for (const m of (Array.isArray(b?.history) ? b.history : []).slice(-40)) {
      const content = str(m?.content, 1000);
      if (!content || (m.role !== 'user' && m.role !== 'assistant')) return reply.code(400).send({ error: 'bad history' });
      hist.push({ role: m.role, content });
    }
    // The model must speak first when the human hasn't yet.
    if (!hist.length || hist[hist.length - 1].role === 'assistant') {
      hist.push({ role: 'user', content: hist.length ? '(continue)' : '(The scene begins. You speak first.)' });
    }
    try {
      const text = await chat([{ role: 'system', content: PARTNER_SYSTEM(scenario) }, ...hist], {
        temperature: 0.95,
        maxTokens: 200,
      });
      return { reply: text };
    } catch (e) {
      if (e instanceof LlmUnavailable) return reply.code(503).send({ error: e.message });
      throw e;
    }
  });
}

export const improv: ServerModule = {
  id: 'improv',
  name: 'Improv practice',
  offline: false,
  routes: (app) => registerImprovRoutes(app),
};
