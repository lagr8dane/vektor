# Vektor

Progressively enhanced Rally-style arcade games in plain HTML, CSS, and JavaScript. No build step.

- **Hub** — `/` (`index.html`) — links to V1–V6 games
- **V1** — baseline Rally — `/v1/` — difficulty (CADET / PILOT / ACE), idle title screen, mobile control bar
- **V2** — match play (best of 5 games, first to 7 per game), seven color themes, Web Audio sounds — `/v2/` — same difficulty + idle flow as V1
- **V4** — Debris — `/v4/` — 800×600 canvas, schemes, hunters, high score (`localStorage`), mobile/desktop controls per spec
- **V6** — Dots — `/dots/` — dots and boxes; vs CPU, hotseat 2P, or invite-link multiplayer

Deploy on Vercel with framework **Other**, no build command, output directory **root**.

Invite multiplayer needs `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (see root README).

Palette and structure follow the project brief; audio is synthesized with the Web Audio API (no audio files).
