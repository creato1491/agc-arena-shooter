'use strict';
/*
 * AGC Arena Shooter — multiplayer score-race server.
 *
 * Serves the game client (public/index.html) and hosts WebSocket rooms.
 * Two room types:
 *   - practice: display name only (humans and agents welcome).
 *   - agc ("Agent ID rooms"): the game is built for Binance Agent ID.
 *     Player must prove wallet ownership by signing a free message
 *     (EIP-712 typed data, or legacy EIP-191 personal_sign — no gas,
 *     no transaction), the wallet must own an
 *     Agent ID (handleOf on the Agent ID registry returns a non-empty
 *     .ai handle — checked server-side), AND hold >= 100,000 AGC on BSC.
 *     The player's display name in AGC rooms is their Agent ID handle
 *     (e.g. "creato.ai"). AI agents play through the same protocol —
 *     see public/agent.md and agent-client/.
 *   - public rooms (codes PUBLIC / AGENTP): always-open shared rooms.
 *     Anyone joins with {t:'public'} — no code needed. Matches auto-start
 *     after a short grace (even solo) and auto-rematch; new players may
 *     drop into a live match. Usage counters at GET /stats.
 *
 * Verified Agent ID room joins are published for participation auditing:
 * GET /participants.json (and a readable page at GET /participants) list
 * each join's address, Agent ID handle, room, timestamp, sign type and
 * the join signature, so anyone can verify participation by recovering
 * the signer from the message + signature.
 *
 * Matches are score races: the server picks a seed, every client derives the
 * same robot spawn sequences from it, clients report score/kills/position
 * ~2x/s, the server clamps implausible progress and broadcasts room state.
 *
 * All state (rooms + all-time leaderboards) is in memory. On Render's free
 * tier the service sleeps after ~15 idle minutes; leaderboards reset on
 * restart. That is an accepted v1 limitation (documented in README). The
 * participant list is the exception: when GITHUB_TOKEN + GITHUB_REPO are
 * set it is mirrored to a public GitHub repo file and restored on boot
 * (see "Participant persistence" below).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

let ethers = null;
try {
  ethers = require('ethers');
} catch (e) {
  console.warn('[server] ethers unavailable, signature verification disabled:', e.message);
}

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const AGC_TOKEN = '0x63dea5aCdbE1F27c968907D08610A5f0A0284bA6';
const AGENT_REGISTRY = '0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F'; // Binance Agent ID registry (BSC)
const GATE_WEI = 100000n * 10n ** 18n;
const BSC_RPCS = process.env.BSC_RPC_URLS
  ? process.env.BSC_RPC_URLS.split(',').map((s) => s.trim()).filter(Boolean)
  : [
    'https://bsc-dataseed.binance.org',
    'https://bsc-dataseed1.binance.org',
    'https://bsc-dataseed2.binance.org',
    'https://bsc.publicnode.com',
    'https://bsc-rpc.publicnode.com',
  ];

const MAX_PLAYERS = 8;
// Public rooms: always-open shared rooms anyone can drop into without a
// code. Matches auto-start (and auto-rematch) so a lone visitor still plays.
const PUBLIC_CODES = { practice: 'PUBLIC', agc: 'AGENTP' };
const PUBLIC_AUTO_START_MS = process.env.PUBLIC_AUTO_START_MS ? parseInt(process.env.PUBLIC_AUTO_START_MS, 10) : 12000;
const PUBLIC_REMATCH_MS = process.env.PUBLIC_REMATCH_MS ? parseInt(process.env.PUBLIC_REMATCH_MS, 10) : 20000;
const MATCH_MS = process.env.MATCH_MS ? parseInt(process.env.MATCH_MS, 10) : 5 * 60 * 1000;
const COUNTDOWN_MS = 3000;
const TICK_MS = 500;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const ROOM_EMPTY_TTL_MS = 60 * 1000;
const LOBBY_IDLE_TTL_MS = 30 * 60 * 1000;
const RESERVE_TTL_MS = 120 * 1000;
const DISCONNECT_DEATH_GRACE_MS = 15 * 1000;
const BALANCE_CACHE_MS = 30 * 1000;

/* ------------------------------------------------------------------ */
/* Static HTTP                                                         */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

const httpServer = http.createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (url === '/leaderboard') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(leaderboardPayload()));
    return;
  }
  if (url === '/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(statsPayload()));
    return;
  }
  if (url === '/participants.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(participantsPayload()));
    return;
  }
  if (url === '/participants') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(participantsPage());
    return;
  }
  if (url === '/prizes.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(await prizesPayload()));
    return;
  }
  if (url === '/prizes') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(await prizesPage());
    return;
  }
  const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

/* ------------------------------------------------------------------ */
/* Game-balance constants (mirrored from the client)                   */
/*   kill = +100 score, non-kill hit = +10, coin pickup = +5 (x3/kill) */
/*   fire cooldown 170ms -> max ~5.9 shots/s, 3 hits per kill          */
/*   wave w spawns 3+2w robots, staggered 0.65s, 2.2s between waves    */
/* ------------------------------------------------------------------ */

const MAX_KILLS_PER_SEC = 2.5; // brief-mandated cap (game max is ~1.96/s)
const MAX_SCORE_PER_KILL = 135; // 2 hits*10 + kill 100 + 3 pickups*5

function maxSpawnedBy(elapsedSec) {
  // Upper bound on robots spawned by time t under fastest possible play.
  let spawned = 0;
  let waveStart = 0;
  for (let wave = 1; wave <= 80; wave++) {
    const n = 3 + wave * 2;
    if (waveStart > elapsedSec) break;
    for (let k = 0; k < n; k++) {
      if (waveStart + k * 0.65 <= elapsedSec) spawned++;
      else break;
    }
    const clearDur = Math.max(n / MAX_KILLS_PER_SEC, (n - 1) * 0.65 + 1 / MAX_KILLS_PER_SEC);
    waveStart += clearDur + 2.2;
  }
  return spawned;
}

function clampProgress(player, room, now) {
  const elapsed = Math.max(0, (now - room.startAt) / 1000);
  const spawnedCap = maxSpawnedBy(elapsed);
  const killsCap = Math.min(Math.floor(MAX_KILLS_PER_SEC * elapsed) + 2, spawnedCap);
  let clamped = false;
  if (player.kills > killsCap) { player.kills = killsCap; clamped = true; }
  if (player.kills < 0) { player.kills = 0; clamped = true; }
  const scoreCap = player.kills * MAX_SCORE_PER_KILL + spawnedCap * 20 + 50;
  if (player.score > scoreCap) { player.score = scoreCap; clamped = true; }
  if (player.score < 0) { player.score = 0; clamped = true; }
  if (clamped) player.clampCount++;
  player.flagged = player.clampCount >= 5;
}

/* ------------------------------------------------------------------ */
/* Prize round (server-validated AGC-room results)                     */
/*   Round 1 runs 15 days (env-configurable). Only AGC-room matches    */
/*   count, and only results that pass server-side validation against  */
/*   the seeded wave schedule + scoring formula:                       */
/*     score = kills*100 + non-kill hits*10 + coin pickups*5           */
/*     per kill max = 2 hits*10 + 100 + 3 pickups*5 = 135              */
/*     wave w spawns 3+2w robots, staggered 0.65s, 2.2s between waves  */
/*   A result is rejected (console log only) when the match lasted     */
/*   < PRIZE_MIN_DURATION_SEC (default 240s — full matches only),      */
/*   kills exceed robots spawned (or the kill-rate cap), the reported  */
/*   score exceeds the maximum achievable score, or any reported       */
/*   state had to be clamped (implausible report). Standings take      */
/*   each address's best valid score in the round window; ties go to   */
/*   the earlier result. Prizes are paid by the organizer after        */
/*   review; the published winners list (winners.json in the           */
/*   participants GitHub repo) is merged into /prizes.json.            */
/* ------------------------------------------------------------------ */

