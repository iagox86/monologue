# Monologue — Requirements & Architecture Sketch

Status: draft, pre-implementation. Single-user personal education tool.

## 1. Vision

A mobile-first, installable, offline-capable web app (PWA) with a Node.js server.
Each day it serves a lesson built from one or more learning **modules**. It tracks a
daily practice streak, records every mistake and lookup, and uses that feedback (plus an
AI model where useful) to plan future lessons.

## 2. Users & deployment

- Single user. Multiple devices (phone, laptop). No in-app accounts.
- Auth is handled by the user's reverse proxy; the app optionally supports a shared
  token (`MONOLOGUE_TOKEN`) as a fallback. Schema keeps a `user_id` column so
  multi-user is cheap later, but is not a goal.
- Ships as a Podman/OCI container serving **plain HTTP**. TLS terminates at the
  reverse proxy (required for service worker / push on the client).
- Clients: Android Chrome (primary), desktop browser (secondary).

### Configuration (environment variables)

- `MONOLOGUE_DB_PATH` — SQLite file location (default `./data/monologue.db`); must be
  placeable on a mounted volume. All other persistent files (imported books, caches)
  live under `MONOLOGUE_DATA_DIR` (default: directory of the DB file).
- `MONOLOGUE_PORT`, `MONOLOGUE_TOKEN` (optional), `TZ`.
- `LLM_*` — provider, base URL, model, API key (see §7).
- Day boundary and goals are user settings stored in the DB, not env.

## 3. Tech stack (proposed)

- Server: Node.js + TypeScript, SQLite (built-in `node:sqlite`, no native deps), small HTTP framework (Fastify).
- Client: TypeScript SPA, mobile-first, service worker + IndexedDB for offline,
  installable (web app manifest). Framework TBD (Preact/Svelte are light options).
- Web Push (VAPID) for the evening reminder.
- Container: single image, one volume for data.

## 4. Core platform (module-independent)

### 4.1 Streak
- A **day** runs 03:00 → 03:00 local time (configurable offset, default 3am).
- Streak increments when time spent *in a lesson* that day reaches the daily goal
  (default **10 min**, configurable). Idle time is not excluded; only time with a
  lesson open counts. Any module counts.
- **Freeze:** earned on reaching a 30-day streak; at most one held. Using it
  (automatically, when a day is missed) preserves the streak but adds no count.
  The next freeze is earned only after the freeze is used and 30 further consecutive
  days are completed.
- Computed on the **client** (works offline) and **trusted by the server**. The client
  uploads per-day practice-time records; the server merges them (max per day, per
  device union) and recomputes the streak so any device converges.
- Streak and book position are the only state that must merge correctly; everything
  else is last-write-wins.

### 4.2 Reminder
- Web Push at 22:00 local if the day's goal is not met according to the server's
  last-known state. The client clears any shown notification when the goal is met
  (and can send a silent push/dismissal on sync). Missed cancellation when offline
  is acceptable.

### 4.3 Lesson scheduling
- Per day the user chooses a mode: **single module**, **random** from enabled
  modules, or **rotation** (a→b→c→a…). Modules can be enabled/disabled.
- The server pre-generates and the client pre-caches **1–3 days** of lessons so the
  app works offline. Generation incorporates feedback synced so far.
- Reading/lesson time budgets per module are configurable (initial guess: reading
  ≤15 min, quiz ≈5 min; goal 10 min — tune by feel).

### 4.4 Feedback & sync
- The client keeps an **append-only event log** (lesson started/ended, answer given,
  lookup performed, question asked, etc.) with device id + client timestamps.
  Events upload when online; the server de-duplicates by event id.
- The server derives per-module state (weak words, weak cards, SRS schedules) from
  events and uses it to plan future lessons. Lesson plans may be overwritten freely.
- Conflicts: only streak/practice time and book position need care (merge by max /
  furthest-confirmed position per device rules); the rest is last-write-wins.

### 4.5 Learning-feedback opt-out
- Each lesson has a **"learn from this lesson"** switch (default on), shown before
  starting and togglable mid-lesson. When off, lookups, mistakes, questions and
  quiz results from that lesson (from that moment on) are **not** fed into future
  lesson planning.
- Practice time still counts toward the streak. Session start/end events are still
  recorded (for stats) but are flagged as not learning-relevant.
- Mechanism: every event carries `fb` (feedback) true/false, stamped by the client
  at emission. The server stores all events (so nothing is lost on a mis-tap) but
  only passes `fb=true` events to a module's `ingestEvents`. Modules never see the
  rest. Modules must emit feedback-bearing events only via the core `ctx.emit`.
