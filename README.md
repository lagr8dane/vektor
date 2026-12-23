# Vektor

Progressively enhanced Rally-style arcade games in plain HTML, CSS, and JavaScript. No build step.

- **Hub** — `/` (`index.html`) — links to V1–V6 games
- **V1** — baseline Rally — `/v1/` — difficulty (CADET / PILOT / ACE), idle title screen, mobile control bar
- **V2** — match play (best of 5 games, first to 7 per game), seven color themes, Web Audio sounds — `/v2/` — same difficulty + idle flow as V1
- **V4** — Debris — `/v4/` — 800×600 canvas, schemes, hunters, high score (`localStorage`), mobile/desktop controls per spec
- **V6** — Dots — `/vektor/dots/` — dots and boxes; vs CPU (easy/medium/hard), hotseat 2P, or invite-link multiplayer (`/api/dots-room`)

Deploy on Vercel with framework **Other**, no build command, output directory **root**.

Invite multiplayer for Dots uses Upstash Redis via Vercel Marketplace (`KV_REST_API_URL`, `KV_REST_API_TOKEN`). Local vs-CPU / hotseat works without them.

Palette and structure follow the project brief; audio is synthesized with the Web Audio API (no audio files).

## API guards

`/api/phalanx-agent` (a paid model call) and `/api/dots-room` only answer requests from the site's own origins, cap the request size, and rate limit each caller. The origin check is a speed bump, not authentication; the limits are what bound cost. Counters live in the same Upstash Redis as the Dots rooms. Without Redis, the Phalanx limits fall back to memory inside each function instance, which is weaker.

Optional environment variables (defaults are in the header of each file under `api/`):

- `ALLOWED_ORIGINS` — comma-separated origins allowed to call the API. Default: `https://atorgames.com,https://www.atorgames.com`. The host that serves the request is always allowed, so preview deployments work.
- `PHALANX_RATE_PER_MIN`, `PHALANX_RATE_PER_DAY`, `PHALANX_DAILY_BUDGET`, `PHALANX_MAX_BODY_BYTES`
- `DOTS_CHAT_PER_10S`, `DOTS_CHAT_PER_MIN`, `DOTS_MOVES_PER_MIN`, `DOTS_JOINS_PER_MIN`, `DOTS_ROOMS_PER_HOUR`, `DOTS_ROOMS_PER_DAY`, `DOTS_READS_PER_MIN`, `DOTS_CHAT_MAX_CHARS`, `DOTS_MAX_BODY_BYTES`

Tests (no network, no dependencies): `node --test tests/api.test.js`