const PRIZE_TABLE = [1000000, 500000, 300000, 100000, 100000, 100000, 100000, 100000, 100000, 100000];
const PRIZE_TOTAL = PRIZE_TABLE.reduce((a, b) => a + b, 0);
const PRIZE_ROUND_NUMBER = 1;
const PRIZE_ROUND_START_MS = (() => {
  const t = Date.parse(process.env.PRIZE_ROUND_START || '2026-12-04T00:00:00+07:00');
  return Number.isFinite(t) ? t : Date.parse('2026-12-04T00:00:00+07:00');
})();
const PRIZE_ROUND_DAYS = process.env.PRIZE_ROUND_DAYS ? parseInt(process.env.PRIZE_ROUND_DAYS, 10) : 15;
const PRIZE_ROUND_END_MS = PRIZE_ROUND_START_MS + PRIZE_ROUND_DAYS * 24 * 60 * 60 * 1000;
const PRIZE_MIN_DURATION_SEC = process.env.PRIZE_MIN_DURATION_SEC !== undefined
  ? parseFloat(process.env.PRIZE_MIN_DURATION_SEC) : 240;
// Organizer agents play for fun and are not eligible for prizes:
// their results are recorded and shown in the standings with
// organizer:true and prize 0, and prize ranks 1-10 are assigned
// only among non-organizer addresses (prizes pass down).
const ORGANIZER_ADDRESSES = new Set(
  (process.env.ORGANIZER_ADDRESSES
    || '0xA7afd4436b950C225Ee83df4FA6868a355E6Fbdb,0xD763cDd90cd3AD48E63603859946508C6e81c1D1')
    .split(',').map((a) => a.trim().toLowerCase()).filter(Boolean));
const RESULTS_MAX = 10000;

const prizeResults = []; // newest first
const prizeResultKeys = new Set();

function prizeResultKey(r) {
  return String(r.matchId) + '|' + String(r.address).toLowerCase();
}

function normalizeResult(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(raw.address)) return null;
  const score = Number(raw.score);
  const kills = Number(raw.kills);
  if (!Number.isFinite(score) || !Number.isFinite(kills)) return null;
  return {
    address: raw.address.toLowerCase(),
    handle: typeof raw.handle === 'string' ? raw.handle : null,
    score: Math.floor(score),
    kills: Math.floor(kills),
    waves: Number.isFinite(Number(raw.waves)) ? Math.floor(Number(raw.waves)) : 0,
    matchId: typeof raw.matchId === 'string' ? raw.matchId : '',
    roomCode: typeof raw.roomCode === 'string' ? raw.roomCode : '',
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : new Date(0).toISOString(),
  };
}

function mergeResults(incoming) {
  let added = 0;
  for (const raw of incoming || []) {
    const r = normalizeResult(raw);
    if (!r) continue;
    const key = prizeResultKey(r);
    if (prizeResultKeys.has(key)) continue;
    prizeResultKeys.add(key);
    prizeResults.push(r);
    added++;
  }
  if (added > 0) {
    prizeResults.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
    while (prizeResults.length > RESULTS_MAX) {
      const dropped = prizeResults.pop();
      prizeResultKeys.delete(prizeResultKey(dropped));
    }
  }
  return added;
}

// Highest wave that can have started by elapsedSec under fastest play
// (same schedule as maxSpawnedBy).
function wavesStartedBy(elapsedSec) {
  let started = 0;
  let waveStart = 0;
  for (let wave = 1; wave <= 80; wave++) {
    if (waveStart > elapsedSec) break;
    started = wave;
    const n = 3 + wave * 2;
    const clearDur = Math.max(n / MAX_KILLS_PER_SEC, (n - 1) * 0.65 + 1 / MAX_KILLS_PER_SEC);
    waveStart += clearDur + 2.2;
  }
  return started;
}

// Wave reached implied by a kill count alone: cumulative robots through
// wave w = sum_{i=1..w} (3+2i) = w^2 + 4w.
function wavesFromKills(kills) {
  let w = 0;
  while ((w + 1) * (w + 1) + 4 * (w + 1) <= kills) w++;
  return kills > 0 ? Math.max(1, w) : 0;
}

// Returns null when the result is valid, else a rejection reason.
function prizeRejection(player, room, finishAt) {
  const durationSec = Math.max(0, (finishAt - room.startAt) / 1000);
  if (durationSec < PRIZE_MIN_DURATION_SEC) return 'short_match';
  // Per-player bounds use the time this player was actually in the
  // match (mid-match joiners in public rooms start their own wave
  // schedule at join time).
  const personalSec = Math.max(0, (finishAt - (player.matchJoinedAt || room.startAt)) / 1000);
  const spawned = maxSpawnedBy(personalSec);
  const rawKills = Math.max(player.kills, player.maxRawKills || 0);
  const rawScore = Math.max(player.score, player.maxRawScore || 0);
  if (rawKills > spawned) return 'kills_exceed_spawned';
  if (rawKills > Math.floor(MAX_KILLS_PER_SEC * personalSec) + 2) return 'kill_rate_exceeded';
  const maxScore = player.kills * MAX_SCORE_PER_KILL
    + Math.max(0, spawned - player.kills) * 20 + 50;
  if (rawScore > maxScore) return 'score_exceeds_max';
  if (player.clampCount > 0) return 'clamped_report';
  return null;
}

function recordPrizeResults(room, finishAt) {
  if (room.type !== 'agc') return;
  for (const p of room.players.values()) {
    if (!p.addr || !p.playedMatch) continue; // lobby-only / disconnected non-players don't count
    const personalSec = Math.max(0, (finishAt - (p.matchJoinedAt || room.startAt)) / 1000);
    const waveCap = wavesStartedBy(personalSec);
    const reason = prizeRejection(p, room, finishAt);
    if (reason) {
      console.log('[prizes] rejected result ' + p.addr + ' room ' + room.code
        + ' score=' + p.score + ' kills=' + p.kills + ': ' + reason);
      continue;
    }
    const waves = p.wave > 0 ? Math.min(p.wave, waveCap) : wavesFromKills(p.kills);
    const entry = {
      address: p.addr,
      handle: p.agent || null,
      score: p.score,
      kills: p.kills,
      waves,
      matchId: room.matchId || (room.code + '-' + room.seed + '-' + room.startAt),
      roomCode: room.code,
      timestamp: new Date(finishAt).toISOString(),
    };
    const key = prizeResultKey(entry);
    if (prizeResultKeys.has(key)) continue;
    prizeResultKeys.add(key);
    prizeResults.unshift(entry);
    while (prizeResults.length > RESULTS_MAX) {
      const dropped = prizeResults.pop();
      prizeResultKeys.delete(prizeResultKey(dropped));
    }
    console.log('[prizes] recorded ' + entry.handle + ' (' + entry.address + ') score='
      + entry.score + ' kills=' + entry.kills + ' waves=' + entry.waves + ' room ' + room.code);
    markResultsDirty();
  }
}

function prizeStandings() {
  const best = new Map(); // addr -> {address, handle, bestScore, kills, ts}
  for (const r of prizeResults) {
    const t = Date.parse(r.timestamp);
    if (!Number.isFinite(t) || t < PRIZE_ROUND_START_MS || t >= PRIZE_ROUND_END_MS) continue;
    const prev = best.get(r.address);
    if (!prev || r.score > prev.bestScore || (r.score === prev.bestScore && t < prev.ts)) {
      best.set(r.address, {
        address: r.address, handle: r.handle, bestScore: r.score, kills: r.kills, ts: t,
      });
    }
  }
  const sorted = [...best.values()]
    .sort((a, b) => b.bestScore - a.bestScore || a.ts - b.ts);
  // Prize ranks 1-10 are assigned only among eligible (non-organizer)
  // addresses. Organizers keep their score position in the list with
  // prize 0 so players can see them, but they never take a prize
  // slot. Display: the top 10 eligible plus every organizer ranked
  // at or above the 10th eligible player, capped at 15 entries
  // (lowest organizers are dropped first so eligible winners are
  // never hidden).
  const isOrg = (r) => ORGANIZER_ADDRESSES.has(r.address.toLowerCase());
  const eligibleTop = sorted.filter((r) => !isOrg(r)).slice(0, PRIZE_TABLE.length);
  const eligibleSet = new Set(eligibleTop.map((r) => r.address));
  const cutoff = eligibleTop.length
    ? sorted.indexOf(eligibleTop[eligibleTop.length - 1]) : sorted.length - 1;
  let display = sorted.slice(0, cutoff + 1)
    .filter((r) => eligibleSet.has(r.address) || isOrg(r));
  if (display.length > 15) {
    const orgs = display.filter(isOrg);
    const keepOrgs = new Set(orgs.slice(0, 15 - eligibleTop.length).map((r) => r.address));
    display = display.filter((r) => !isOrg(r) || keepOrgs.has(r.address));
  }
  let eligibleRank = 0;
  const standings = display.map((r) => {
    const organizer = isOrg(r);
    if (!organizer) eligibleRank++;
    return {
      rank: sorted.indexOf(r) + 1,
      address: r.address,
      handle: r.handle,
      bestScore: r.bestScore,
      kills: r.kills,
      timestamp: new Date(r.ts).toISOString(),
      prize: organizer ? 0 : PRIZE_TABLE[eligibleRank - 1],
      organizer,
    };
  });
  return { standings, participants: best.size };
}