- Modules with no feedback loop (e.g. improv) simply emit nothing learnable.

## 5. Module system

A module is a self-contained package (e.g. `modules/french`, `modules/memdeck`) with:

- **Manifest**: id, name, version, declared event types, settings schema.
- **Server side**: `planLesson(ctx)` → lesson payload (JSON, fully self-contained for
  offline); `ingestEvents(events)` → updates module state; optional import/admin
  endpoints; optional online-only endpoints (e.g. French Q&A).
- **Client side**: a UI component set that renders its own lesson types from the
  payload and emits events. Loaded lazily and cached for offline.
- **Storage**: module tables are namespaced `mod_<id>_*`; core tables are `core_*`.
  Modules never touch each other's tables.
- Core provides: timing/streak hooks, event logging, settings, LLM client, scheduler.
- Adding a module = adding a directory and registering it; no core changes.
- **Offline vs live modules.** A module declares `offline: true` (lesson payload is
  pre-generated and cached) or `offline: false` (live: needs the server, nothing is
  pre-generated; e.g. improv). Live modules still appear in the schedule; the plan
  entry just has no payload, and the client shows "needs a connection" when offline.
- **Per-module schema:** each module declares `schemaVersion` + `createSchema(db)`;
  version tracked in `core_meta` as `module_schema:<id>`. Pre-1.0 a mismatch drops and
  recreates that module's `mod_<id>_*` tables (only with `MONOLOGUE_ALLOW_RESET=1`).
- **Module routes** are mounted at `/api/m/<id>/…`.
- **Plan:** `core_plan(day, module, lesson)` holds the next ~3 days. Today's lesson is
  never changed once generated; future days are regenerated when new feedback arrives.
  The client fetches the plan when the server's `planVersion` changes and caches it.
- Scheduling is deterministic per day: *single* → the chosen module; *random* → a
  seeded pick from enabled modules; *rotate* → by day number over the ordered
  enabled list. The user can always start any enabled module manually.

## 6. Schema & upgrade plan

- **Pre-1.0:** breaking changes are allowed, including resetting the database. A
  `core_meta` table records `schema_version` and `app_version`; on mismatch before
  1.0 the app may refuse to start with a clear message (or wipe if
  `MONOLOGUE_ALLOW_RESET=1`).
- **From 1.0:** forward-only numbered SQL migrations (`migrations/core/0001_*.sql`,
  `migrations/<module>/0001_*.sql`), applied on startup inside a transaction, with
  per-module version tracking in `core_meta`. Automatic backup copy of the DB file
  before migrating.
- Event and lesson payloads carry a `v` field; the server tolerates old client event
  versions, and clients refuse lesson payloads newer than they understand (prompting
  an app update via the service worker).
- Because user state is derived from the append-only event log, derived tables can be
  rebuilt from events instead of migrated where convenient.

## 7. AI backend

- Provider-agnostic interface (OpenAI-compatible HTTP). Initial targets: local
  Qwen via agentgateway, and GLM-5.3-flash via Ollama Cloud; keys/URLs by env.
- Model output is never trusted for hard facts (gender, lemma, definitions) when a
  deterministic source exists; it is used for phrases/clauses, Q&A, and quiz writing.
- All generation happens server-side ahead of time; the client never calls the LLM,
  except for the online-only French Q&A.
- Keep prompts/responses logged (configurable) to compare models.

## 8. Module: French reading (built: import, reader, lookups, Q&A, review quizzes)

Goal: read a French novel. Starting book: Balzac, *Le curé de Tours* (Bibebook epub, public
domain, ~24k words, 288 paragraphs of which ~253 are the story).

### 8.1 Import (done)
- Upload an `.epub` from the module's Library screen (or POST it to `/api/m/french/import`).
  Idempotent by SHA-256. Spine documents are flattened to paragraphs (inline markup, `<br>`,
  non-breaking spaces handled; headings flagged).
- Front matter is skipped (reading starts at the first heading in the opening stretch) and
  trailing download-site boilerplate is excluded.
- Tokenization uses `Intl.Segmenter('fr')`: sentences, words, elisions split (`l’abbé` →
  `l’` + `abbé`, keyed `le` + `abbé`), mid-sentence capitals keep their case (proper nouns).
  Clauses are split heuristically at `, ; : — – ) …`, folding fragments under 3 words.

