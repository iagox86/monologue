# AGENT.md — Monologue

Guide for AI coding agents. Humans: see `README.md`; spec: `REQUIREMENTS.md`.

## What this is
Single-origin PWA (vanilla TS client) + Fastify/TypeScript server on `node:sqlite`. Daily-practice streak,
offline lessons, an event log that feeds lesson planning, and pluggable lesson modules. Multi-user by trusting a
reverse-proxy header (Authentik's `X-authentik-username`); users are created on first sight, one SQLite DB each.

## Commands
- `npm run typecheck` · `npm test` (60+ tests, `node --test` on .ts directly) · `npm run build` (esbuild → `dist/`)
- `npm run dev` build + serve · `bin/monologue --dev` serve the built app as a default user on 127.0.0.1:4817
- Run both typecheck and tests before finishing. Rebuild after client changes; the server serves `dist/public`.

## Layout
- `src/shared/` pure logic used by both sides, with tests: `day.ts` (3am logical day), `streak.ts` (freeze rules),
  `schedule.ts`, `memdeck.ts`, `frtext.ts`, `types.ts` (Settings, Plan*, sync types).
- `src/server/`: `index.ts` (wiring, per-request user hook), `users.ts` (header → user, per-user DB, AsyncLocalStorage),
  `db.ts` (core schema), `sync.ts` (events/practice/settings/streak routes), `planner.ts` + `plans.ts`
  (a user's own plan in `core_meta.plans_yaml`, else plans.yaml, else Settings → per-day lesson plans; edited via `/api/plans/edit`), `push.ts`, `llm.ts`, `config.ts`.
- `src/server/modules/`: `registry.ts` plus one file per module (`freeform`, `improv`, `memdeck`, `frenchimprov`, `frenchquiz`) and
  `french/` (epub, mobi, text, dict, translate, index).
- `src/client/`: `app.ts` (shell, timer, history/back, home/settings), `state.ts`, `planedit.ts` (plan editor screen), `idb.ts` (IndexedDB kv + outbox),
  `sw.ts` (service worker), `modules/*` (one per module + `registry.ts`).
- `static/` copied into `dist/public`; `build.mjs` bundles server, client and SW.

## Key mechanisms
- **Users.** `users.ts` exports a `db` facade whose `prepare/exec` resolve the *current user's* DB through
  AsyncLocalStorage. Request hook in `index.ts` sets the user; background jobs must use `forEachUser`/`runAs`.
  Never prepare statements at registration time or keep a raw DB handle across requests; prepare inside the handler.
  Planner chains and replan timers are keyed by user id. Push uses per-user VAPID keys.
- **Sync.** Client queues events in an IndexedDB outbox → `POST /api/sync`. Events carry `fb` (learning flag);
  only `fb=true` events reach `ServerModule.ingestEvents`. `{state:true}` events are always kept. Streak is
  computed client-side and trusted; per-device practice seconds are merged with max().
- **Plans.** `core_plan(day,pos,module,minutes,lesson)` holds ≤3 days ahead. Today's plan is stable unless its
  steps change or `rebuildModule` is set; future days are rebuilt when learning events arrive. `plans.yaml` is
  hot-reloaded; invalid → fall back to Settings schedule and surface the error.
- **French review (`frenchquiz`).** Cards live in `mod_frenchquiz_cards` (id `kind:ref`, Leitner box, due). `syncCards` makes a card for every
  source row (lookups, questions, corrections, asides from `core_events`); content is rebuilt from the source at plan time, so a
  card whose English isn't cached yet is skipped. `answer` events `{id, ok}` move boxes; no LLM.
- **Modules.** Server `ServerModule` (`modules/types.ts`): `id`, `offline`, `createSchema`/`migrate`/`schemaVersion`,
  `planLesson`, `ingestEvents`, `routes` (mounted at `/api/m/<id>/`). Client `ClientModule` (`client/modules/types.ts`):
  `mount(el, ctx)` → `{cleanup, onFinish}`. Module tables must be named `mod_<id>_*`.
- **LLM.** `llm.ts` `chat()` against an OpenAI-compatible endpoint. Reasoning models need `LLM_REASONING_TOKENS` (default 12000)
  headroom. For structured output use tagged lines (`@tag text`), not JSON — models break JSON on unescaped quotes
  in dialogue.
- **French.** epub import → paragraphs → `Intl.Segmenter` tokenizing → dictionary from a cached kaikki.org
  Wiktionary dump (`<data dir>/french/`, shared) filtered to book vocab → batched LLM translations cached in
  `mod_french_trans`. French improv prompts (`YES_AND`, `MISREAD`, `DONT_OVERCORRECT`) are tuned against a real
  model; change them carefully and re-check live. Asides (`( … )`) are never part of scene history.
- **Time.** A day is 3am–3am local (`TZ`); use `shared/day.ts`, never raw dates.

## Adding a module
1. `src/server/modules/<id>.ts` exporting a `ServerModule`; add to `modules/registry.ts`.
2. `src/client/modules/<id>.ts` exporting a `ClientModule`; add to its `registry.ts`.
3. Add the id to `DEFAULT_SETTINGS.enabledModules` in `shared/types.ts` if on by default.
Templates: `freeform` (offline, learns from events), `improv` (live, no feedback loop).

## Conventions and constraints
- Pre-1.0: schema changes may reset the DB (`MONOLOGUE_ALLOW_RESET=1`); don't write new migrations unless asked.
  The existing ones (core 3→4, french v1→v2) stay.
- Secrets: `monologue.env` holds the LLM key (gitignored, mode 600). Never print it, commit it, or send it
  anywhere. Don't put personal details (names, emails) in requests to external services; the VAPID subject is a
  generic placeholder on purpose.
- Use the free `local-model` for testing LLM paths; paid models only when the user approves.
- If the user runs a server on port 4817, never kill it or `pkill -f` by pattern. Start test servers on other
  ports with throwaway data (`MONOLOGUE_PORT`, `MONOLOGUE_DB_PATH`, `MONOLOGUE_DATA_DIR`) and stop them by PID.
- Downloaded data (dictionary, epubs) stays under the data dir, never in source.
- Match existing style: small modules, minimal comments explaining *why*, no new dependencies without need.
- Verify UI changes in a headless browser when feasible (`puppeteer-core` with `/usr/bin/google-chrome`, installed in a
  temp dir, not in the project).