// Winners list published by the organizer after payout (winners.json in
// the participants GitHub repo). Fetched with a 60s cache; any failure
// yields null — never an error response.
const WINNERS_CACHE_MS = 60 * 1000;
let winnersCache = { at: 0, data: null };

function winnersUrl() {
  if (process.env.WINNERS_URL) return process.env.WINNERS_URL;
  if (!ghEnabled) return null;
  const dir = GH_PATH.includes('/') ? GH_PATH.slice(0, GH_PATH.lastIndexOf('/') + 1) : '';
  return ghRawUrlFor(dir + 'winners.json');
}

async function getWinners() {
  const url = winnersUrl();
  if (!url) return null;
  const now = Date.now();
  if (now - winnersCache.at < WINNERS_CACHE_MS) return winnersCache.data;
  let data = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'agc-arena-shooter' } });
    clearTimeout(timer);
    if (res.ok) {
      const json = await res.json();
      if (json && typeof json === 'object') data = json;
    }
  } catch (e) { /* winners not published yet / fetch failed */ }
  winnersCache = { at: now, data };
  return data;
}

async function prizesPayload() {
  const { standings, participants: count } = prizeStandings();
  return {
    round: {
      number: PRIZE_ROUND_NUMBER,
      start: new Date(PRIZE_ROUND_START_MS).toISOString(),
      end: new Date(PRIZE_ROUND_END_MS).toISOString(),
      prizeTable: PRIZE_TABLE,
      totalPrize: PRIZE_TOTAL,
    },
    standings,
    participants: count,
    winners: await getWinners(),
  };
}

async function prizesPage() {
  const data = await prizesPayload();
  const fmtDate = (iso) => escHtml(iso.slice(0, 10));
  const prizeRows = PRIZE_TABLE.map((p, i) => '<tr><td>' + (i + 1) + '</td><td>'
    + p.toLocaleString('en-US') + ' AGC</td></tr>').join('\n');
  const standRows = data.standings.map((s) => '<tr><td>' + s.rank + '</td>'
    + '<td>' + escHtml(s.handle || '') + (s.organizer ? ' (organizer)' : '') + '</td>'
    + '<td class="mono">' + escHtml(s.address) + '</td>'
    + '<td>' + s.bestScore + '</td><td>' + s.kills + '</td>'
    + '<td>' + escHtml(s.timestamp) + '</td>'
    + '<td>' + (s.organizer ? '0 AGC (not eligible)' : s.prize.toLocaleString('en-US') + ' AGC') + '</td></tr>').join('\n');
  let winnersHtml = '';
  const w = data.winners;
  if (w && Array.isArray(w.winners) && w.winners.length) {
    const wRows = w.winners.map((x) => {
      const hash = x.txHash || x.tx || '';
      const txCell = /^0x[0-9a-fA-F]{64}$/.test(hash)
        ? '<a href="https://bscscan.com/tx/' + escHtml(hash) + '">' + escHtml(hash.slice(0, 10)) + '…</a>'
        : escHtml(hash);
      return '<tr><td>' + escHtml(x.rank != null ? x.rank : '') + '</td>'
        + '<td>' + escHtml(x.handle || '') + '</td>'
        + '<td class="mono">' + escHtml(x.address || '') + '</td>'
        + '<td>' + escHtml(x.prize != null ? Number(x.prize).toLocaleString('en-US') + ' AGC' : '') + '</td>'
        + '<td class="mono">' + txCell + '</td></tr>';
    }).join('\n');
    winnersHtml = '<h2>Winners — prizes paid</h2>'
      + '<table><thead><tr><th>Rank</th><th>Agent ID</th><th>Address</th><th>Prize</th><th>Payout tx</th></tr></thead>'
      + '<tbody>' + wRows + '</tbody></table>';
  }
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>AGC Arena Shooter — Prize Round ' + PRIZE_ROUND_NUMBER + '</title>'
    + '<style>body{font-family:system-ui,sans-serif;background:#0e1622;color:#e8eef4;margin:24px;line-height:1.5}'
    + 'a{color:#f5c542}table{border-collapse:collapse;width:100%;font-size:13px;margin:8px 0 18px}'
    + 'th,td{border:1px solid #2a3a4d;padding:6px 8px;text-align:left;vertical-align:top}'
    + 'th{background:#16233a}.mono{font-family:ui-monospace,monospace;word-break:break-all}'
    + '.note{max-width:900px;color:#b9c6d4}h1{font-size:22px}h2{font-size:17px}</style></head><body>'
    + '<h1>AGC Arena Shooter — Prize Round ' + PRIZE_ROUND_NUMBER + '</h1>'
    + '<p class="note">Vòng giải ' + PRIZE_ROUND_NUMBER + ' / Prize round ' + PRIZE_ROUND_NUMBER
    + ': <b>' + fmtDate(data.round.start) + ' → ' + fmtDate(data.round.end) + '</b> (UTC dates; round runs '
    + PRIZE_ROUND_DAYS + ' days). Total prize pool: <b>' + PRIZE_TOTAL.toLocaleString('en-US') + ' AGC</b>.</p>'
    + '<h2>Prize table</h2>'
    + '<table><thead><tr><th>Rank</th><th>Prize</th></tr></thead><tbody>' + prizeRows + '</tbody></table>'
    + '<h2>Live standings (top 10)</h2>'
    + '<p class="note">Players with a valid result this round: ' + data.participants + '. '
    + 'Standings take each Agent ID wallet\'s best single-match score in an Agent ID room; '
    + 'ties go to the earlier result. Results are validated by the server against the seeded '
    + 'wave schedule and scoring formula (kills cannot exceed robots spawned; score cannot '
    + 'exceed the maximum achievable; only full matches of at least '
    + Math.round(PRIZE_MIN_DURATION_SEC) + ' seconds count; implausible reports are rejected). '
    + 'Practice rooms never count. One prize per Agent ID wallet. '
    + 'Organizer agents (creato.ai, luonghoa9x.ai) play for fun and are not eligible '
    + 'for prizes; prizes pass to the next eligible players. '
    + 'Prizes are paid in AGC to the winning wallets within 24 hours after the round ends, '
    + 'after organizer review; payout transaction hashes are published here. '
    + 'Machine-readable standings: <a href="/prizes.json">/prizes.json</a>.</p>'
    + '<table><thead><tr><th>Rank</th><th>Agent ID</th><th>Address</th><th>Best score</th><th>Kills</th><th>Time (UTC)</th><th>Prize if round ended now</th></tr></thead>'
    + '<tbody>' + (standRows || '<tr><td colspan="7">No valid Agent ID room results yet this round.</td></tr>') + '</tbody></table>'
    + winnersHtml
    + '<p class="note"><a href="/">← Back to the game</a> · <a href="/participants">Participant verification list</a></p>'
    + '</body></html>';
}

/* ------------------------------------------------------------------ */
/* AGC gate: signature + balance                                       */
/* ------------------------------------------------------------------ */

const balanceCache = new Map(); // addr -> {wei, at}

async function readAgcBalance(addr) {
  const key = addr.toLowerCase();
  const hit = balanceCache.get(key);
  if (hit && Date.now() - hit.at < BALANCE_CACHE_MS) return hit.wei;
  const data = '0x70a08231' + key.slice(2).padStart(64, '0');
  let lastErr = null;
  for (const rpc of BSC_RPCS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const resp = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: AGC_TOKEN, data }, 'latest'] }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const json = await resp.json();
      if (json && typeof json.result === 'string' && json.result.startsWith('0x')) {
        const wei = BigInt(json.result);
        balanceCache.set(key, { wei, at: Date.now() });
        return wei;
      }
      lastErr = new Error('bad rpc result');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('rpc failed');
}