### 8.2 Dictionary (done)
- English Wiktionary's French section (kaikki.org JSONL, ~590 MB, downloaded once). Only the
  forms found in imported books plus the lemmas they point to are kept (SQLite, ~2 s to build).
- Inflected forms resolve to their lemma with a form description (`mangeons` → *manger — to eat*,
  1st-person plural present indicative). Ambiguous words show up to three readings. Glosses are
  shortened for the reader. ~97% of word tokens in the sample book resolve.
- Names and old spellings that miss get a short LLM gloss, labelled "AI guess" (cached).

### 8.3 Reading lesson (done)
- Lesson = the next ~900 words (min 3 paragraphs) after the last completed paragraph, plus a
  ~700-word buffer for extra time, plus 2 earlier paragraphs of read-only context. Everything
  (tokens, glosses, translations) is in the cached payload, so it works offline.
- **Tap-to-expand:** tap a word → dictionary gloss; tap again or **More** → the clause and its
  English; again → the whole sentence; again → close. **Less** steps back. Each step is logged
  as a `lookup` event with its level (subject to the learning opt-out).
- **Progress:** *Done with this paragraph* reveals the next and marks everything before it
  completed (`progress` events are always recorded, even with learning off). Position is the
  furthest completed paragraph; the next lesson starts right after it.
- Clause/sentence English comes from the LLM, several paragraphs per call (a reasoning model's
  fixed per-call cost dominates), cached per paragraph, kept ~30 paragraphs ahead of the reader.
  A paragraph that wasn't ready can be fetched on demand while online.

### 8.4 Review quizzes (built) and still to do
- **French review** (`frenchquiz`, offline): cards from lookups (word → cloze typed answer; clause/sentence → translate-it,
  self-graded), saved tutor Q&A, French-improv corrections (type the fix) and asides. Leitner boxes (1/2/4/8/16/32 days),
  new cards capped at ~60% of a lesson. English comes from the dictionary and cached translations, so no LLM call.

### 8.5 Still to do
- Multiple-choice and English→French card styles; easy/hard tagging beyond the Leitner box.
- Multiple books, jump-back navigation beyond the shown window, vocabulary browser, audio.

## 9. Module: Memdeck / Mnemonica (built)

- Fixed 52-card Mnemonica order; **no LLM**. Procedural planning (no AI). The deck and
  question logic live in `src/shared/memdeck.ts`, shared by server and client, and are
  tested (including a physical-cut simulation for ACAAN).
- **Inputs:** card pad (A–K rank buttons + four suit buttons; either order; submits when
  both are chosen) and a number pad (0–9). A first digit 6–9 submits immediately; 1–5 wait
  for a second digit or ✓. Desktop keyboard works too (rank/suit letters, digits, Enter).
- **Lessons:** deck in order 1→52 (timed, personal best kept for clean runs); position→card
  and card→position (all 52, shuffled); mixed (104); four-of-a-kind finder (5 ranks);
  ACAAN trainer; flashcards of weak cards; and the server-planned **daily mix**.
- **Daily mix** (server, offline-cached): 24 items drawn from the 104 (52 positions × 2
  directions) by a Leitner scheduler, plus look-alikes of items you confuse, at most 10
  never-seen items, and periodic four-of-a-kind and ACAAN questions.
  - Box 0 = due now; intervals 1/2/4/8/16/32 days. A miss (or a hinted answer) drops to
    box 0. A correct answer slower than 8 s keeps the box instead of promoting it.
  - Mistakes, confusions (what you answered instead) and speed are all recorded.
- **Feedback mode (device setting):** immediate vs at the end. Immediate shows the correct
  answer and, if "make me enter the right answer" is on, requires entering it to continue.
  Both mistakes and speed feed the scheduler and the summary. Four-of-a-kind rejects wrong
  entries as you go in immediate mode.
- **ACAAN:** the spectator names card X (stack position p) and number N. The card that must
  end up on the **bottom** after the cut is the card at stack position p − N (wrapping
  1↔52). Inverse: with the card at position b on the bottom, X lands at p − b. Includes an
  explainer with a stepped worked example and up to three progressive hints per question.
- **Mistakes (immediate mode):** the correct answer is shown with a Next button, and the missed
  question is re-inserted a few places later (up to 3 tries), so it must be answered again
  without having to be typed straight away. Re-asks are excluded from the score.
- **Summary on every exit:** finishing, Quit, browser Back and the app's Finish all end in a
  summary of what was answered so far (score, time, slowest, mistakes with the correct answers,
  *Redo mistakes*).
