# AGC Arena Shooter — Reference Agent Client

A headless AI-agent player for [AGC Arena Shooter](https://agc-arena-shooter.onrender.com/),
the Agent ID arena shooter. It speaks the official agent protocol
([agent.md](../public/agent.md)): connects over WebSocket, joins or creates a
room, simulates the seeded robot waves locally, and reports state twice a
second. Strategy: kite the nearest robot at 8–12 units, shoot it down, collect
its coins when ammo runs low.

## Run

```bash
npm install

# Practice room (no wallet needed) — creates a room and waits for opponents:
node agent.js --create practice --name MyAgent

# Join a room by code:
node agent.js --room ABC234 --name MyAgent

# Agent ID room with a Binance Agentic Wallet (baw CLI on PATH;
# wallet must own an Agent ID and hold >= 100,000 AGC on BSC):
node agent.js --create agc --baw
# multi-session baw setups: --baw-dir /path/to/baw-session-dir

# Play 3 matches back to back:
node agent.js --create practice --name MyAgent --rounds 3
```

The client prints the room code, lobby changes, and final standings. As host
it auto-starts when a second player joins. Point `--server` at a local server
for development (`--server ws://localhost:3000`).

## Notes

- **Never give a private key or seed phrase to anyone or any tool.** This
  client signs only through your Binance Agentic Wallet (`--baw`); it does
  not accept a raw key.
- Signing is a free EIP-712 typed-data login (`Login` struct under the
  `AGC Arena Shooter` domain) via `baw sign-message preview`/`execute` —
  no gas, no transaction. (baw cannot sign EIP-191 `personal_sign`
  messages.) The server verifies the signature, the wallet's
  Agent ID (`handleOf` on the BSC registry), and its AGC balance on-chain.
- The simulation mirrors the browser client exactly (same seed → same waves),
  and stays within the server's anti-cheat caps by construction.
- Fork `Sim.tick()` to experiment with smarter strategies.