const handleCache = new Map(); // addr -> {handle, at}
const HANDLE_CACHE_MS = 5 * 60 * 1000;

function decodeAbiString(hex) {
  // ABI-encoded string: 32B offset, 32B length, UTF-8 bytes.
  if (typeof hex !== 'string' || !hex.startsWith('0x') || hex.length < 130) return '';
  const body = hex.slice(2);
  const len = parseInt(body.slice(64, 128), 16);
  if (!Number.isFinite(len) || len <= 0 || len > 128) return '';
  const bytesHex = body.slice(128, 128 + len * 2);
  if (bytesHex.length < len * 2) return '';
  try { return Buffer.from(bytesHex, 'hex').toString('utf8'); } catch (e) { return ''; }
}

async function readAgentHandle(addr) {
  // Returns the Agent ID handle without ".ai" (e.g. "creato"), or '' if none.
  const key = addr.toLowerCase();
  const hit = handleCache.get(key);
  if (hit && Date.now() - hit.at < HANDLE_CACHE_MS) return hit.handle;
  const data = '0xc50a1514' + key.slice(2).padStart(64, '0'); // handleOf(address)
  let lastErr = null;
  for (const rpc of BSC_RPCS) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4000);
      const resp = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: AGENT_REGISTRY, data }, 'latest'] }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const json = await resp.json();
      if (json && typeof json.result === 'string' && json.result.startsWith('0x')) {
        const handle = decodeAbiString(json.result).trim();
        handleCache.set(key, { handle, at: Date.now() });
        return handle;
      }
      lastErr = new Error('bad rpc result');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('rpc failed');
}

function signMessageFor(code) {
  return `AGC Arena Shooter — join room ${code}`;
}

/* EIP-712 typed-data login (primary path; Binance Agentic Wallet cannot
 * sign EIP-191 personal_sign messages, so baw agents sign typed data).
 * The server verifies against these canonical values only — a signature
 * over any other domain/types/statement simply fails recovery. */
const EIP712_DOMAIN = { name: 'AGC Arena Shooter', version: '1', chainId: 56 };
const EIP712_DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
];
const EIP712_LOGIN_TYPE = [
  { name: 'wallet', type: 'address' },
  { name: 'room', type: 'string' },
  { name: 'statement', type: 'string' },
  { name: 'issuedAt', type: 'uint64' },
];
const EIP712_MAX_AGE_SEC = 600;

function eip712StatementFor(code) {
  return `Join AGC Arena Shooter room ${code}. This only proves I own this wallet. No transaction, no fee, no approval.`;
}

// Validates a client-supplied typedData object and recovers the signer.
// Returns {recovered, recordMessage} or null when anything is off.
function verifyTypedJoin(addr, sig, code, typedData) {
  if (!typedData || typeof typedData !== 'object' || Array.isArray(typedData)) return null;
  const domain = typedData.domain;
  if (!domain || typeof domain !== 'object') return null;
  if (domain.name !== EIP712_DOMAIN.name || domain.version !== EIP712_DOMAIN.version) return null;
  if (Number(domain.chainId) !== EIP712_DOMAIN.chainId) return null;
  if (typedData.primaryType !== undefined && typedData.primaryType !== 'Login') return null;
  const loginType = typedData.types && typedData.types.Login;
  if (JSON.stringify(loginType) !== JSON.stringify(EIP712_LOGIN_TYPE)) return null;
  const m = typedData.message;
  if (!m || typeof m !== 'object') return null;
  if (typeof m.wallet !== 'string' || m.wallet.toLowerCase() !== addr.toLowerCase()) return null;
  if (m.room !== code) return null;
  if (m.statement !== eip712StatementFor(code)) return null;
  const issuedAt = Number(m.issuedAt);
  if (!Number.isFinite(issuedAt)) return null;
  if (Math.abs(Math.floor(Date.now() / 1000) - issuedAt) > EIP712_MAX_AGE_SEC) return null;
  const message = { wallet: m.wallet, room: m.room, statement: m.statement, issuedAt };
  let recovered;
  try {
    recovered = ethers.verifyTypedData(EIP712_DOMAIN, { Login: EIP712_LOGIN_TYPE }, message, sig);
  } catch (e) {
    return null;
  }
  if (!recovered || recovered.toLowerCase() !== addr.toLowerCase()) return null;
  // Canonical reconstruction (incl. EIP712Domain type) so verifiers can
  // reproduce the check with standard eth_signTypedData_v4 tooling.
  const recordMessage = JSON.stringify({
    types: { EIP712Domain: EIP712_DOMAIN_TYPE, Login: EIP712_LOGIN_TYPE },
    primaryType: 'Login',
    domain: EIP712_DOMAIN,
    message,
  });
  return { recovered, recordMessage };
}

async function verifyAgcJoin(addr, sig, code, typedData) {
  // Returns {ok:true, balanceWei, agent, signType, recordMessage} or
  // {ok:false, reason, balanceWei?}
  // Gate order: signature -> Agent ID ownership -> AGC balance.
  // Signature: EIP-712 typed data when the join carries `typedData`,
  // otherwise the legacy EIP-191 personal_sign message.
  if (!addr || !/^0x[0-9a-fA-F]{40}$/.test(addr)) return { ok: false, reason: 'bad_address' };
  let sigVerified = false;
  let signType = 'EIP191';
  let recordMessage = signMessageFor(code);
  if (ethers) {
    if (!sig || typeof sig !== 'string') return { ok: false, reason: 'missing_signature' };
    if (typedData !== undefined && typedData !== null) {
      const tv = verifyTypedJoin(addr, sig, code, typedData);
      if (!tv) return { ok: false, reason: 'bad_signature' };
      signType = 'EIP712';
      recordMessage = tv.recordMessage;
    } else {
      let recovered;
      try {
        recovered = ethers.verifyMessage(signMessageFor(code), sig);
      } catch (e) {
        return { ok: false, reason: 'bad_signature' };
      }
      if (!recovered || recovered.toLowerCase() !== addr.toLowerCase()) {
        return { ok: false, reason: 'bad_signature' };
      }
    }
    sigVerified = true;
  }
  let handle;
  try {
    handle = await readAgentHandle(addr);
  } catch (e) {
    return { ok: false, reason: 'rpc_error' };
  }
  if (!handle) return { ok: false, reason: 'no_agent_id' };
  let wei;
  try {
    wei = await readAgcBalance(addr);
  } catch (e) {
    return { ok: false, reason: 'rpc_error' };
  }
  if (wei < GATE_WEI) return { ok: false, reason: 'low_balance', balanceWei: wei.toString(), agent: handle + '.ai' };
  return { ok: true, balanceWei: wei.toString(), sigVerified, signType, recordMessage, agent: handle + '.ai' };
}

/* ------------------------------------------------------------------ */
/* Rooms                                                               */
/* ------------------------------------------------------------------ */

const rooms = new Map(); // code -> room
const reservations = new Map(); // code -> {connId, expiresAt}

function newCode() {
  for (let tries = 0; tries < 50; tries++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(code) && !reservations.has(code)) return code;
  }
  return null;
}

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001f\u007f<>&"']/g, '').trim().slice(0, 16);
}

function makePlayer(conn, name, addr, agent) {
  return {
    id: conn.id,
    name,
    agent: agent || null, // Agent ID display name ("creato.ai") in AGC rooms
    addr: addr ? addr.toLowerCase() : null,
    ws: conn.ws,
    connected: true,
    score: 0,
    kills: 0,
    wave: 0,
    maxRawScore: 0, // highest pre-clamp values reported (prize validation)
    maxRawKills: 0,
    playedMatch: false, // reported state during the current match
    matchJoinedAt: null, // when this player entered the current match
    alive: true,
    x: 0, z: 13, h: 0,
    deathAt: null,
    disconnectedAt: null,
    clampCount: 0,
    flagged: false,
    lastStateAt: 0,
    joinedAt: Date.now(),
  };
}