- **Odd card out:** the stack is split into top (1–26) and bottom (27–52); one half is shown
  shuffled with one card swapped in from the other half. Tap the intruder. 5 rounds × 2 halves,
  timed; a miss demotes that card's card→position item.
- Honours the per-lesson "learn from this lesson" switch (§4.5).
- Also built: neighbour drills (card before/after, wrapping), a per-card and per-rank stats screen, short 20-question runs and a
  run-time progress graph. Possible later: reverse deck run (52→1), tuning the daily size and slow threshold from settings, audio.

## 9b. Module: Improv practice (live, no feedback loop)

- **Pure LLM, online only.** No pre-generation, no offline caching, no scoring, no
  feedback loop; nothing from it feeds other lessons. Time spent counts for the streak.
- Each session the server picks a random *flavor* and a random **focus** (define a
  character, a location, a relationship, a want, an obstacle, status, …) and asks the
  LLM for a scenario: character, location, relationship, want, one-line setup.
- The user then plays a short scene against the LLM, which acts as scene partner
  ("yes, and", stays in character, short replies, no coaching or evaluation). The
  scene is stateless server-side (the client sends the history each turn, capped).
- "New scene" re-rolls; "Finish" ends the session. **End scene & reflect** asks the LLM for what worked, one thing to try and a question
  to think about (optional, not logged). Future: user-supplied constraints.

## 9c. Lesson plans, French improv, ask-the-tutor (built)

- **Lesson plans:** a day is an ordered list of steps defined in `plans.yaml` (fixed `module` steps with an optional
  `minutes` target, or `pick: single|random|rotate` from a list that never repeats a module used earlier that day;
  optional per-weekday overrides). Validated with plain-language errors; hot-reloaded by mtime; falls back to the simple
  Settings schedule if absent or invalid. The home screen lists the steps and ticks each off when you've spent ~80% of its
  minutes (5 if unspecified) in it. Users can also build their own plan in Settings → Edit lesson plan (stored per user, overrides the file).
- **French improv** (`frenchimprov`, live): the partner speaks French at a chosen level (A2/B1/B2); every line you write
  gets language-only feedback (verdict, corrected line, short English note, error categories); on a mistake you must
  **type the corrected line** (forgiving about case/spacing/apostrophes, strict about accents; mismatched words are
  highlighted; Skip appears after 3 misses) before the partner's reply is shown. Corrections are logged for future
  quizzes (subject to the learning opt-out).
- **Ask the tutor** (French reader, online only): highlight text or use **Ask** on the word sheet; quick questions or
  free text; answers are saved with the question for quizzes.
- **Model comparison for translation:** on one 419-word paragraph `local-model` took 11 s and `glm-5.3-flash` 36 s with
  similar, aligned output (GLM needs a larger `LLM_REASONING_TOKENS`, ≥ 8000).

## 10. Non-functional

- Mobile-first UI, large tap targets, works offline after first load. Browser Back/Forward work
  (app home ↔ settings ↔ lesson ↔ module screens); desktop gets pointer cursors and hover states.
- Lesson timers (streak and per-run clocks) only advance while the tab is visible *and focused*.
- Single-container deployment, SQLite in WAL mode, safe for a periodic file backup.
- Text/English UI only. Privacy: no third-party analytics; the LLM sees only content
  needed for lesson generation.

## 11. Suggested build order

1. Skeleton: server, SQLite, PWA shell, service worker, config/env, container image.
2. Core: events + sync, timer + streak (+ freeze), settings, reminder push.
3. Module API and scheduler (single/random/rotate), lesson pre-generation + caching,
   learning-feedback opt-out, LLM client, improv module (first live module) and a
   trivial offline "free practice" module that exercises the cached path.
4. French module: epub import → tokenization/dictionary → reader with expanding
   lookups → quiz generation → online Q&A.
5. Memdeck module (also a good second test of the module API).
6. Polish, tune time budgets, cut 1.0 and switch to migrations.

## 12. Open items

- Choice of dictionary dataset and lemmatizer/segmenter for French.
- Client framework.
- Exact sync merge rules for book position across devices.
- Whether the shared-token fallback is needed.

## Multi-user (added)

No user list: the reverse proxy sets a username header (default `X-authentik-username`) and the app trusts it, creating the user's own SQLite database on first sight. Shared: LLM, plans file, dictionary. Requests and background jobs (planner, reminders) run in a per-user context (`src/server/users.ts`). `--dev` uses one default user.
