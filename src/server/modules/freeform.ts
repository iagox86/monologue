import type { ServerModule } from './types.ts';

// Small offline module. It exists to exercise the whole loop end to end: a cached
// lesson, a module table, event ingestion (respecting the learning opt-out), and
// feedback shaping later lessons ("recent notes" appear in the next plan).
const PROMPTS = [
  'Pick anything you are learning and spend the time on it.',
  'Review something from yesterday without looking at your notes.',
  'Teach one thing you learned recently, out loud, as if to a friend.',
  'Do the part of your practice you have been avoiding.',
];

export const freeform: ServerModule = {
  id: 'freeform',
  name: 'Free practice',
  offline: true,
  schemaVersion: 1,
  createSchema(db) {
    db.exec(`CREATE TABLE mod_freeform_notes (
      id TEXT PRIMARY KEY,
      ts INTEGER NOT NULL,
      text TEXT NOT NULL
    )`);
  },
  ingestEvents({ db }, events) {
    const ins = db.prepare('INSERT OR IGNORE INTO mod_freeform_notes (id, ts, text) VALUES (?, ?, ?)');
    for (const e of events) {
      const text = (e.payload as { text?: unknown } | null)?.text;
      if (e.type === 'note' && typeof text === 'string' && text.trim()) ins.run(e.id, e.ts, text.trim().slice(0, 500));
    }
  },
  planLesson({ db, day }) {
    const n = [...day].reduce((a, c) => a + c.charCodeAt(0), 0);
    const recent = (db.prepare('SELECT text FROM mod_freeform_notes ORDER BY ts DESC LIMIT 3').all() as { text: string }[]).map(
      (r) => r.text,
    );
    return {
      v: 1,
      module: 'freeform',
      kind: 'freeform',
      title: 'Free practice',
      estimateMinutes: 10,
      data: { prompt: PROMPTS[n % PROMPTS.length], recent },
    };
  },
};