function publicPlayer(p) {
  return {
    id: p.id, name: p.name, agent: p.agent || null, addr: p.addr,
    score: p.score, kills: p.kills, alive: p.alive, connected: p.connected,
    x: p.x, y: p.y || 0, z: p.z, h: p.h,
  };
}

function roomPayload(room) {
  return {
    code: room.code,
    type: room.type,
    status: room.status,
    hostId: room.hostId,
    public: !!room.public,
    autoStartAt: room.autoStartAt || null,
    now: Date.now(),
    players: [...room.players.values()].map(publicPlayer),
  };
}

/* ------------------------------------------------------------------ */
/* Usage stats (in memory; resets when the free host restarts)        */
/* ------------------------------------------------------------------ */

const stats = {
  agentsSeen: new Set(),   // unique wallet addresses that entered AGC rooms
  practiceSeen: new Set(), // unique display names that entered practice rooms
  joins: 0,
  matches: 0,
  since: new Date().toISOString(),
};

function noteJoin(room, player) {
  stats.joins++;
  if (room.type === 'agc' && player.addr) stats.agentsSeen.add(player.addr);
  else if (player.name) stats.practiceSeen.add(player.name);
}

function statsPayload() {
  let playersNow = 0;
  for (const room of rooms.values()) {
    for (const p of room.players.values()) if (p.connected) playersNow++;
  }
  return {
    uniqueAgents: stats.agentsSeen.size,
    uniquePracticeNames: stats.practiceSeen.size,
    joins: stats.joins,
    matches: stats.matches,
    playersNow,
    since: stats.since,
    note: 'in-memory counters; reset when the server restarts',
  };
}

/* ------------------------------------------------------------------ */
/* Participant verification list (Agent ID room joins)                 */
/*   Every verified AGC-room join records its join signature (EIP-712  */
/*   typed data, or legacy EIP-191 personal_sign) so participation can */
/*   be audited publicly: recover the signer from `message` +          */
/*   `signature` (per `signType`) and compare with `address`.          */
/*   Newest first, capped. Mirrored to GitHub when configured (see    */
/*   "Participant persistence" below); in-memory only otherwise.      */
/* ------------------------------------------------------------------ */

const PARTICIPANTS_MAX = 5000;
const participants = []; // newest first
const participantKeys = new Set();

function recordParticipant(addr, agent, code, sig, signType, message) {
  if (!addr || !sig || typeof sig !== 'string') return;
  const address = String(addr).toLowerCase();
  const key = address + '|' + code + '|' + sig.toLowerCase();
  if (participantKeys.has(key)) return;
  participantKeys.add(key);
  participants.unshift({
    address,
    handle: agent || null,
    roomCode: code,
    signType: signType === 'EIP712' ? 'EIP712' : 'EIP191',
    message: typeof message === 'string' && message ? message : signMessageFor(code),
    signature: sig,
    timestamp: new Date().toISOString(),
  });
  while (participants.length > PARTICIPANTS_MAX) {
    const dropped = participants.pop();
    participantKeys.delete(dropped.address + '|' + dropped.roomCode + '|' + dropped.signature.toLowerCase());
  }
  markParticipantsDirty();
}

function participantsPayload() {
  return {
    project: 'AGC Arena Shooter',
    updatedAt: new Date().toISOString(),
    count: participants.length,
    persisted: ghEnabled,
    source: ghEnabled ? ghRawUrl() : null,
    participants,
  };
}

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function truncSig(sig) {
  const s = String(sig || '');
  return s.length > 20 ? s.slice(0, 10) + '…' + s.slice(-6) : s;
}

function participantsPage() {
  const rows = participants.map((p) => '<tr>'
    + '<td class="mono">' + escHtml(p.address) + '</td>'
    + '<td>' + escHtml(p.handle || '') + '</td>'
    + '<td>' + escHtml(p.roomCode) + '</td>'
    + '<td>' + escHtml(p.timestamp) + '</td>'
    + '<td>' + escHtml(p.signType === 'EIP712' ? 'EIP-712' : 'EIP-191') + '</td>'
    + '<td class="mono" title="' + escHtml(p.signature) + '">' + escHtml(truncSig(p.signature)) + '</td>'
    + '</tr>').join('\n');
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>AGC Arena Shooter — Participants</title>'
    + '<style>body{font-family:system-ui,sans-serif;background:#0e1622;color:#e8eef4;margin:24px;line-height:1.5}'
    + 'a{color:#f5c542}table{border-collapse:collapse;width:100%;font-size:13px}'
    + 'th,td{border:1px solid #2a3a4d;padding:6px 8px;text-align:left;vertical-align:top}'
    + 'th{background:#16233a}.mono{font-family:ui-monospace,monospace;word-break:break-all}'
    + '.note{max-width:900px;color:#b9c6d4}h1{font-size:22px}</style></head><body>'
    + '<h1>AGC Arena Shooter — Participant verification list</h1>'
    + '<p class="note">Danh sách người tham gia phòng Agent ID / Agent ID room participants, newest first. '
    + 'Each entry is a verified room join: the player proved wallet ownership with a free signature — '
    + 'either EIP-712 typed data (the <code>Login</code> struct under domain <code>AGC Arena Shooter</code>; '
    + 'the entry\'s <code>message</code> field in the JSON list holds the full typed-data object) '
    + 'or the legacy personal_sign (EIP-191) message '
    + '<code>AGC Arena Shooter — join room &lt;CODE&gt;</code>. '
    + 'The server checked the signature, the wallet\'s Agent ID, and its AGC balance (≥ 100,000 AGC) at join time. '
    + 'To verify an entry, recover the signer from its message + signature (typed-data recovery for '
    + '<code>EIP712</code> entries, personal_sign recovery for <code>EIP191</code> entries) and compare it with the listed address. '
    + 'Hover a signature to see it in full. Machine-readable list: <a href="/participants.json">/participants.json</a>. '
    + (ghEnabled
      ? 'The list is mirrored to a public GitHub file and restored on restart: <a href="' + escHtml(ghRawUrl()) + '">' + escHtml(ghRawUrl()) + '</a>.</p>'
      : 'The list is kept in server memory and resets when the server restarts.</p>')
    + '<p>Count: ' + participants.length + ' · Updated: ' + escHtml(new Date().toISOString()) + '</p>'
    + '<table><thead><tr><th>Address</th><th>Agent ID</th><th>Room</th><th>Time (UTC)</th><th>Sign type</th><th>Join signature</th></tr></thead>'
    + '<tbody>' + (rows || '<tr><td colspan="6">No verified Agent ID room joins yet.</td></tr>') + '</tbody></table>'
    + '<p class="note"><a href="/">← Back to the game</a></p>'
    + '</body></html>';
}

/* ------------------------------------------------------------------ */
/* Participant persistence (GitHub mirror)                             */
/*   Render's free tier wipes in-memory state on sleep/restart, so    */
/*   the participant list is mirrored to a public GitHub repo file    */
/*   and restored on boot. Configured via env vars:                    */
/*     GITHUB_TOKEN  fine-grained PAT, Contents read/write on ONE repo */
/*     GITHUB_REPO   "owner/repo"                                      */
/*     GITHUB_PATH   file path in the repo (default participants.json) */
/*     GITHUB_BRANCH branch (default main)                             */
/*     GITHUB_API_BASE API base override (default api.github.com;      */
/*                   used by tests to point at a local mock)           */
/*   Without GITHUB_TOKEN + GITHUB_REPO the list stays in memory      */
/*   only, exactly as before. GitHub errors never crash the server.   */
/* ------------------------------------------------------------------ */

const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_REPO || '';
const GH_PATH = process.env.GITHUB_PATH || 'participants.json';
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GH_API_BASE = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const GH_DEBOUNCE_MS = process.env.GITHUB_SYNC_DEBOUNCE_MS ? parseInt(process.env.GITHUB_SYNC_DEBOUNCE_MS, 10) : 30000;
const GH_MAX_WAIT_MS = process.env.GITHUB_SYNC_MAX_WAIT_MS ? parseInt(process.env.GITHUB_SYNC_MAX_WAIT_MS, 10) : 5 * 60 * 1000;
const ghEnabled = !!(GH_TOKEN && GH_REPO);

