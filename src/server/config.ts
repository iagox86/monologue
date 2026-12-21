import path from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;

const dbPath = path.resolve(env.MONOLOGUE_DB_PATH ?? './data/monologue.db');

/** `monologue --dev` (or MONOLOGUE_DEV=1): one default user, no users file, no header needed. For local testing. */
const dev = process.argv.includes('--dev') || env.MONOLOGUE_DEV === '1';

export const config = {
  dev,
  port: Number(env.MONOLOGUE_PORT ?? 4817),
  host: env.MONOLOGUE_HOST ?? (dev ? '127.0.0.1' : '0.0.0.0'),
  dbPath,
  // Other persistent files (imported books, caches) live here.
  dataDir: path.resolve(env.MONOLOGUE_DATA_DIR ?? path.dirname(dbPath)),
  /** Who is calling: the reverse proxy sets this header (default is Authentik's). Trusted as is. */
  userHeader: (env.MONOLOGUE_USER_HEADER || 'x-authentik-username').toLowerCase(),
  token: env.MONOLOGUE_TOKEN || undefined,
  tz: env.TZ || undefined, // standard TZ; unset = the system zone
  vapidSubject: env.MONOLOGUE_VAPID_SUBJECT ?? 'mailto:admin@monologue.invalid',
  llm: {
    // Any OpenAI-compatible chat-completions endpoint (agentgateway, Ollama, ...).
    baseUrl: env.LLM_BASE_URL?.replace(/\/+$/, ''),
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL,
    // Extra tokens added to every request's max_tokens: reasoning models spend part of the
    // budget thinking before they answer. Set 0 for non-reasoning models.
    reasoningTokens: Number(env.LLM_REASONING_TOKENS ?? 12000),
    timeoutMs: Number(env.LLM_TIMEOUT_MS ?? 90_000),
  },
  french: {
    // Model for French lesson building (translations, fallback glosses); defaults to LLM_MODEL.
    model: env.FRENCH_LLM_MODEL || undefined,
    concurrency: Math.max(1, Number(env.FRENCH_LLM_CONCURRENCY ?? 2)),
    dictPath: env.FRENCH_DICT_PATH || undefined,
    dictUrl: env.FRENCH_DICT_URL ?? 'https://kaikki.org/dictionary/French/kaikki.org-dictionary-French.jsonl',
  },
  /** Lesson plans (what each day's lessons are). Default: <data dir>/plans.yaml. */
  plansFile: env.MONOLOGUE_PLANS_FILE || undefined,
  /** fatal|error|warn|info|debug|trace. Per-request lines appear only at debug and below. */
  logLevel: env.MONOLOGUE_LOG_LEVEL || 'info',
  allowReset: env.MONOLOGUE_ALLOW_RESET === '1',
  // Resolved next to the bundled server.js, so it works from any working directory.
  publicDir: path.resolve(env.MONOLOGUE_PUBLIC_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')),
};
