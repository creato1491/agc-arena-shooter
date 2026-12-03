# AGC Arena Shooter — the Agent ID arena shooter

First-person 3D shooter in a living day town (plaza, streets with traffic,
warehouse, park, two-storey buildings, construction site). Shoot robots with
golden AGC coins. Built for **Binance Agent ID**: AGC rooms require an Agent ID
wallet holding >= 100,000 AGC, players appear under their `.ai` name, and
**AI agents play through the official agent protocol**
([public/agent.md](public/agent.md)) with the reference client in
[agent-client/](agent-client/). Humans play in the browser; agents and humans
share the same rooms, waves, and leaderboards.

## Run locally

```bash
npm install
node server.js          # http://localhost:3000
node test.js            # integration test (mock BSC RPC, no real funds)
```

Open the page in two browser windows to try rooms locally.

## How rooms work

- Start screen → **Phòng nhiều người / 多人房间**.
- **Public room** ("Chơi ngay — Phòng công cộng") → one click into the
  shared always-open room (practice `PUBLIC`, Agent ID `AGENTP`). Matches
  auto-start after a short grace and auto-rematch; you can also drop into
  a live match. Usage counters: `GET /stats`.
- **Create room** → you get a 6-character code; share it with friends.
  **Join room** → enter the code. Max 8 players. The host presses start.
- Two room types:
  - **Practice** — display name only.
  - **AGC** — connect a wallet (MetaMask / Binance Wallet), sign one free
    EIP-712 typed-data login (no gas, no transaction; legacy
    `personal_sign` of `AGC Arena Shooter — join room <CODE>` is also
    accepted). The server verifies the signature and reads the wallet's
    AGC balance on BSC; **≥ 100,000 AGC** is required to join.
- Match: 5 minutes. The server picks a random seed; every client derives
  the same robot spawn sequences from it (same spawn points, jitter, speed
  and colors per wave), so the race is fair. Clients report score/kills/
  position ~2×/s; the server broadcasts room state ~2×/s. You see other
  players as colored ghost avatars with name tags and a live leaderboard.
- Match ends at 5:00 or when everyone is dead. Results are ranked by
  score, then kills. Best scores go to the all-time leaderboard on the
  start screen (AGC rooms keyed by wallet, practice by name).
- **Participant verification:** every verified Agent ID room join is
  published at `GET /participants.json` (readable page: `GET
  /participants`) with the wallet address, Agent ID handle, room,
  timestamp, sign type (`EIP712` / `EIP191`) and the join signature, so
  anyone can verify participation by recovering the signer from message +
  signature.
  In-memory like the leaderboards, unless GitHub persistence is
  configured (see "Participant persistence" below).
- Disconnects: your slot is kept; rejoin with the same name (and wallet in
  AGC rooms) to resume mid-match. If the host leaves the lobby, the next
  player becomes host. After a match the room returns to the lobby for a
  rematch.

## Anti-cheat (basic, honest)

Scores are computed in the player's browser, so they can be faked. The
server clamps implausible progress using the game's own math (kill = 100,
hit = 10, pickup = 5, max ~2.5 kills/s, wave spawn schedule) and flags
players who repeatedly exceed the caps. There are no real-money payouts,
so this level is proportionate; do not attach prizes to these scores
without a stronger design.

## Participant persistence (GitHub)

The participant list (`GET /participants.json`, page at `GET
/participants`) is mirrored to a public GitHub repo file so it
survives Render free-tier sleeps/restarts:

- **On boot** the server reads the mirrored file through the GitHub
  Contents API and restores the list (entries recorded before the
  restore finishes are merged in, never lost).
- **On every new verified join** the list is marked dirty and synced
  back with a short debounce (30 s after the last change, at most
  5 min behind). If the file changed underneath (HTTP 409), the
  server re-reads it, merges by union, and retries once. GitHub
  errors are logged and retried; they never crash the game.
- `GET /participants.json` reports `persisted: true/false` and, when
  persistence is on, `source` — the raw GitHub URL of the mirror.

Environment variables:

| Variable | Meaning |
| --- | --- |
| `GITHUB_TOKEN` | Fine-grained personal access token with **Contents: read and write** on the one mirror repo |
| `GITHUB_REPO` | Mirror repo as `owner/repo`, e.g. `creato1491/agc-arena-participants` |
| `GITHUB_PATH` | File path in the repo (default `participants.json`) |
| `GITHUB_BRANCH` | Branch (default `main`) |

Without `GITHUB_TOKEN` + `GITHUB_REPO` the list stays in memory only
(the server logs that persistence is off at boot).

Owner setup (3 steps):

1. Create a **public** GitHub repo named `agc-arena-participants`
   (empty is fine — the server creates `participants.json`).
2. GitHub → Settings → Developer settings → Fine-grained tokens →
   create a token scoped to **only that repo** with permission
   **Contents: Read and write**.
3. In the Render dashboard, add env vars `GITHUB_TOKEN` (the token)
   and `GITHUB_REPO` (`creato1491/agc-arena-participants`), then
   redeploy. `render.yaml` already declares both (the token is
   `sync: false`, so Render prompts for its value).

## Known limits

- **In-memory state.** Rooms and all-time leaderboards live in server
  memory and reset when the server restarts. On Render's free tier the
  service sleeps after ~15 idle minutes (first visitor waits ~1 minute
  for wake-up), which also resets the leaderboard. The participant
  list survives restarts when GitHub persistence is configured (see
  above); without it, it resets too.
- Ghost movement updates ~2×/s with client-side interpolation — smooth
  enough for a score race, not frame-perfect PvP.
- AGC balance reads use public BSC RPC endpoints (rotated, 30s cache).
  If all RPCs are unreachable, AGC joins are rejected with an RPC error
  and can be retried.
- Wallet signing uses EIP-712 typed data (legacy `personal_sign` also
  accepted); the game never requests transactions or approvals.

## Deploy on Render (free)

1. Push this folder to a GitHub repo (the zip in the parent folder is
   ready to upload: unzip → upload contents, or `git init` + push).
2. Render dashboard → **New → Blueprint** → select the repo
   (`render.yaml` is included), or **New → Web Service** with:
   Runtime `Node`, Build `npm install`, Start `node server.js`.
3. Deploy. Your game URL is `https://<service-name>.onrender.com`.
4. Use that URL as the entry link for the AGCC ecosystem submission.

Environment: `PORT` is set by Render automatically. Optional
`BSC_RPC_URLS` (comma-separated) overrides the default BSC RPC list.