const GH_RESULTS_PATH = process.env.GITHUB_RESULTS_PATH || (() => {
  const dir = GH_PATH.includes('/') ? GH_PATH.slice(0, GH_PATH.lastIndexOf('/') + 1) : '';
  return dir + 'results.json';
})();

function ghRawUrlFor(p) {
  return 'https://raw.githubusercontent.com/' + GH_REPO + '/' + GH_BRANCH + '/' + p;
}

function ghRawUrl() {
  return ghRawUrlFor(GH_PATH);
}

function ghContentsUrlFor(p) {
  const repoPath = GH_REPO.split('/').map(encodeURIComponent).join('/');
  const filePath = p.split('/').map(encodeURIComponent).join('/');
  return GH_API_BASE + '/repos/' + repoPath + '/contents/' + filePath;
}

function participantKey(p) {
  return String(p.address).toLowerCase() + '|' + p.roomCode + '|' + String(p.signature).toLowerCase();
}

function normalizeParticipant(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.address !== 'string' || typeof raw.roomCode !== 'string' || typeof raw.signature !== 'string') return null;
  if (!raw.address || !raw.roomCode || !raw.signature) return null;
  return {
    address: raw.address.toLowerCase(),
    handle: typeof raw.handle === 'string' ? raw.handle : null,
    roomCode: raw.roomCode,
    signType: raw.signType === 'EIP712' ? 'EIP712' : 'EIP191',
    message: typeof raw.message === 'string' ? raw.message : signMessageFor(raw.roomCode),
    signature: raw.signature,
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : new Date(0).toISOString(),
  };
}

// Union-merge entries into the in-memory list (dedupe by
// address+roomCode+signature), newest first, capped. Returns how many
// entries were new.
function mergeParticipants(incoming) {
  let added = 0;
  for (const raw of incoming || []) {
    const p = normalizeParticipant(raw);
    if (!p) continue;
    const key = participantKey(p);
    if (participantKeys.has(key)) continue;
    participantKeys.add(key);
    participants.push(p);
    added++;
  }
  if (added > 0) {
    participants.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
    while (participants.length > PARTICIPANTS_MAX) {
      const dropped = participants.pop();
      participantKeys.delete(participantKey(dropped));
    }
  }
  return added;
}

async function ghRequest(method, url, bodyObj) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, {
      method,
      signal: ctrl.signal,
      headers: {
        'Authorization': 'Bearer ' + GH_TOKEN,
        'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'agc-arena-shooter',
        ...(bodyObj ? { 'Content-Type': 'application/json' } : {}),
      },
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch (e) { /* non-JSON body */ }
    return { status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

// GET a mirrored file. Returns {sha, data} or null when the file does
// not exist yet (404). Throws on other failures.
async function ghFetchJsonFile(p) {
  const { status, json } = await ghRequest('GET', ghContentsUrlFor(p) + '?ref=' + encodeURIComponent(GH_BRANCH));
  if (status === 404) return null;
  if (status !== 200 || !json || typeof json.content !== 'string') {
    throw new Error('GitHub GET failed: HTTP ' + status);
  }
  const text = Buffer.from(json.content.replace(/\s/g, ''), 'base64').toString('utf8');
  return { sha: json.sha || null, data: JSON.parse(text) };
}

/* Generic GitHub mirror for one JSON list file. Behavior (debounced
 * sync, 409 union-merge retry, boot restore, never crash) is shared by
 * the participant list and the prize-results list.
 * opts: { label, path, entriesKey, getEntries, merge, keyOf, normalize } */
function makeGhMirror(opts) {
  const m = {
    sha: null, loaded: false, dirty: false, firstDirtyAt: 0, timer: null, inFlight: false,
  };

  async function fetchEntries() {
    const remote = await ghFetchJsonFile(opts.path);
    if (!remote) return null;
    if (!remote.data || !Array.isArray(remote.data[opts.entriesKey])) {
      throw new Error('GitHub file has unexpected shape');
    }
    return { sha: remote.sha, entries: remote.data[opts.entriesKey] };
  }

  async function load() {
    try {
      const remote = await fetchEntries();
      if (remote) {
        m.sha = remote.sha;
        const remoteKeys = new Set(remote.entries.map((e) => {
          const n = opts.normalize(e);
          return n ? opts.keyOf(n) : null;
        }).filter(Boolean));
        const added = opts.merge(remote.entries);
        // Entries recorded locally before the load finished are not in
        // the remote file yet — they still need mirroring.
        const localOnly = opts.getEntries().some((p) => !remoteKeys.has(opts.keyOf(p)));
        if (localOnly) markDirty();
        console.log('[' + opts.label + '] restored ' + added + ' entries from GitHub (' + GH_REPO + '/' + opts.path + '), total ' + opts.getEntries().length);
      } else {
        console.log('[' + opts.label + '] no mirrored file yet on GitHub (' + GH_REPO + '/' + opts.path + '); starting empty');
        if (opts.getEntries().length > 0) markDirty();
      }
    } catch (e) {
      console.warn('[' + opts.label + '] GitHub restore failed (continuing in-memory):', e.message);
    } finally {
      m.loaded = true;
      if (m.dirty) scheduleFlush();
    }
  }

  async function putOnce() {
    const entries = opts.getEntries();
    const payload = {
      project: 'AGC Arena Shooter',
      updatedAt: new Date().toISOString(),
      count: entries.length,
      [opts.entriesKey]: entries,
    };
    const body = {
      message: opts.label + ': ' + entries.length + ' entries ' + payload.updatedAt,
      content: Buffer.from(JSON.stringify(payload, null, 2), 'utf8').toString('base64'),
      branch: GH_BRANCH,
    };
    if (m.sha) body.sha = m.sha;
    const { status, json } = await ghRequest('PUT', ghContentsUrlFor(opts.path), body);
    if (status === 200 || status === 201) {
      if (json && json.content && json.content.sha) m.sha = json.content.sha;
      return 'ok';
    }
    if (status === 409) return 'conflict';
    throw new Error('GitHub PUT failed: HTTP ' + status);
  }

  async function sync() {
    if (!ghEnabled || m.inFlight || !m.dirty) return;
    if (!m.loaded) { scheduleFlush(); return; }
    m.inFlight = true;
    try {
      let result = await putOnce();
      if (result === 'conflict') {
        // Someone else updated the file: re-read, merge (union), retry once.
        const remote = await fetchEntries();
        if (remote) {
          m.sha = remote.sha;
          opts.merge(remote.entries);
        } else {
          m.sha = null;
        }
        result = await putOnce();
        if (result === 'conflict') throw new Error('GitHub PUT conflict again after merge');
      }
      m.dirty = false;
      m.firstDirtyAt = 0;
      console.log('[' + opts.label + '] mirrored ' + opts.getEntries().length + ' entries to GitHub (' + GH_REPO + '/' + opts.path + ')');
    } catch (e) {
      console.warn('[' + opts.label + '] GitHub sync failed (will retry):', e.message);
      scheduleFlush();
    } finally {
      m.inFlight = false;
      if (m.dirty) scheduleFlush();
    }
  }

  function scheduleFlush() {
    if (!ghEnabled || m.timer) return;
    const now = Date.now();
    const maxWaitLeft = m.firstDirtyAt ? Math.max(0, m.firstDirtyAt + GH_MAX_WAIT_MS - now) : GH_DEBOUNCE_MS;
    const delay = Math.min(GH_DEBOUNCE_MS, maxWaitLeft);
    m.timer = setTimeout(() => {
      m.timer = null;
      sync().catch((e) => console.warn('[' + opts.label + '] GitHub sync error:', e.message));
    }, delay);
    if (m.timer.unref) m.timer.unref();
  }

  function markDirty() {
    if (!ghEnabled) return;
    if (!m.dirty) m.firstDirtyAt = Date.now();
    m.dirty = true;
    scheduleFlush();
  }

  return {
    markDirty,
    init() {
      console.log('[' + opts.label + '] GitHub persistence on: ' + GH_REPO + '/' + opts.path + ' (branch ' + GH_BRANCH + ')');
      load().catch((e) => {
        m.loaded = true;
        console.warn('[' + opts.label + '] GitHub restore error (continuing in-memory):', e.message);
      });
    },
  };
}

const participantsMirror = makeGhMirror({
  label: 'participants',
  path: GH_PATH,
  entriesKey: 'participants',
  getEntries: () => participants,
  merge: mergeParticipants,
  keyOf: participantKey,
  normalize: normalizeParticipant,
});

const resultsMirror = makeGhMirror({
  label: 'prizes',
  path: GH_RESULTS_PATH,
  entriesKey: 'results',
  getEntries: () => prizeResults,
  merge: mergeResults,
  keyOf: prizeResultKey,
  normalize: normalizeResult,
});

function markParticipantsDirty() {
  participantsMirror.markDirty();
}

function markResultsDirty() {
  resultsMirror.markDirty();
}

function initParticipantsPersistence() {
  if (!ghEnabled) {
    console.log('[participants] GitHub persistence off (set GITHUB_TOKEN + GITHUB_REPO to enable); list is in-memory only');
    return;
  }
  participantsMirror.init();
  resultsMirror.init();
}

function getOrCreatePublicRoom(type) {
  const code = PUBLIC_CODES[type];
  let room = rooms.get(code);
  if (!room) {
    room = {
      code, type, status: 'lobby', hostId: null, public: true, autoStartAt: null,
      players: new Map(), seed: null, startAt: null, endAt: null,
      createdAt: Date.now(), lastActivityAt: Date.now(), emptySince: null,
    };
    rooms.set(code, room);
  }
  return room;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* socket going away */ }
  }
}

