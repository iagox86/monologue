# Monologue

A personal learning app: a mobile-first PWA plus a small Node server. You practice a few minutes a day, it keeps
your streak, and it remembers your mistakes and lookups so tomorrow's lessons can target them. Lessons are modules.

| Module | What it is | Needs the LLM |
|---|---|---|
| **French reading** | Read an .epub (e.g. Balzac) with tap-to-translate: word → clause → sentence. Ask the tutor about highlighted text. | yes (translations, glosses) |
| **French review** | Spaced-repetition cards made from your own lookups (cloze for words, translate-it for clauses and sentences), questions you asked the tutor, corrections from French improv and asides. | no |
| **French improv** | Improvise a scene in French; each line gets language feedback and you type the correction before continuing. `( … )` asks the tutor an aside, in English if you like. **End scene** gives a short summary of your French. | yes, live |
| **Improv (English)** | A scene partner for open-ended improv. No scoring; **End scene & reflect** gives optional coaching notes. | yes, live |
| **Memdeck** | Mnemonica stack drills: position↔card, quads, in-order, odd-card-out, ACAAN, next/previous-card drills, short 20-question runs, a progress graph of full-run times and per-card/per-rank stats, with spaced repetition on your weak cards. | no |
| **Free-form** | A timer for practice done elsewhere. | no |

Also: a daily 10-minute goal and streak (day runs 3am–3am; a freeze is earned at 30 days), a 10pm push reminder,
offline lessons (1–3 days pre-cached), multi-device sync, and per-lesson opt-out of the learning feedback loop.
The full spec is in `REQUIREMENTS.md`.

## Quick start (local)

    npm install
    cp monologue.env.example monologue.env    # fill in LLM_BASE_URL / LLM_MODEL / LLM_API_KEY (chmod 600)
    npm run build
    bin/monologue --dev                       # http://127.0.0.1:4817, one default user, DB in ./data/

`npm run dev` builds and serves in one step. Requires Node ≥ 22.13. Without an LLM configured, Memdeck and
Free-form still work; the French and improv modules report that the model is unavailable.

## Deploy

    podman build -t monologue -f Containerfile .
    podman run -d -p 4817:4817 -v monologue-data:/data --env-file monologue.env monologue

**Mount one volume at `/data`; that is all the container needs.** It keeps everything there: databases,
`plans.yaml`, imported books and the French dictionary cache. The paths are fixed inside the image;
there is nothing to configure. The only required settings are the LLM variables (and `TZ`).

The app runs as uid 1000, so `/data` must be writable by it, or the server refuses to start with a message saying so:
a named volume is fine; for a bind mount use podman's `:U` volume option (or `--userns=keep-id:uid=1000,gid=1000`), or `chown 1000:1000` the host folder with docker.

The app speaks plain HTTP and does no login of its own: put it behind a reverse proxy that authenticates people
(and gives you HTTPS, which PWAs, service workers and push require). A GitHub Actions workflow
(`.github/workflows/container.yml`) builds the image and pushes it to `ghcr.io/<owner>/<repo>` on every push to `main`.
Ready-made configs are in `deploy/`: a Podman Quadlet with auto-update (`monologue.container`) and `compose.yaml`.
Set `TZ` in the container: "10pm" and the 3am day boundary use it.

### Users
The app has no accounts or user list. Your reverse proxy authenticates people and sets a header with the
username (default `X-authentik-username`, as Authentik's proxy provider does; change it with `MONOLOGUE_USER_HEADER`).
The app trusts it: the first request from a new name creates that user, with their own database under
`<data dir>/users/<name>/` (settings, streak, books, push subscriptions, plans). The LLM gateway, `plans.yaml`
and the French dictionary are shared. A request without the header gets 401.

- Only the proxy may reach the app's port, and it must set/overwrite the header on every request, or anyone could pass as anyone.
- Users sharing one browser profile share its offline cache; use separate profiles or devices.
- `bin/monologue --dev` (or `MONOLOGUE_DEV=1`) skips the header and runs as one default user (database `MONOLOGUE_DB_PATH`);
  it listens on 127.0.0.1 unless `MONOLOGUE_HOST` is set.

## Configuration
Settings go in `monologue.env` (gitignored; `bin/monologue` loads it, or use `--env-file` with podman). Real
environment variables win over the file. Everything is listed in `monologue.env.example`; the main ones:

| Variable | Default | Purpose |
|---|---|---|
| `MONOLOGUE_PORT` / `MONOLOGUE_HOST` | 4817 / 0.0.0.0 | listen address |
| `MONOLOGUE_DB_PATH` | `./data/monologue.db` | dev mode only (the default user's DB) |
| `MONOLOGUE_DATA_DIR` | dir of the DB (`/data` in the image) | books, dictionary cache, `plans.yaml`, per-user DBs |
| `TZ` | system zone | reminder hour and day boundary |
| `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` | – | any OpenAI-compatible endpoint |
| `LLM_REASONING_TOKENS` | 12000 | extra `max_tokens` for reasoning models (0 for others) |
| `FRENCH_LLM_MODEL` | `LLM_MODEL` | model for translations/glosses |
| `MONOLOGUE_PLANS_FILE` | `<data dir>/plans.yaml` | rarely needed; just put the file in the data dir |
| `MONOLOGUE_USER_HEADER` | `x-authentik-username` | header carrying the user |
| `MONOLOGUE_VAPID_SUBJECT` | generic `mailto:` placeholder | sent to push services; don't use a real address |
| `MONOLOGUE_LOG_LEVEL` | `info` | `warn` for quiet; per-request lines only at `debug` |
| `MONOLOGUE_ALLOW_RESET=1` | off | wipe a database whose schema is out of date (pre-1.0 only) |

## Lesson plans
A day is an ordered list of lessons. Copy `plans.example.yaml` to `<data dir>/plans.yaml`:

    default:
      - module: french        # always first
        minutes: 8
      - pick: rotate          # then one of these (single | random | rotate)
        from: [memdeck, frenchimprov, improv]
    weekdays:                 # optional overrides: mon … sun
      sat:
        - module: memdeck

Edits are picked up within a minute; mistakes show in Settings and the simple Settings schedule applies meanwhile.

You can also build your own plan in the app: **Settings → Edit lesson plan…** (steps, minutes, per-weekday overrides). It is stored per user and takes priority over `plans.yaml`; there's a button to go back to the file.

## French reading
1. Open the French module → **Library** → **Import a book**. `.epub` and unencrypted `.mobi` work (DRM-protected books don't; for exotic MOBI variants convert with Calibre first). Or `curl -X POST -H 'content-type: application/epub+zip' --data-binary @book.epub http://HOST:4817/api/m/french/import`).
2. The server prepares the book in the background (the Library shows progress): it downloads a Wiktionary-derived
   French dictionary once (~590 MB, cached in `<data dir>/french/`, trimmed to your books' words) and translates
   ahead as you read.
3. Reload; the lesson is the next ~900 words. Tap a word, tap again (or **More**) for the clause, then the sentence.

## Development
    npm test               # unit tests (node --test, runs .ts directly)
    npm run typecheck

Layout and conventions for contributors (human or AI) are in `AGENT.md`. To add a lesson module, see "Adding a module" there.

Pre-1.0 there are no database migrations: on a schema change set `MONOLOGUE_ALLOW_RESET=1` once to wipe the DB.

## License
MIT, see `LICENSE`. The French dictionary the app downloads at runtime (Wiktionary via kaikki.org) is CC BY-SA and is not part of this repo.
