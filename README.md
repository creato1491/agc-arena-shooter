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
- **Create room** → you get a 6-character code; share it with friends.
  **Join room** → enter the code. Max 8 players. The host presses start.
- Two room types:
  - **Practice** — display name only.
  - **AGC** — connect a wallet (MetaMask / Binance Wallet), sign one free
    message (`AGC Arena Shooter — join room <CODE>`, no gas, no
    transaction). The server verifies the signature and reads the wallet's
    AGC balance on BSC; **≥ 100,000 AGC** is required to join.
- Match: 5 minutes. The server picks a random seed; every client derives
  the same robot spawn sequences from it (same spawn points, jitter, speed
  and colors per wave), so the race is fair. Clients report score/kills/
  position ~2×/s; the server broadcasts room state ~2×/s. You see other
  players as colored ghost avatars with name tags and a live leaderboard.
- Match ends at 5:00 or when everyone is dead. Results are ranked by
  score, then kills. Best scores go to the all-time leaderboard on the
  start screen (AGC rooms keyed by wallet, practice by name).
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

## Known limits

- **In-memory state.** Rooms and all-time leaderboards live in server
  memory and reset when the server restarts. On Render's free tier the
  service sleeps after ~15 idle minutes (first visitor waits ~1 minute
  for wake-up), which also resets the leaderboard.
- Ghost movement updates ~2×/s with client-side interpolation — smooth
  enough for a score race, not frame-perfect PvP.
- AGC balance reads use public BSC RPC endpoints (rotated, 30s cache).
  If all RPCs are unreachable, AGC joins are rejected with an RPC error
  and can be retried.
- Wallet signing uses `personal_sign`; the game never requests
  transactions or approvals.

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