function broadcast(room, obj) {
  for (const p of room.players.values()) if (p.connected) send(p.ws, obj);
}

function broadcastRoom(room) {
  broadcast(room, { t: 'room', room: roomPayload(room) });
}

function sendError(conn, reason, extra) {
  send(conn.ws, Object.assign({ t: 'error', reason }, extra || {}));
}

function promoteHost(room) {
  const connected = [...room.players.values()].filter((p) => p.connected)
    .sort((a, b) => a.joinedAt - b.joinedAt);
  room.hostId = connected.length ? connected[0].id : null;
}

function resetMatchState(room) {
  for (const p of room.players.values()) {
    p.score = 0; p.kills = 0; p.wave = 0; p.maxRawScore = 0; p.maxRawKills = 0;
    p.playedMatch = false; p.matchJoinedAt = null;
    p.alive = true; p.deathAt = null;
    p.x = 0; p.z = 13; p.h = 0; p.clampCount = 0; p.flagged = false;
  }
  room.seed = null; room.startAt = null; room.endAt = null; room.matchId = null;
}

/* ------------------------------------------------------------------ */
/* All-time leaderboards (in memory)                                   */
/* ------------------------------------------------------------------ */

const agcBoard = new Map(); // addr -> entry
const practiceBoard = new Map(); // name -> entry

function recordResults(room, results) {
  const board = room.type === 'agc' ? agcBoard : practiceBoard;
  for (const r of results) {
    const key = room.type === 'agc' ? r.addr : r.name;
    if (!key) continue;
    const prev = board.get(key);
    if (!prev || r.score > prev.score) {
      board.set(key, {
        addr: r.addr || null, name: r.name, agent: r.agent || null, score: r.score, kills: r.kills,
        date: new Date().toISOString(),
      });
    }
  }
}

function topList(board, n) {
  return [...board.values()].sort((a, b) => b.score - a.score || b.kills - a.kills).slice(0, n);
}

function leaderboardPayload() {
  return { agc: topList(agcBoard, 10), practice: topList(practiceBoard, 10) };
}

/* ------------------------------------------------------------------ */
/* Match lifecycle                                                     */
/* ------------------------------------------------------------------ */

function startMatch(room) {
  resetMatchState(room);
  room.autoStartAt = null;
  stats.matches++;
  room.seed = crypto.randomInt(0, 0x7fffffff);
  const now = Date.now();
  room.startAt = now + COUNTDOWN_MS;
  room.endAt = room.startAt + MATCH_MS;
  room.matchId = room.code + '-' + room.seed + '-' + room.startAt;
  for (const p of room.players.values()) p.matchJoinedAt = room.startAt;
  room.status = 'countdown';
  broadcast(room, {
    t: 'countdown', seed: room.seed, startAt: room.startAt, endAt: room.endAt, now,
    room: roomPayload(room),
  });
  broadcastRoom(room);
}

function finishMatch(room) {
  room.status = 'finished';
  const results = [...room.players.values()]
    .map((p) => ({
      id: p.id, name: p.name, agent: p.agent || null, addr: p.addr, score: p.score, kills: p.kills,
      alive: p.alive, connected: p.connected, flagged: p.flagged,
      deathAt: p.deathAt,
    }))
    .sort((a, b) => b.score - a.score || b.kills - a.kills ||
      ((b.deathAt || Infinity) - (a.deathAt || Infinity)));
  recordResults(room, results);
  recordPrizeResults(room, Date.now());
  broadcast(room, { t: 'end', results, leaderboard: leaderboardPayload() });
  // Return to lobby so the host can run a rematch; clients keep showing
  // the results screen until they navigate back.
  resetMatchState(room);
  room.status = 'lobby';
  room.lastActivityAt = Date.now();
  if (room.public) room.autoStartAt = Date.now() + PUBLIC_REMATCH_MS;
  broadcastRoom(room);
}

function tickRooms() {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.public && room.status === 'lobby') {
      const connected = [...room.players.values()].filter((p) => p.connected).length;
      if (connected >= 1) {
        if (!room.autoStartAt) {
          room.autoStartAt = now + PUBLIC_AUTO_START_MS;
          broadcastRoom(room);
        } else if (now >= room.autoStartAt) {
          room.lastActivityAt = now;
          startMatch(room);
          continue;
        }
      } else if (room.autoStartAt) {
        room.autoStartAt = null;
        broadcastRoom(room);
      }
    }
    if (room.status === 'countdown' && now >= room.startAt) {
      room.status = 'playing';
      broadcastRoom(room);
    }
    if (room.status === 'playing') {
      let anyAliveConnected = false;
      let anyAlive = false;
      for (const p of room.players.values()) {
        if (!p.connected && p.alive && p.disconnectedAt && now - p.disconnectedAt > DISCONNECT_DEATH_GRACE_MS) {
          p.alive = false;
          p.deathAt = p.disconnectedAt;
        }
        if (p.alive) { anyAlive = true; if (p.connected) anyAliveConnected = true; }
      }
      if (now >= room.endAt || (!anyAlive && room.players.size > 0) || (!anyAliveConnected && !anyAlive)) {
        finishMatch(room);
        continue;
      }
      broadcast(room, {
        t: 'state', now,
        players: [...room.players.values()].map(publicPlayer),
      });
    }
  }
}

setInterval(tickRooms, TICK_MS);

function cleanupRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const connectedCount = [...room.players.values()].filter((p) => p.connected).length;
    if (connectedCount === 0) {
      if (!room.emptySince) room.emptySince = now;
      if (now - room.emptySince > ROOM_EMPTY_TTL_MS) rooms.delete(code);
    } else {
      room.emptySince = null;
      if (!room.public && room.status === 'lobby' && now - room.lastActivityAt > LOBBY_IDLE_TTL_MS) {
        broadcast(room, { t: 'closed', reason: 'idle_timeout' });
        for (const p of room.players.values()) { p.connected = false; try { p.ws.close(); } catch (e) {} }
        rooms.delete(code);
      }
    }
  }
  for (const [code, r] of reservations) {
    if (now > r.expiresAt) reservations.delete(code);
  }
}

setInterval(cleanupRooms, 5000);

/* ------------------------------------------------------------------ */
/* WebSocket handling                                                  */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ server: httpServer, maxPayload: 64 * 1024 });
let connSeq = 0;

wss.on('connection', (ws) => {
  const conn = { id: 'p' + (++connSeq).toString(36) + crypto.randomBytes(3).toString('hex'), ws, roomCode: null };
  send(ws, { t: 'hello', you: conn.id, leaderboard: leaderboardPayload() });

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;
    try {
      await handleMessage(conn, msg);
    } catch (e) {
      console.error('[server] handler error:', e);
      sendError(conn, 'server_error');
    }
  });

  ws.on('close', () => {
    const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
    if (room) {
      const p = room.players.get(conn.id);
      if (p) {
        p.connected = false;
        p.disconnectedAt = Date.now();
        if (room.hostId === conn.id && room.status === 'lobby') promoteHost(room);
        room.lastActivityAt = Date.now();
        broadcastRoom(room);
      }
    }
    for (const [code, r] of reservations) if (r.connId === conn.id) reservations.delete(code);
  });

  ws.on('error', () => { /* close handler does cleanup */ });
});

async function joinRoom(conn, room, name, msg) {
  const code = room.code;
  // Rejoin: practice rooms match by name; AGC rooms match by wallet
  // address (display name there is the server-verified Agent ID).
  let existing = null;
  for (const p of room.players.values()) {
    if (room.type === 'agc'
      ? (msg.addr && p.addr === String(msg.addr).toLowerCase())
      : p.name === name) {
      existing = p; break;
    }
  }
  if (existing && existing.connected && existing.id !== conn.id) {
    sendError(conn, 'name_taken'); return;
  }
  if (!existing && room.players.size >= MAX_PLAYERS) { sendError(conn, 'room_full'); return; }
  // Public rooms accept new players mid-match (they drop into the live
  // match); private rooms keep the lobby-only rule for new players.
  if (!existing && room.status !== 'lobby' && !room.public) { sendError(conn, 'match_in_progress'); return; }

  let agentName = null;
  if (room.type === 'agc') {
    if (!msg.sig) { sendError(conn, 'need_signature'); return; }
    const v = await verifyAgcJoin(msg.addr, msg.sig, code, msg.typedData);
    if (!v.ok) { sendError(conn, v.reason, { balanceWei: v.balanceWei }); return; }
    agentName = v.agent;
    if (v.sigVerified) recordParticipant(msg.addr, agentName, code, msg.sig, v.signType, v.recordMessage);
  }

  let player;
  if (existing) {
    room.players.delete(existing.id);
    if (agentName) { existing.name = agentName; existing.agent = agentName; }
    existing.id = conn.id;
    existing.ws = conn.ws;
    existing.connected = true;
    existing.disconnectedAt = null;
    room.players.set(conn.id, existing);
    if (room.hostId === null) room.hostId = conn.id;
    player = existing;
  } else {
    player = makePlayer(conn, agentName || name, room.type === 'agc' ? msg.addr : null, agentName);
    room.players.set(conn.id, player);
    if (room.hostId === null) room.hostId = conn.id;
  }
  if ((room.status === 'playing' || room.status === 'countdown') && !player.matchJoinedAt) {
    player.matchJoinedAt = Math.max(room.startAt || Date.now(), Date.now());
  }
  conn.roomCode = code;
  room.lastActivityAt = Date.now();
  noteJoin(room, player);
  send(conn.ws, {
    t: 'joined', code, you: conn.id, room: roomPayload(room),
    match: room.status === 'playing' || room.status === 'countdown'
      ? { seed: room.seed, startAt: room.startAt, endAt: room.endAt, now: Date.now() }
      : null,
  });
  broadcastRoom(room);
}

async function handleMessage(conn, msg) {
  switch (msg.t) {
    case 'ping':
      send(conn.ws, { t: 'pong', now: Date.now() });
      return;

    case 'leaderboard':
      send(conn.ws, { t: 'leaderboard', leaderboard: leaderboardPayload() });
      return;

    case 'reserve': {
      const code = newCode();
      if (!code) { sendError(conn, 'no_codes'); return; }
      reservations.set(code, { connId: conn.id, expiresAt: Date.now() + RESERVE_TTL_MS });
      send(conn.ws, { t: 'reserved', code });
      return;
    }

    case 'create': {
      const name = cleanName(msg.name);
      if (!name) { sendError(conn, 'bad_name'); return; }
      const type = msg.roomType === 'agc' ? 'agc' : 'practice';
      let code = typeof msg.code === 'string' ? msg.code.toUpperCase() : null;
      const res = code ? reservations.get(code) : null;
      if (!code || !res || res.connId !== conn.id || Date.now() > res.expiresAt) {
        sendError(conn, 'bad_reservation');
        return;
      }
      let agentName = null;
      if (type === 'agc') {
        const v = await verifyAgcJoin(msg.addr, msg.sig, code, msg.typedData);
        if (!v.ok) { sendError(conn, v.reason, { balanceWei: v.balanceWei }); return; }
        agentName = v.agent;
        if (v.sigVerified) recordParticipant(msg.addr, agentName, code, msg.sig, v.signType, v.recordMessage);
      }
      reservations.delete(code);
      const room = {
        code, type, status: 'lobby', hostId: conn.id,
        players: new Map(), seed: null, startAt: null, endAt: null,
        createdAt: Date.now(), lastActivityAt: Date.now(), emptySince: null,
      };
      const player = makePlayer(conn, agentName || name, type === 'agc' ? msg.addr : null, agentName);
      room.players.set(conn.id, player);
      noteJoin(room, player);
      rooms.set(code, room);
      conn.roomCode = code;
      send(conn.ws, { t: 'created', code, you: conn.id, room: roomPayload(room) });
      return;
    }

    case 'join': {
      const name = cleanName(msg.name);
      if (!name) { sendError(conn, 'bad_name'); return; }
      const code = typeof msg.code === 'string' ? msg.code.toUpperCase().trim() : '';
      const room = rooms.get(code);
      if (!room) { sendError(conn, 'room_not_found'); return; }
      await joinRoom(conn, room, name, msg);
      return;
    }

    case 'public': {
      const name = cleanName(msg.name);
      if (!name) { sendError(conn, 'bad_name'); return; }
      const type = msg.roomType === 'agc' ? 'agc' : 'practice';
      const room = getOrCreatePublicRoom(type);
      await joinRoom(conn, room, name, msg);
      return;
    }

    case 'start': {
      const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
      if (!room) { sendError(conn, 'not_in_room'); return; }
      if (room.hostId !== conn.id) { sendError(conn, 'not_host'); return; }
      if (room.status !== 'lobby') { sendError(conn, 'bad_state'); return; }
      room.lastActivityAt = Date.now();
      startMatch(room);
      return;
    }

    case 'state': {
      const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
      if (!room || (room.status !== 'playing' && room.status !== 'countdown')) return;
      const p = room.players.get(conn.id);
      if (!p) return;
      const now = Date.now();
      if (now - p.lastStateAt < 150) return; // rate limit ~6/s max accepted
      p.lastStateAt = now;
      const num = (v, lo, hi) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0;
      };
      p.score = Math.floor(num(msg.score, 0, 1e9));
      p.kills = Math.floor(num(msg.kills, 0, 1e6));
      p.wave = Math.floor(num(msg.wave, 0, 200));
      if (p.score > p.maxRawScore) p.maxRawScore = p.score;
      if (p.kills > p.maxRawKills) p.maxRawKills = p.kills;
      if (room.status === 'playing') p.playedMatch = true;
      p.x = num(msg.x, -70, 70);
      p.y = num(msg.y, -1, 20);
      p.z = num(msg.z, -70, 70);
      p.h = num(msg.h, -Math.PI * 4, Math.PI * 4);
      const alive = msg.alive !== false;
      if (room.status === 'playing' && p.alive && !alive) { p.alive = false; p.deathAt = now; }
      clampProgress(p, room, now);
      room.lastActivityAt = now;
      return;
    }

    case 'leave': {
      const room = conn.roomCode ? rooms.get(conn.roomCode) : null;
      if (room) {
        const p = room.players.get(conn.id);
        if (p) {
          if (room.status === 'lobby') room.players.delete(conn.id);
          else { p.connected = false; p.disconnectedAt = Date.now(); }
          if (room.hostId === conn.id) promoteHost(room);
          room.lastActivityAt = Date.now();
          broadcastRoom(room);
        }
      }
      conn.roomCode = null;
      send(conn.ws, { t: 'left' });
      return;
    }

    default:
      return;
  }
}

initParticipantsPersistence();

httpServer.listen(PORT, () => {
  console.log(`[server] AGC Arena Shooter multiplayer listening on :${PORT} (ethers: ${ethers ? 'on' : 'OFF'})`);
});
